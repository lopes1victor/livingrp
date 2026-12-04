-- Chegada forçada (bug 17): o destino pode estar fora da via (prédio) e o NPC rodar em círculo ou
-- bater na parede sem nunca chegar a `arrive_radius_m`. Lógica pura: o orquestrador alimenta
-- `observe` a cada volta do laço com a distância ao destino e a lataria; ao devolver um motivo,
-- o NPC para onde está (fila dupla), avisa `arrived` com detail 'double_parked' e segue a vida.
--   near_timeout: ficou perto do destino (<= near_m) por mais de near_timeout_ms sem chegar;
--   laps: entrou na zona perto do destino `max_passes` vezes (deu voltas em torno dele);
--   collisions: sofreu `max_hits` batidas (queda de lataria >= hit_drop) dentro da zona de chegada.
local M = {}
M.__index = M

M.DEFAULTS = {
    near_m = 60.0,
    near_timeout_ms = 25000,
    max_passes = 3,
    hit_drop = 25.0,
    max_hits = 3,
}

---@param opts? table sobrescreve M.DEFAULTS
function M.new(opts)
    local o = {}
    for k, v in pairs(M.DEFAULTS) do o[k] = v end
    for k, v in pairs(opts or {}) do o[k] = v end
    return setmetatable({ o = o, inside = false, near_since = nil, passes = 0, last_body = nil, hits = 0, done = false }, M)
end

---@param now_ms integer
---@param dist_m number distância ao destino
---@param body_health? number lataria (0..1000)
---@return 'near_timeout'|'laps'|'collisions'|nil
function M:observe(now_ms, dist_m, body_health)
    if self.done then return nil end
    local o = self.o
    local near = (dist_m or math.huge) <= o.near_m
    if near and not self.inside then
        self.inside = true
        self.near_since = now_ms
        self.passes = self.passes + 1
    elseif not near and (dist_m or math.huge) > o.near_m * 1.5 then
        self.inside = false
        self.near_since = nil
    end
    -- batidas: só contam DENTRO da zona de chegada (near_m, com a histerese de saída), para não parar o
    -- NPC no meio do caminho (no estilo rush, 3 batidas a 150 m não declaram chegada)
    if type(body_health) == 'number' then
        if self.last_body and self.last_body - body_health >= o.hit_drop and (dist_m or math.huge) <= o.near_m * 1.5 then
            self.hits = self.hits + 1
        end
        self.last_body = body_health
    end
    local why
    if self.inside and self.near_since and now_ms - self.near_since >= o.near_timeout_ms then
        why = 'near_timeout'
    elseif self.passes >= o.max_passes then
        why = 'laps'
    elseif self.hits >= o.max_hits then
        why = 'collisions'
    end
    if why then self.done = true end
    return why
end

return M
