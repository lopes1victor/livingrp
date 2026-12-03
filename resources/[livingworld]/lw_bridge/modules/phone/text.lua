-- Validação de textos curtos (mensagens, nomes de contato). Lógica pura.
local M = {}

---Conta caracteres UTF-8; nil se a string não for UTF-8 válida.
---@param s string
---@return integer?
function M.chars(s)
    if type(s) ~= 'string' then return nil end
    return utf8.len(s)
end

---Remove espaços nas pontas.
---@param s string
---@return string
function M.trim(s)
    return (s:gsub('^%s+', ''):gsub('%s+$', ''))
end

---Tem caracteres de controle (exceto \n e \t)?
---@param s string
---@return boolean
function M.has_control(s)
    return s:find('[%z\1-\8\11\12\14-\31\127]') ~= nil
end

---Valida um texto com limite em caracteres.
---@param v any
---@param max_chars integer
---@param opts? { allow_empty?: boolean, single_line?: boolean }
---@return string? text, string? err código curto ('text_invalid', 'text_empty', 'text_too_long')
function M.check(v, max_chars, opts)
    opts = opts or {}
    if type(v) ~= 'string' then return nil, 'text_invalid' end
    local n = M.chars(v)
    if not n then return nil, 'text_invalid' end
    if M.has_control(v) then return nil, 'text_invalid' end
    if opts.single_line and v:find('[\n\t]') then return nil, 'text_invalid' end
    if not opts.allow_empty and M.trim(v) == '' then return nil, 'text_empty' end
    if n > max_chars then return nil, 'text_too_long' end
    return v
end

return M
