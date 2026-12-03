-- Estacionar (ADR 0002 §3.3). Lógica pura.
--  * ponto de encosto: nó de estrada mais próximo do destino deslocado `offset_m` para a direita
--    do sentido do nó (acostamento);
--  * acompanhamento: "estacionou" = velocidade < 0,5 m/s por 2 s perto do ponto; sem isso em
--    30 s -> para onde está (double_parked).
local geo = require 'modules.physical.geo'

local M = {}
M.__index = M

M.DEFAULTS = {
    offset_m = 3.0,
    stop_speed_mps = 0.5,
    stopped_for_ms = 2000,
    near_m = 8.0,
    timeout_ms = 30000,
}

---Vetor à direita do heading do GTA (forward = (-sin h, cos h) -> direita = (cos h, sin h)).
function M.right_vector(h)
    local r = math.rad(h or 0)
    return { x = math.cos(r), y = math.sin(r) }
end

---Ponto de encosto a partir de um nó de estrada (do cliente; validado aqui).
---@param node any { x, y, z, heading }
---@param offset_m? number
---@return table? { x, y, z, heading }
function M.curb_point(node, offset_m)
    if type(node) ~= 'table' then return nil end
    local c = geo.coords(node)
    if not c then return nil end
    local h = geo.normalize_heading(node.heading)
    local r = M.right_vector(h)
    local off = offset_m or M.DEFAULTS.offset_m
    return { x = c.x + r.x * off, y = c.y + r.y * off, z = c.z, heading = h }
end

---@param now_ms integer início da fase de estacionar
---@param opts? table sobrescreve M.DEFAULTS
function M.new(now_ms, opts)
    local o = {}
    for k, v in pairs(M.DEFAULTS) do o[k] = v end
    for k, v in pairs(opts or {}) do o[k] = v end
    return setmetatable({ o = o, started = now_ms, stopped_since = nil, done = false }, M)
end

---@param now_ms integer
---@param speed number m/s
---@param dist_to_target number m até o ponto de encosto
---@return 'parked'|'timeout'|nil
function M:observe(now_ms, speed, dist_to_target)
    if self.done then return nil end
    local o = self.o
    if (speed or 0) < o.stop_speed_mps and (dist_to_target or math.huge) <= o.near_m then
        self.stopped_since = self.stopped_since or now_ms
        if now_ms - self.stopped_since >= o.stopped_for_ms then
            self.done = true
            return 'parked'
        end
    else
        self.stopped_since = nil
    end
    if now_ms - self.started >= o.timeout_ms then
        self.done = true
        return 'timeout'
    end
    return nil
end

return M
