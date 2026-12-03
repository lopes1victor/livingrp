-- Controle de quais números já foram registrados no npwd neste ciclo de vida do npwd. Lógica pura.
-- onMessage sobrescreve (registrar de novo é inofensivo), mas onCall ACUMULA handlers (addHandler faz
-- push e só limpa quando o recurso registrante para). Por isso cada número é registrado uma única vez
-- e o conjunto é zerado quando o npwd reinicia. Números removidos da lista não são "desregistrados"
-- (não há API); os handlers consultam o diretório atual a cada chamada.
local Registry = {}
Registry.__index = Registry

function Registry.new()
    return setmetatable({ message = {}, call = {} }, Registry)
end

---Zera tudo (o npwd reiniciou e perdeu os registros).
function Registry:reset()
    self.message = {}
    self.call = {}
end

---O que falta registrar para esta lista de números.
---@param numbers string[]
---@return { number: string, message: boolean, call: boolean }[]
function Registry:plan(numbers)
    local out = {}
    for _, n in ipairs(numbers) do
        local m, c = not self.message[n], not self.call[n]
        if m or c then out[#out + 1] = { number = n, message = m, call = c } end
    end
    return out
end

---@param kind 'message'|'call'
---@param number string
function Registry:mark(kind, number)
    self[kind][number] = true
end

---@param kind 'message'|'call'
---@param number string
---@return boolean
function Registry:has(kind, number)
    return self[kind][number] == true
end

return Registry
