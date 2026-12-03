-- Geração e validação de UUID. Lógica pura (sem natives), testada com busted.
local M = {}

local HEX8 = string.rep('%x', 8)
local HEX4 = string.rep('%x', 4)
local HEX12 = string.rep('%x', 12)
local UUID_PATTERN = '^' .. HEX8 .. '%-' .. HEX4 .. '%-' .. HEX4 .. '%-' .. HEX4 .. '%-' .. HEX12 .. '$'

---Gera um UUID v4 (RFC 4122).
---@param rand? fun(a: integer, b: integer): integer gerador inteiro inclusivo; padrão math.random
---@return string
function M.v4(rand)
    rand = rand or math.random
    local b = {}
    for i = 1, 16 do
        b[i] = rand(0, 255) & 0xFF
    end
    b[7] = (b[7] & 0x0F) | 0x40 -- versão 4
    b[9] = (b[9] & 0x3F) | 0x80 -- variante RFC 4122
    return string.format(
        '%02x%02x%02x%02x-%02x%02x-%02x%02x-%02x%02x-%02x%02x%02x%02x%02x%02x',
        table.unpack(b)
    )
end

---Valida o formato textual de um UUID (qualquer versão, maiúsculas ou minúsculas).
---@param s any
---@return boolean
function M.is_valid(s)
    return type(s) == 'string' and #s == 36 and s:match(UUID_PATTERN) ~= nil
end

return M
