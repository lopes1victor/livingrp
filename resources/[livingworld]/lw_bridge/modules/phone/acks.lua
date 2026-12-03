-- Confirmações pendentes de ida e volta servidor -> cliente -> servidor (phone.suggest_contact).
-- Lógica pura: o gerador de token é injetado. Só o mesmo source que recebeu o pedido pode confirmar,
-- e cada token confirma uma única vez.
local Acks = {}
Acks.__index = Acks

---@param gen_token fun(): string
function Acks.new(gen_token)
    return setmetatable({ gen = gen_token, pending = {} }, Acks)
end

---Abre uma espera para o jogador src.
---@param src integer
---@param cb fun(value: any)
---@return string token
function Acks:open(src, cb)
    local token = self.gen()
    self.pending[token] = { src = src, cb = cb }
    return token
end

---Resolve a espera se o token existir e o source bater.
---@param token any
---@param src any
---@param value any
---@return boolean resolved
function Acks:resolve(token, src, value)
    if type(token) ~= 'string' then return false end
    local p = self.pending[token]
    if not p or tonumber(src) ~= p.src then return false end
    self.pending[token] = nil
    p.cb(value)
    return true
end

---Cancela (timeout). Retorna true se ainda estava pendente.
---@param token string
---@return boolean
function Acks:cancel(token)
    if self.pending[token] then
        self.pending[token] = nil
        return true
    end
    return false
end

---@return integer
function Acks:count()
    local n = 0
    for _ in pairs(self.pending) do n = n + 1 end
    return n
end

return Acks
