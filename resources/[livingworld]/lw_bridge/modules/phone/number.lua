-- Números de telefone (ADR 0003, decisão 3). Lógica pura.
-- O npwd compara números como string exata, então a ponte trabalha sempre com a forma canônica:
-- só dígitos, sem separadores (igual ao charinfo.phone do Qbox).
local M = {}

-- Faixa reservada aos NPCs: 10 dígitos, prefixo 5550 (o 4º dígito do gerador do qbx_core nunca é 0).
M.NPC_PATTERN = '^5550%d%d%d%d%d%d$'

local MIN_DIGITS, MAX_DIGITS = 3, 15

---Forma canônica de um número: remove espaços, hífens, pontos e parênteses.
---Aceita string ou número inteiro (o JSON pode trazer o número como number).
---@param v any
---@return string? digits nil se não for um número de telefone plausível
function M.normalize(v)
    if type(v) == 'number' then
        if v ~= v or v < 0 or v ~= math.floor(v) or v >= 1e15 then return nil end
        v = ('%d'):format(v)
    end
    if type(v) ~= 'string' or #v == 0 or #v > 32 then return nil end
    local s = v:gsub('[%s%-%.%(%)]', '')
    if not s:match('^%d+$') or #s < MIN_DIGITS or #s > MAX_DIGITS then return nil end
    return s
end

---É um número da faixa de NPC (^5550\d{6}$) depois de normalizado?
---@param v any
---@return boolean ok, string? normalized
function M.is_npc(v)
    local n = M.normalize(v)
    if n and n:match(M.NPC_PATTERN) then return true, n end
    return false, n
end

return M
