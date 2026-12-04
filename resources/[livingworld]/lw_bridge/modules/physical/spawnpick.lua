-- Escolha do ponto escondido para materializar (ADR 0002 §3.2). Lógica pura.
--
-- O cliente do jogador relevante mede, para cada nó de estrada perto da âncora, o que só ele sabe
-- (ângulo da câmera, linha de visão, IsSphereVisible, ocupação). O SERVIDOR roda esta escolha com
-- as distâncias recalculadas a partir das posições que ele mesmo conhece (o cliente não é confiável
-- para distâncias nem para coordenadas fora do mapa).
-- A ponte nunca relaxa a regra de invisibilidade: sem candidato -> no_hidden_spawn.
local geo = require 'modules.physical.geo'

local M = {}

M.DEFAULTS = {
    min_spawn_m = 120.0,
    max_spawn_m = 350.0,
    max_snap_m = 250.0,
    cone_margin_deg = 20.0,
    max_candidates = 60, -- o cliente devolve no máximo 60 nós (segunda tentativa)
    wrong_way_penalty_m = 80.0,
    -- Desnível em relação ao jogador (bug do Carlos, 04/12: nasceu na via elevada, 6 m acima): acima de
    -- dz_free_m cada metro pesa dz_weight na nota; acima de max_dz_m o nó é recusado (outro nível).
    dz_free_m = 4.0,
    dz_weight = 5.0,
    max_dz_m = 20.0,
    -- Rota pela malha viária (CalculateTravelDistanceBetweenPoints do nó até o jogador, medida no
    -- cliente): volta maior que max(detour_factor x linha reta, linha reta + detour_extra_m) é recusada;
    -- abaixo disso, o desvio pesa detour_weight na nota.
    detour_factor = 3.0,
    detour_extra_m = 500.0,
    detour_weight = 0.5,
    -- na última tentativa (relaxed), o que antes recusava pesa isto na nota
    highway_penalty_m = 400.0,
    long_route_penalty_m = 200.0,
}

---Empurra a âncora para a faixa [min_m, max_m] do jogador, ao longo da reta jogador -> âncora
---(bug 16: âncora colada no jogador não tem nó escondido além de min_spawn_m). Sem direção
---conhecida (âncora em cima do jogador), usa o eixo x.
---@param anchor table { x, y, z }
---@param player table { x, y, z }
---@param min_m number
---@param max_m number
---@return table anchor { x, y, z }
function M.push_anchor(anchor, player, min_m, max_m)
    local dx, dy = anchor.x - player.x, anchor.y - player.y
    local d = math.sqrt(dx * dx + dy * dy)
    if d >= min_m and d <= max_m then return { x = anchor.x, y = anchor.y, z = anchor.z } end
    local target = math.min(max_m, math.max(min_m, d))
    local ux, uy = 1.0, 0.0
    if d > 1e-6 then ux, uy = dx / d, dy / d end
    return { x = player.x + ux * target, y = player.y + uy * target, z = anchor.z }
end

---Tentativas de escolha do ponto, da mais estrita à mais larga: antes de desistir (no_hidden_spawn),
---amplia o raio máximo (sempre < 424, escopo OneSync) e o desvio da âncora, e pede mais nós ao cliente.
---A regra de invisibilidade e o raio MÍNIMO nunca são relaxados.
---@param base { min_spawn_m: number, max_spawn_m: number, max_snap_m: number }
---@return table[] attempts { max_spawn_m, max_snap_m, nodes }
function M.attempts(base)
    return {
        { max_spawn_m = base.max_spawn_m, max_snap_m = base.max_snap_m, nodes = 30 },
        { max_spawn_m = math.min(base.max_spawn_m + 60.0, 410.0), max_snap_m = math.min(base.max_snap_m * 2.0, 600.0), nodes = 60 },
        -- última: mesmos raios, e rodovia/desnível/rota longa só pesam na nota (sem virar no_hidden_spawn
        -- novo para patrulha/escolta num lugar só com via expressa ou terreno acidentado)
        { max_spawn_m = math.min(base.max_spawn_m + 60.0, 410.0), max_snap_m = math.min(base.max_snap_m * 2.0, 600.0), nodes = 60, relaxed = true, reuse_probe = true },
    }
end

---O ponto está escondido da câmera do jogador relevante?
---Fora do cone (ângulo > FOV/2 + margem) OU (linha de visão bloqueada E esfera não visível).
---@param c table candidato medido pelo cliente
---@param margin number
function M.hidden(c, margin)
    local fov = geo.finite(c.fov_deg) and c.fov_deg or 50.0
    if geo.finite(c.cam_angle_deg) and c.cam_angle_deg > fov / 2 + margin then return true end
    return c.los_blocked == true and c.sphere_visible == false
end

---Desnível do nó: em relação ao nó de rua mais próximo do jogador (`ref_z`, medido pelo cliente), não ao
---ped: jogador num interior elevado/subterrâneo ou num morro não tira os nós da rua dele.
---Sem `ref_z`, usa a altura do jogador.
---@return number
function M.dz(c, coords, player)
    local ref = (type(c) == 'table' and geo.finite(c.ref_z)) and c.ref_z or (player and player.z) or coords.z
    return math.abs(coords.z - ref)
end

