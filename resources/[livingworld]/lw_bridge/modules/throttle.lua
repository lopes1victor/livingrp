-- Throttle por chave: no máximo 1 passagem a cada interval_ms. Lógica pura.
local Throttle = {}
Throttle.__index = Throttle

---@param interval_ms integer
function Throttle.new(interval_ms)
    return setmetatable({ interval_ms = interval_ms, last = {} }, Throttle)
end

---@param key any
---@param now_ms integer
---@return boolean allowed
function Throttle:allow(key, now_ms)
    local last = self.last[key]
    if last == nil or now_ms - last >= self.interval_ms then
        self.last[key] = now_ms
        return true
    end
    return false
end

---@param key any
function Throttle:forget(key)
    self.last[key] = nil
end

return Throttle
