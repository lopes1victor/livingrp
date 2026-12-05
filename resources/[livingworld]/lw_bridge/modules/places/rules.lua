-- Regras puras do cliente dos locais do governo (testadas com busted; client/places.lua só aplica).
local M = {}

---O governador saiu do gabinete por outro caminho (morreu e renasceu, /tp, cena da história)? Então o
---estado do palácio e a equipe dele precisam ser desfeitos.
---@param in_palace boolean
---@param dist_to_entry number? distância (m) da entrada do gabinete; nil = desconhecida
---@param limit number? padrão 60
---@return boolean
function M.left_palace(in_palace, dist_to_entry, limit)
    if not in_palace or type(dist_to_entry) ~= 'number' then return false end
    return dist_to_entry > (limit or 60.0)
end

---Native BOOL pode chegar como true/false ou 1/0 conforme o runtime: aceita os dois (e o IsEntityDead).
---@return boolean
function M.is_dead(...)
    for i = 1, select('#', ...) do
        local v = select(i, ...)
        if v == true or v == 1 then return true end
    end
    return false
end

---Próximo ponto da ronda (1..n, volta ao primeiro).
---@param i integer
---@param n integer
---@return integer
function M.patrol_next(i, n)
    if n < 2 then return 1 end
    return (i % n) + 1
end

---TextUI do ox_lib é única por cliente: quem só esconde o que ele mesmo mostrou não apaga o objetivo do
---prólogo nem o prompt de outros recursos.
local TextUi = {}
TextUi.__index = TextUi

---@return table
function M.text_ui() return setmetatable({ shown = nil }, TextUi) end

---@param label string?  nil = nada a mostrar
---@return string? action 'show' (mostrar label) | 'hide' (esconder o que NÓS mostramos) | nil
---@return string? label
function TextUi:want(label)
    if label then
        if self.shown == label then return nil end
        self.shown = label
        return 'show', label
    end
    if self.shown then
        self.shown = nil
        return 'hide'
    end
    return nil
end

---O recurso parou: só esconde se for nosso.
---@return boolean
function TextUi:release()
    local was = self.shown ~= nil
    self.shown = nil
    return was
end

---Motor indisponível não apaga nada: guarda o último estado bom (vale para o cache do servidor).
---@param previous table? último estado { ok, governor, guards, ... }
---@param parsed table resultado de Remote.parse
---@return table
function M.keep_last_good(previous, parsed)
    if parsed.ok or not previous or not previous.ok then return parsed end
    return previous
end

return M
