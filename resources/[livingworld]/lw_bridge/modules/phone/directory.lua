-- Mapa número -> NPC recebido de GET /v1/bridge/npc-numbers (CONTRACT.md §4). Lógica pura.
-- Tudo o que vem do motor é dado não confiável: entradas inválidas são ignoradas (com motivo).
local uuid = require 'modules.uuid'
local Number = require 'modules.phone.number'
local Text = require 'modules.phone.text'

local Directory = {}
Directory.__index = Directory

Directory.MAX_ENTRIES = 5000
Directory.MAX_NAME_CHARS = 64

function Directory.new()
    return setmetatable({ by_number = {} }, Directory)
end

---Valida o corpo de npc-numbers.
---@param body any { numbers: { number, citizen_id, display_name }[] }
---@return table[]? entries { number, citizen_id, display_name } (nil se o corpo todo for inválido)
---@return string[] problems
function Directory.parse(body)
    local problems = {}
    if type(body) ~= 'table' or type(body.numbers) ~= 'table' then
        return nil, { 'corpo sem lista "numbers"' }
    end
    local entries, seen = {}, {}
    for i, raw in ipairs(body.numbers) do
        if #entries >= Directory.MAX_ENTRIES then
            problems[#problems + 1] = ('lista acima de %d números; o resto foi ignorado'):format(Directory.MAX_ENTRIES)
            break
        end
        local why
        local ok, n
        if type(raw) ~= 'table' then
            why = 'entrada não é objeto'
        else
            ok, n = Number.is_npc(raw.number)
            if not ok then
                why = ('número fora do padrão ^5550\\d{6}$ (%s)'):format(tostring(n or raw.number):sub(1, 32))
            elseif not uuid.is_valid(raw.citizen_id) then
                why = ('citizen_id inválido para %s'):format(n)
            elseif seen[n] then
                why = ('número %s repetido; mantida a primeira entrada'):format(n)
            end
        end
        local name
        if not why then
            name = Text.check(raw.display_name, Directory.MAX_NAME_CHARS, { single_line = true })
            if not name then why = ('display_name inválido para %s'):format(n) end
        end
        if why then
            problems[#problems + 1] = ('item %d ignorado: %s'):format(i, why)
        else
            seen[n] = true
            entries[#entries + 1] = { number = n, citizen_id = raw.citizen_id:lower(), display_name = Text.trim(name) }
        end
    end
    return entries, problems
end

---Separa as entradas cujo número já é usado por jogador (guarda de colisão).
---@param entries table[]
---@param is_taken fun(number: string): boolean
---@return table[] kept, string[] taken
function Directory.filter(entries, is_taken)
    local kept, taken = {}, {}
    for _, e in ipairs(entries) do
        if is_taken(e.number) then
            taken[#taken + 1] = e.number
        else
            kept[#kept + 1] = e
        end
    end
    return kept, taken
end

---Troca o conteúdo do diretório.
---@param entries table[]
---@return string[] added, string[] removed (ordenados)
function Directory:replace(entries)
    local new = {}
    for _, e in ipairs(entries) do new[e.number] = e end
    local added, removed = {}, {}
    for n in pairs(new) do
        if not self.by_number[n] then added[#added + 1] = n end
    end
    for n in pairs(self.by_number) do
        if not new[n] then removed[#removed + 1] = n end
    end
    table.sort(added)
    table.sort(removed)
    self.by_number = new
    return added, removed
end

---NPC dono do número (aceita qualquer forma; normaliza antes).
---@param v any
---@return table? entry
function Directory:lookup(v)
    local n = Number.normalize(v)
    return n and self.by_number[n] or nil
end

---Entrada do NPC pelo citizen_id (conversa presencial). Varredura linear: ≤ MAX_ENTRIES e só no clique.
---@param citizen_id any
---@return table? entry
function Directory:by_citizen(citizen_id)
    if type(citizen_id) ~= 'string' then return nil end
    local id = citizen_id:lower()
    for _, e in pairs(self.by_number) do
        if e.citizen_id == id then return e end
    end
    return nil
end

---@return string[] numbers ordenados
function Directory:numbers()
    local out = {}
    for n in pairs(self.by_number) do out[#out + 1] = n end
    table.sort(out)
    return out
end

return Directory
