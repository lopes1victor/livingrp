-- Backoff exponencial limitado com jitter. Lógica pura.
local M = {}

---Atraso (ms) antes da tentativa seguinte.
---Cresce base * 2^(attempt-1) até max; aplica jitter em [d/2, d] para não sincronizar reenvios.
---@param attempt integer número de falhas consecutivas (>= 1)
---@param base_ms integer
---@param max_ms integer
---@param rand? fun(a: integer, b: integer): integer
---@return integer
function M.delay(attempt, base_ms, max_ms, rand)
    rand = rand or math.random
    if attempt < 1 then attempt = 1 end
    local d
    if attempt > 30 then
        d = max_ms
    else
        d = math.floor(base_ms * (2 ^ (attempt - 1)))
        if d > max_ms then d = max_ms end
    end
    if d < 1 then d = 1 end
    local half = d // 2
    return half + rand(0, d - half)
end

return M
