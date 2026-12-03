-- Conversão centavos <-> unidades de dinheiro do Qbox. Lógica pura.
--
-- O contrato trafega dinheiro em CENTAVOS inteiros; o qbx_core guarda PlayerData.money
-- em unidades inteiras (validateMoneyAmount arredonda com qbx.math.round).
-- Decisão: exigir amount_cents múltiplo de 100. Arredondar em silêncio faria o ledger
-- do motor divergir do saldo real do jogador; recusar deixa a divergência impossível
-- e explícita (o motor recebe 'rejected' e pode corrigir o valor).
local M = {}

M.CENTS_PER_UNIT = 100

---Normaliza um número JSON para inteiro (aceita 1500 e 1500.0; recusa 15.5, NaN, inf, strings).
---@param v any
---@return integer?
function M.to_integer(v)
    if type(v) ~= 'number' then return nil end
    if v ~= v or v == math.huge or v == -math.huge then return nil end
    return math.tointeger(v)
end

---@param cents any
---@return integer? units, string? err
function M.cents_to_units(cents)
    local c = M.to_integer(cents)
    if c == nil then return nil, 'amount_cents deve ser inteiro' end
    if c <= 0 then return nil, 'amount_cents deve ser positivo' end
    if c % M.CENTS_PER_UNIT ~= 0 then
        return nil, 'amount_cents deve ser múltiplo de 100 (Qbox usa unidades inteiras)'
    end
    return c // M.CENTS_PER_UNIT
end

---@param units integer
---@return integer
function M.units_to_cents(units)
    return units * M.CENTS_PER_UNIT
end

return M