---Filtra e ordena candidatos.
---@param candidates table[] { x, y, z, heading, cam_angle_deg, fov_deg, los_blocked, sphere_visible, occupied, highway?, route_m?, ref_z? }
---@param ctx { player: table, anchor: table, others?: table[], min_spawn_m?: number, max_spawn_m?: number, max_snap_m?: number, cone_margin_deg?: number, max_candidates?: integer, relaxed?: boolean }
---@return table[] picks { coords, heading, snapped_m, dist_player_m }, table rejected contagem por motivo
function M.pick(candidates, ctx)
    local d = M.DEFAULTS
    local min_m = ctx.min_spawn_m or d.min_spawn_m
    local max_m = ctx.max_spawn_m or d.max_spawn_m
    local snap_m = ctx.max_snap_m or d.max_snap_m
    local margin = ctx.cone_margin_deg or d.cone_margin_deg
    local limit = ctx.max_candidates or d.max_candidates
    local relaxed = ctx.relaxed == true
    local picks, rejected = {}, {}
    local function no(reason) rejected[reason] = (rejected[reason] or 0) + 1 end
    local function long_route(c, dp)
        return geo.finite(c.route_m) and c.route_m > math.max(dp * d.detour_factor, dp + d.detour_extra_m)
    end

    if type(candidates) ~= 'table' then return picks, rejected end
    for i, c in ipairs(candidates) do
        if i > limit then no('excesso'); break end
        local coords = type(c) == 'table' and geo.coords(c)
        if not coords then
            no('coords')
        else
            local dp = geo.dist(coords, ctx.player)
            local snapped = geo.dist2d(coords, ctx.anchor)
            local near_other = false
            for _, o in ipairs(ctx.others or {}) do
                if geo.dist(coords, o) < min_m then near_other = true break end
            end
            if dp < min_m then
                no('perto_do_jogador')
            elseif dp > max_m then
                no('longe_do_jogador')
            elseif snapped > snap_m then
                no('longe_da_ancora')
            elseif near_other then
                no('perto_de_outro_jogador')
            elseif c.occupied == true then
                no('ocupado')
            elseif not M.hidden(c, margin) then
                no('visivel')
            elseif not relaxed and c.highway == true then
                -- via expressa/rodovia: o carro sai a 17 m/s para longe e deixa o escopo (bug do Carlos)
                no('rodovia')
            elseif not relaxed and M.dz(c, coords, ctx.player) > (ctx.max_dz_m or d.max_dz_m) then
                no('desnivel')
            elseif not relaxed and long_route(c, dp) then
                no('rota_longa')
            else
                local heading = geo.normalize_heading(c.heading)
                local fwd = geo.heading_vector(heading)
                local toward = fwd.x * (ctx.player.x - coords.x) + fwd.y * (ctx.player.y - coords.y) > 0
                local dz = M.dz(c, coords, ctx.player)
                local score = snapped + (toward and 0 or d.wrong_way_penalty_m)
                    + math.max(0, dz - d.dz_free_m) * d.dz_weight
                -- volta pela malha (rota conhecida): prefere o nó que chega ao jogador pelo caminho mais curto
                if geo.finite(c.route_m) then score = score + math.max(0, c.route_m - dp) * d.detour_weight end
                -- última tentativa (relaxed): rodovia e rota longa deixam de recusar e só pesam
                if c.highway == true then score = score + d.highway_penalty_m end
                if long_route(c, dp) then score = score + d.long_route_penalty_m end
                picks[#picks + 1] = {
                    coords = coords,
                    heading = heading,
                    snapped_m = geo.round(snapped, 1),
                    dist_player_m = geo.round(dp, 1),
                    score = score,
                }
            end
        end
    end
    table.sort(picks, function(a, b)
        if a.score ~= b.score then return a.score < b.score end
        return a.dist_player_m > b.dist_player_m
    end)
    return picks, rejected
end

---Revalidação final no servidor, imediatamente antes de criar (os jogadores andaram).
---@param coords table
---@param players table[] posições de todos os jogadores do bucket
---@param min_spawn_m number
---@return boolean ok, string? why
function M.still_hidden(coords, players, min_spawn_m)
    if not geo.coords(coords) then return false, 'coords' end
    for _, p in ipairs(players or {}) do
        if geo.dist(coords, p) < min_spawn_m then return false, 'perto_de_jogador' end
    end
    return true
end


---Motivos de recusa em texto estável ("k=v k=v", em ordem alfabética), para o log.
---@param rejected table<string, integer>
---@return string
function M.describe(rejected)
    local keys = {}
    for k in pairs(rejected or {}) do keys[#keys + 1] = k end
    table.sort(keys)
    for i, k in ipairs(keys) do keys[i] = k .. '=' .. tostring(rejected[k]) end
    return #keys > 0 and table.concat(keys, ' ') or 'nenhuma recusa'
end

---Resumo de uma tentativa para data.spawn_attempts do resultado do npc.materialize (só números e
---motivos da lista fixa desta escolha; nada vindo do cliente em texto).
---@return { attempt: integer, candidates: integer, accepted: integer, rejected: table<string, integer> }
function M.attempt_summary(n, candidates, accepted, rejected)
    local r = {}
    for k, v in pairs(rejected or {}) do r[k] = v end
    return { attempt = n, candidates = candidates, accepted = accepted, rejected = r }
end

return M
