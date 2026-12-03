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
    max_candidates = 30,
    wrong_way_penalty_m = 50.0,
}

---O ponto está escondido da câmera do jogador relevante?
---Fora do cone (ângulo > FOV/2 + margem) OU (linha de visão bloqueada E esfera não visível).
---@param c table candidato medido pelo cliente
---@param margin number
function M.hidden(c, margin)
    local fov = geo.finite(c.fov_deg) and c.fov_deg or 50.0
    if geo.finite(c.cam_angle_deg) and c.cam_angle_deg > fov / 2 + margin then return true end
    return c.los_blocked == true and c.sphere_visible == false
end

---Filtra e ordena candidatos.
---@param candidates table[] { x, y, z, heading, cam_angle_deg, fov_deg, los_blocked, sphere_visible, occupied }
---@param ctx { player: table, anchor: table, others?: table[], min_spawn_m?: number, max_spawn_m?: number, max_snap_m?: number, cone_margin_deg?: number, max_candidates?: integer }
---@return table[] picks { coords, heading, snapped_m, dist_player_m }, table rejected contagem por motivo
function M.pick(candidates, ctx)
    local d = M.DEFAULTS
    local min_m = ctx.min_spawn_m or d.min_spawn_m
    local max_m = ctx.max_spawn_m or d.max_spawn_m
    local snap_m = ctx.max_snap_m or d.max_snap_m
    local margin = ctx.cone_margin_deg or d.cone_margin_deg
    local limit = ctx.max_candidates or d.max_candidates
    local picks, rejected = {}, {}
    local function no(reason) rejected[reason] = (rejected[reason] or 0) + 1 end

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
            else
                local heading = geo.normalize_heading(c.heading)
                local fwd = geo.heading_vector(heading)
                local toward = fwd.x * (ctx.player.x - coords.x) + fwd.y * (ctx.player.y - coords.y) > 0
                picks[#picks + 1] = {
                    coords = coords,
                    heading = heading,
                    snapped_m = geo.round(snapped, 1),
                    dist_player_m = geo.round(dp, 1),
                    score = snapped + (toward and 0 or d.wrong_way_penalty_m),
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

return M
