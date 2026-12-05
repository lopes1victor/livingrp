-- Telas da NUI do lw_bridge (painel do governo, notícias): uma por vez (ADR 0016 §2.6). Abrir uma
-- fecha a outra, então o foco da NUI tem sempre um dono só: fechar uma nunca solta a outra, e o Esc
-- fecha só a que está na frente. Lógica pura; o cliente registra cada tela com o "está aberta?" e o
-- "feche-se" dela.
local M = {}

local Screens = {}
Screens.__index = Screens

---@return table
function M.new()
    return setmetatable({ list = {} }, Screens)
end

---@param name string
---@param is_open fun(): boolean
---@param close fun()
function Screens:register(name, is_open, close)
    self.list[name] = { is_open = is_open, close = close }
end

---A tela `name` vai abrir: fecha as outras que estiverem abertas. Devolve os nomes fechados.
---@param name string
---@return string[]
function Screens:opening(name)
    local closed = {}
    for other, s in pairs(self.list) do
        if other ~= name and s.is_open() then
            s.close()
            closed[#closed + 1] = other
        end
    end
    table.sort(closed)
    return closed
end

return M
