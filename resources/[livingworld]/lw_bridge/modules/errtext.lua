-- Texto curto e saneado de um erro Lua para o motor (data.error do resultado failed
-- bridge_internal_error). O `detail` continua sendo só o código estável (docs/CONTRACT.md §2); o texto
-- vai em `data.error` para o motor gravar e logar, já que o console do FXServer nem sempre é lido.
-- Lógica pura.
local M = {}

M.MAX_LEN = 160

---@param err any
---@return string
function M.sanitize(err)
    local s = tostring(err)
    -- só ASCII imprimível (sem quebras de linha, controle nem bytes de UTF-8 cortados)
    s = s:gsub('[^\32-\126]', ' ')
    s = s:gsub('%s+', ' ')
    s = s:gsub('^%s+', ''):gsub('%s+$', '')
    if #s > M.MAX_LEN then s = s:sub(1, M.MAX_LEN - 3) .. '...' end
    if s == '' then s = 'erro sem mensagem' end
    return s
end

return M
