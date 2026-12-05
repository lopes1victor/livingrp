-- Materialização por proximidade dos postos da residência (seguranças e viatura da PM).
-- Regra pura: o cliente entrega a posição do governador e, para cada posto, se existe o ped/carro e
-- (sob demanda) se o posto está FORA da vista; a decisão devolve só o que criar e o que apagar.
--
-- "Ninguém some nem aparece à vista do jogador":
--   * cria só a até `spawn_m` do posto E com o posto escondido (fora do cone da câmera ou atrás de
--     parede), ou com a tela apagada (fade de entrada: o governador não vê nada);
--   * apaga só a mais de `despawn_m` E com o posto escondido, ou com a tela apagada, ou além de
--     `hard_m` (longe demais para ser percebido);
--   * `despawn_m` > `spawn_m`: a histerese evita criar e apagar na fronteira;
--   * no máximo `max_spawn_per_step` criações por passo (não pesa um frame);
--   * posto cuja entidade morreu/sumiu só volta depois de `respawn_s` (ninguém renasce na cara do jogador);
--   * corpo (`dead`) fica onde caiu e só é apagado pelas mesmas regras de apagar (longe e escondido, tela
--     apagada ou além de `hard_m`); enquanto o corpo existe, o posto não cria outro segurança.
local M = {}

M.DEFAULTS = {
    spawn_m = 120.0,
    despawn_m = 160.0,
    hard_m = 400.0,
    respawn_s = 120,
    max_spawn_per_step = 2,
}

local Materializer = {}
Materializer.__index = Materializer

---@param cfg table? sobrescreve M.DEFAULTS
function M.new(cfg)
    local c = {}
    for k, v in pairs(M.DEFAULTS) do c[k] = v end
    for k, v in pairs(cfg or {}) do c[k] = v end
    return setmetatable({ cfg = c, lost_at = {}, had = {} }, Materializer)
end

local function dist(a, b)
    local dx, dy, dz = a.x - b.x, a.y - b.y, (a.z or 0.0) - (b.z or 0.0)
    return math.sqrt(dx * dx + dy * dy + dz * dz)
end

---@param s table { now_ms, pos?, faded?, posts = { { id, pos, present, dead?, hidden = fun(): boolean } } }
---  present = a entidade existe; dead = existe, mas morta (corpo).
---  pos nil = governador ausente (morto, sem personagem): nada nasce e o que existe é apagado quando escondido.
---@return table[] ações { 'spawn'|'despawn', post_id }
function Materializer:step(s)
    local out = {}
    local c = self.cfg
    local spawned = 0
    for _, p in ipairs(s.posts) do
        -- Entidade que existia e sumiu (morreu, foi apagada por outro recurso): espera respawn_s.
        -- Morreu agora: conta como perda (cooldown do respawn) sem apagar o corpo.
        if p.present and p.dead and self.had[p.id] then
            self.had[p.id] = nil
            self.lost_at[p.id] = s.now_ms
        end
        if self.had[p.id] and not p.present then
            self.had[p.id] = nil
            self.lost_at[p.id] = s.now_ms
        end
        local d = s.pos and dist(s.pos, p.pos) or nil
        if p.present then
            if not p.dead then self.had[p.id] = true end
            local gone = false
            if d and d > c.hard_m then
                gone = true
            elseif not d or d > c.despawn_m then
                gone = s.faded or p.hidden()
            end
            if gone then
                out[#out + 1] = { 'despawn', p.id }
                self.had[p.id] = nil -- apagado por nós: não é perda (sem espera para voltar)
                if p.dead then self.lost_at[p.id] = self.lost_at[p.id] or s.now_ms end
            end
        elseif d and d <= c.spawn_m and spawned < c.max_spawn_per_step then
            local lost = self.lost_at[p.id]
            local cooled = not lost or (s.now_ms - lost) >= c.respawn_s * 1000
            if cooled and (s.faded or p.hidden()) then
                out[#out + 1] = { 'spawn', p.id }
                self.lost_at[p.id] = nil
                spawned = spawned + 1
            end
        end
    end
    return out
end

---Esquece o histórico (ex.: o governador deixou de ser governador e tudo foi apagado).
function Materializer:reset()
    self.lost_at = {}
    self.had = {}
end

return M
