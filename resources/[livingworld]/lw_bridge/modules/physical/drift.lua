-- Busca do jogador (npc.drive_to com target_citizenid): detecta o carro que se AFASTA do jogador em
-- vez de chegar. Lógica pura: o orquestrador (server/physical/drive.lua) mede a distância em linha
-- reta até o jogador a cada segundo e, no veredito, reposiciona o carro sem testemunha.
--
-- Teste ao vivo de 04/12 (Carlos): nascido a 135 m, o carro rodou para o norte a 17 m/s e a distância
-- subiu de 131 para 406 m; perto de 424 m (escopo OneSync) a entidade ficou órfã, congelou, saiu
-- left_relevance e o motor gastou uma tentativa. Três vezes seguidas: a tarefa falhou.
local M = {}
M.__index = M

M.DEFAULTS = {
    margin_m = 120.0,      -- afastou isto além da menor distância já vista -> afastando
    scope_guard_m = 330.0, -- perto do escopo (424 m): basta afastar near_margin_m
    near_margin_m = 40.0,
    window_ms = 6000,      -- afastando por tanto tempo seguido -> veredito
    max_repositions = 2,   -- por comando (depois, deixa o motor decidir pelo left_relevance)
}

---@param opts? table sobrescreve M.DEFAULTS
function M.new(opts)
    local o = {}
    for k, v in pairs(M.DEFAULTS) do o[k] = v end
    for k, v in pairs(opts or {}) do o[k] = v end
    return setmetatable({ o = o, best = nil, since = nil, used = 0 }, M)
end

---Uma medida. Devolve 'drifting' quando o carro vem se afastando do jogador há window_ms e ainda
---há reposicionamento disponível; nil caso contrário.
---@param now_ms integer
---@param dist_m number distância em linha reta carro -> jogador
---@return string?
function M:observe(now_ms, dist_m)
    if type(dist_m) ~= 'number' or dist_m ~= dist_m then return nil end
    local o = self.o
    if self.best == nil or dist_m < self.best then self.best = dist_m end
    local away = dist_m >= self.best + o.margin_m
        or (dist_m >= o.scope_guard_m and dist_m >= self.best + o.near_margin_m)
    if not away then
        self.since = nil
        return nil
    end
    self.since = self.since or now_ms
    if now_ms - self.since >= o.window_ms and self.used < o.max_repositions then
        self.since = nil
        return 'drifting'
    end
    return nil
end

---O carro foi reposicionado (ou a tentativa falhou e conta igual): recomeça a medir de dist_m.
---@param dist_m number?
function M:repositioned(dist_m)
    self.used = self.used + 1
    self.best, self.since = dist_m, nil
end

return M
