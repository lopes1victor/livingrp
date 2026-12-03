-- Painel do governador (ADR 0011 §5.1): converte o `gov.panel` (árvore genérica de menu) no modelo
-- do ox_lib (lib.registerContext / lib.inputDialog). Lógica pura, sem require: roda no cliente (via
-- `files` do fxmanifest) e nos testes. Nenhum texto por visão nem regra de negócio aqui: o motor
-- manda títulos, linhas e opções prontos; a ponte só mostra e repassa (PLAN.md §5.7).
local M = {}

M.MAIN_ID = 'lw_gov'
-- Seção com mais linhas que isto vira submenu (ex.: contatos dos 15 deputados).
M.INLINE_MAX = 8
M.TEXT_MAX = 100

---Modelo dos menus (sem funções: o cliente acrescenta o onSelect pelo `option_index`).
---@param panel table gov.panel já validado
---@return table main { id, title, options }, table[] submenus
function M.context(panel)
    local main = { id = M.MAIN_ID, title = panel.title, options = {} }
    local subs = {}
    local opts = main.options
    if type(panel.notice) == 'table' then
        opts[#opts + 1] = {
            title = panel.notice.text,
            icon = panel.notice.code == 'ok' and 'circle-check' or 'circle-exclamation',
            readOnly = true,
        }
    end
    for i, s in ipairs(panel.sections or {}) do
        local rows = s.rows or {}
        if #rows > M.INLINE_MAX then
            local id = ('%s_s%d'):format(M.MAIN_ID, i)
            local items = {}
            for _, r in ipairs(rows) do items[#items + 1] = { title = r.label, description = r.value, readOnly = true } end
            subs[#subs + 1] = { id = id, title = s.title, menu = M.MAIN_ID, options = items }
            opts[#opts + 1] = { title = s.title, description = ('%d itens'):format(#rows), icon = 'list', menu = id, arrow = true }
        else
            opts[#opts + 1] = { title = s.title, icon = 'chart-simple', readOnly = true }
            for _, r in ipairs(rows) do opts[#opts + 1] = { title = r.label, description = r.value, readOnly = true } end
        end
    end
    for i, o in ipairs(panel.options or {}) do
        local nav = o.action == 'panel.view'
        opts[#opts + 1] = {
            title = o.label,
            icon = nav and 'eye' or 'pen-to-square',
            arrow = o.inputs ~= nil and #o.inputs > 0,
            option_index = i,
        }
    end
    return main, subs
end

---Linhas do lib.inputDialog para as entradas de uma opção.
---@param inputs table[]
---@return table[]
function M.dialog_rows(inputs)
    local rows = {}
    for _, inp in ipairs(inputs or {}) do
        if inp.type == 'number' then
            rows[#rows + 1] = { type = 'number', label = inp.label, default = inp.default, min = inp.min, max = inp.max, required = true }
        else
            rows[#rows + 1] = { type = 'input', label = inp.label, default = inp.default, required = true }
        end
    end
    return rows
end

---Junta os valores do inputDialog aos params da opção. Número precisa ser inteiro (o motor valida a
---faixa de novo); texto até TEXT_MAX caracteres, sem as pontas em branco.
---@param inputs table[]
---@param values table resposta do lib.inputDialog (na ordem das entradas)
---@param base table? params fixos da opção
---@return table? params, string? err
function M.collect(inputs, values, base)
    local params = {}
    for k, v in pairs(base or {}) do params[k] = v end
    if type(values) ~= 'table' then return nil, 'cancelled' end
    for i, inp in ipairs(inputs or {}) do
        local v = values[i]
        if inp.type == 'number' then
            local n = math.tointeger(tonumber(v))
            if n == nil then return nil, 'invalid_number' end
            params[inp.name] = n
        else
            if type(v) ~= 'string' then return nil, 'invalid_text' end
            v = v:gsub('^%s+', ''):gsub('%s+$', '')
            if v == '' or utf8.len(v) == nil or utf8.len(v) > M.TEXT_MAX then return nil, 'invalid_text' end
            params[inp.name] = v
        end
    end
    return params
end

return M
