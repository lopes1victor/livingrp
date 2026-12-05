-- Painel do governador em NUI (ADR 0011 §5.1): converte o `gov.panel` (árvore genérica de menu do
-- contrato v0.5) no modelo de tela da NUI (html/). Lógica pura, sem require: roda no cliente (via
-- `files` do fxmanifest) e nos testes.
--
-- A ponte continua só mostrando e repassando (PLAN.md §5.7): nada aqui decide regra de negócio nem
-- inventa dado. O que este módulo faz é APRESENTAÇÃO:
--   * reconhece a visão atual pelo título e monta as abas a partir das opções `panel.view`;
--   * lê os valores já formatados pelo motor ("$ 1.234", "10,00%", "+9", "3 cadeiras", número de
--     telefone, placar) para desenhar barras, números grandes e cartões, com o texto original como
--     reserva (qualquer valor não reconhecido vira texto);
--   * escolhe um layout por seção (com `table` como padrão) e anota as opções de ação por índice.
-- A NUI devolve só { index, values }: ação e params fixos saem SEMPRE do painel guardado no cliente.
local M = {}

-- Ordem e rótulos das abas. `title` é o título da visão no motor (panel.ts / billsView.ts).
-- `alt`: título da mesma visão num motor anterior ao Gabinete v2.
M.VIEWS = {
    { key = 'summary', title = 'Resumo', tab = 'Resumo' },
    { key = 'revenue', title = 'Receita', tab = 'Receita' },
    { key = 'fiscal', title = 'Fiscal', tab = 'Orçamento' },
    { key = 'bills', title = 'Projetos', tab = 'Projetos de lei' },
    { key = 'poll', title = 'Opinião', alt = 'Pesquisa', tab = 'Opinião' },
    { key = 'people', title = 'Pessoas', tab = 'Pessoas' },
    { key = 'agenda', title = 'Agenda', tab = 'Agenda' },
}

local function trim(s) return (s:gsub('^%s+', ''):gsub('%s+$', '')) end

---"Governo de San Andreas: Resumo (leitura)" -> "Governo de San Andreas", "Resumo", true
---@param title string
---@return string head, string view_title, boolean readonly
function M.parse_title(title)
    title = type(title) == 'string' and title or ''
    local head, view = title:match('^(.*):%s*(.-)$')
    if not head then head, view = title, '' end
    local readonly = false
    local base = view:match('^(.-)%s*%(leitura%)$')
    if base then view, readonly = base, true end
    return trim(head), trim(view), readonly
end

---Troca o "$ " do motor por "R$ " (o motor formata dólar inteiro com ponto de milhar, pt-BR).
---@param s string
---@return string
function M.money_text(s)
    if type(s) ~= 'string' then return '' end
    return ((' ' .. s):gsub('([^R])%$ (%d)', '%1R$ %2'):sub(2))
end

local function digits_int(d) return math.tointeger(tonumber((d:gsub('%.', '')))) end

---"$ 1.234.567" / "-$ 50" -> dólares inteiros (nil se não for dinheiro).
---@param s string
---@return integer?
function M.parse_money(s)
    if type(s) ~= 'string' then return nil end
    local sign, d = s:match('^(%-?)%$ ([%d%.]+)$')
    if not d then return nil end
    if not d:match('^%d+$') then
        -- Com ponto de milhar: 1 a 3 dígitos e depois grupos ".ddd".
        local rest = d:match('^%d%d?%d?(%..*)$')
        if not rest or (rest:gsub('%.%d%d%d', '')) ~= '' then return nil end
    end
    local n = digits_int(d)
    if n == nil then return nil end
    return sign == '-' and -n or n
end

---"10,00%" / "-0,50%" -> bps inteiro.
---@param s string
---@return integer?
function M.parse_bps(s)
    if type(s) ~= 'string' then return nil end
    local sign, i, f = s:match('^(%-?)(%d+),(%d%d)%%$')
    if not i then return nil end
    local n = math.tointeger(tonumber(i)) * 100 + math.tointeger(tonumber(f))
    return sign == '-' and -n or n
end

---Telefone em forma canônica (só dígitos, 7 a 15), como o npwd/Qbox guardam.
---@param s string
---@return string?
function M.parse_phone(s)
    if type(s) ~= 'string' or #s > 32 or not s:match('^[%d%s%-%.%(%)]+$') then return nil end
    local d = s:gsub('[^%d]', '')
    if #d < 7 or #d > 15 then return nil end
    return d
end

---"Nome Sobrenome (Partido, Região)" -> "Nome Sobrenome", "Partido, Região"
---@param s string
---@return string name, string? meta
function M.split_paren(s)
    local name, meta = s:match('^(.-)%s*%(([^()]*)%)$')
    if name and name ~= '' then return name, meta end
    return s, nil
end

---Lê um valor formatado pelo motor. Sempre devolve `display` (texto a mostrar).
---@param value string
---@return table
function M.parse_value(value)
    local v = { kind = 'text', display = M.money_text(value) }
    local money = M.parse_money(value)
    if money then v.kind, v.money = 'money', money return v end
    local bps = M.parse_bps(value)
    if bps then v.kind, v.bps = 'pct', bps return v end
    local p, m = value:match('^(%-?%d+,%d%d%%) %((.-)%)$')
    if p and M.parse_money(m) then
        v.kind, v.bps, v.money, v.money_display = 'pct_money', M.parse_bps(p), M.parse_money(m), M.money_text(m)
        return v
    end
    local a, b, c = value:match('^(.-) / (.-) / (.-)$')
    if a and M.parse_money(a) and M.parse_money(b) and M.parse_money(c) then
        v.kind, v.revenue, v.spend, v.net = 'triple', M.parse_money(a), M.parse_money(b), M.parse_money(c)
        return v
    end
    if value:match('^[%+%-]?%d%d?%d?$') then v.kind, v.num = 'signed', math.tointeger(tonumber(value)) return v end
    local seats = value:match('^(%d+) cadeiras?$')
    if seats then v.kind, v.num = 'count', math.tointeger(tonumber(seats)) return v end
    local yes, no, abst = value:match('^(%d+) sim, (%d+) não, (%d+) abst')
    if yes then
        v.kind, v.yes, v.no, v.abstain = 'score', math.tointeger(tonumber(yes)), math.tointeger(tonumber(no)), math.tointeger(tonumber(abst))
        return v
    end
    local phone = M.parse_phone(value)
    if phone then v.kind, v.phone = 'phone', phone return v end
    return v
end

local function all(rows, pred)
    if #rows == 0 then return false end
    for _, r in ipairs(rows) do if not pred(r) then return false end end
    return true
end

local function count(rows, pred)
    local n = 0
    for _, r in ipairs(rows) do if pred(r) then n = n + 1 end end
    return n
end

---Layout de uma seção (o JS desenha cada um; `table` é o padrão de qualquer coisa não reconhecida).
---@param title string
---@param rows table[] linhas já com `kind`
---@param view string? chave da visão atual
---@return string layout, table? extra
function M.layout(title, rows, view)
    local num, status = title:match('^Projeto (%d+):.-%(([^()]*)%)$')
    if not num then num = title:match('^Projeto (%d+):') end
    if num then return 'bill', { bill = math.tointeger(tonumber(num)), status = status } end
    local vnum = title:match('^Voto nominal: projeto (%d+)')
    if vnum then return 'votes', { bill = math.tointeger(tonumber(vnum)) } end
    if all(rows, function(r) return r.kind == 'signed' end) then return 'approval' end
    local pct = count(rows, function(r) return r.kind == 'pct' or r.kind == 'pct_money' end)
    if pct > 0 and all(rows, function(r) return r.kind == 'pct' or r.kind == 'pct_money' or r.kind == 'money' end) then
        return 'bars'
    end
    if all(rows, function(r) return r.kind == 'triple' end) then return 'history' end
    local phones = count(rows, function(r) return r.kind == 'phone' end)
    if phones > 0 and phones + count(rows, function(r) return r.kind == 'text' end) == #rows then return 'contacts' end
    if count(rows, function(r) return r.kind == 'count' end) * 2 >= #rows and #rows > 0 then return 'seats' end
    if view == 'people' then return 'cards' end
    if #rows <= 4 then return 'stats' end
    return 'table'
end

---Unidade de uma entrada numérica, pelo nome/rótulo do motor: 'bps', 'cents' ou nil.
---Mais as escolhas quando o rótulo lista "(-1 contra, 0 neutro, 1 a favor)" cobrindo min..max.
---@param inp table
---@return string? unit, table[]? choices
function M.input_unit(inp)
    if inp.type ~= 'number' then return nil end
    local label = inp.label or ''
    if label:find('centésimos de %', 1, true) then return 'bps' end
    if (inp.name or ''):match('_cents$') or label:find('centavos', 1, true) then return 'cents' end
    local inner = label:match('%(([^()]*)%)%s*$')
    if inner and inp.min and inp.max and inp.max - inp.min <= 5 then
        local choices, seen = {}, {}
        for part in inner:gmatch('[^,]+') do
            local n, text = trim(part):match('^([%+%-]?%d+)%s+(.+)$')
            n = n and math.tointeger(tonumber(n))
            if n == nil then return nil end
            choices[#choices + 1] = { value = n, label = text }
            seen[n] = true
        end
        for n = inp.min, inp.max do if not seen[n] then return nil end end
        return 'choice', choices
    end
    return nil
end

local GROUPS = { ['budget.decree'] = 'decree', ['budget.freeze'] = 'freeze', ['bill.propose'] = 'propose' }

---Modelo da tela.
---@param panel table gov.panel já validado pelo servidor
---@param serial integer? número do painel mostrado (a NUI devolve junto de cada clique)
---@return table
function M.build(panel, serial)
    local head, view_title, readonly = M.parse_title(panel.title)
    local vm = { serial = serial, title = panel.title, head = head, view_title = view_title, readonly = readonly, tabs = {}, sections = {}, actions = {} }

    local current
    for _, v in ipairs(M.VIEWS) do if v.title == view_title or (v.alt and v.alt == view_title) then current = v.key end end
    -- Gabinete v2: o `data` diz a visão sem depender do título.
    if type(panel.data) == 'table' and type(panel.data.view) == 'string' then
        for _, v in ipairs(M.VIEWS) do if v.key == panel.data.view then current = v.key end end
    end
    vm.view = current

    -- Abas: a atual mais cada `panel.view` com params.view; ordem fixa e, depois, as desconhecidas.
    local nav, extra = {}, {}
    for i, o in ipairs(panel.options or {}) do
        local key = o.action == 'panel.view' and type(o.params) == 'table' and o.params.view
        if type(key) == 'string' and not nav[key] then
            nav[key] = i
            local known = false
            for _, v in ipairs(M.VIEWS) do if v.key == key then known = true end end
            if not known then extra[#extra + 1] = { key = key, label = (o.label:gsub('^Ver:%s*', '')), index = i } end
        end
    end
    for _, v in ipairs(M.VIEWS) do
        if v.key == current then
            vm.tabs[#vm.tabs + 1] = { key = v.key, label = v.tab, active = true }
        elseif nav[v.key] then
            vm.tabs[#vm.tabs + 1] = { key = v.key, label = v.tab, index = nav[v.key], active = false }
        end
    end
    for _, t in ipairs(extra) do vm.tabs[#vm.tabs + 1] = { key = t.key, label = t.label, index = t.index, active = false } end

    -- Ações (tudo que não é aba), com o índice da opção no painel.
    local by_bill = {}
    for i, o in ipairs(panel.options or {}) do
        local is_tab = o.action == 'panel.view' and type(o.params) == 'table' and type(o.params.view) == 'string'
        if not is_tab then
            local params = type(o.params) == 'table' and o.params or {}
            local a = {
                index = i,
                label = o.label,
                action = o.action,
                group = GROUPS[o.action] or (math.tointeger(params.bill) and 'bill') or 'other',
                bill = math.tointeger(params.bill),
                -- Tipo da proposta (para o texto de confirmação na NUI); nada de regra aqui.
                kind = type(params.kind) == 'string' and params.kind or nil,
                tax = type(params.tax) == 'string' and params.tax or nil,
                danger = o.action == 'bill.veto' or o.action == 'office.dismiss',
                inputs = {},
            }
            for _, inp in ipairs(o.inputs or {}) do
                local unit, choices = M.input_unit(inp)
                a.inputs[#a.inputs + 1] = {
                    name = inp.name, label = inp.label, type = inp.type,
                    min = inp.min, max = inp.max, default = inp.default,
                    unit = unit, choices = choices,
                }
            end
            vm.actions[#vm.actions + 1] = a
            if a.bill then
                by_bill[a.bill] = by_bill[a.bill] or {}
                table.insert(by_bill[a.bill], i)
            end
        end
    end

    for _, s in ipairs(panel.sections or {}) do
        local rows = {}
        for _, r in ipairs(s.rows or {}) do
            local row = M.parse_value(r.value)
            row.label, row.value = r.label, r.value
            rows[#rows + 1] = row
        end
        local layout, info = M.layout(s.title, rows, current)
        if layout == 'contacts' then
            for _, r in ipairs(rows) do r.name, r.meta = M.split_paren(r.label) end
        elseif layout == 'cards' then
            for _, r in ipairs(rows) do r.name, r.meta = M.split_paren(r.display) end
        end
        local sec = { title = s.title, layout = layout, rows = rows }
        if info then
            sec.bill, sec.status = info.bill, info.status
            if layout == 'bill' then sec.actions = by_bill[info.bill] or {} end
        end
        vm.sections[#vm.sections + 1] = sec
    end

    if type(panel.notice) == 'table' then
        vm.notice = { code = panel.notice.code, text = panel.notice.text, ok = panel.notice.code == 'ok' }
    end
    vm.dash = M.dash(panel.data, panel.options, by_bill)
    return vm
end

local function shallow(t)
    local c = {}
    for k, v in pairs(t) do c[k] = v end
    return c
end

---Gabinete v2: os blocos do `data` (números já estruturados pelo motor) com as ligações às opções
---do painel por ÍNDICE: o imposto à proposta que muda a alíquota dele, o orçamento ao decreto e às
---propostas de gasto, cada projeto às suas ações. Sem `data`, nil (a tela usa as seções de texto).
---@param data any
---@param options table[]?
---@param by_bill table<integer, integer[]>?
---@return table?
function M.dash(data, options, by_bill)
    if type(data) ~= 'table' or type(data.blocks) ~= 'table' then return nil end
    local function find(pred)
        for i, o in ipairs(options or {}) do
            if type(o) == 'table' and pred(o, type(o.params) == 'table' and o.params or {}) then return i end
        end
        return nil
    end
    local out = { view = data.view, blocks = {} }
    -- Barra do topo: repassada como veio (o servidor já conferiu a forma).
    if type(data.head) == 'table' then out.head = shallow(data.head) end
    for _, b in ipairs(data.blocks) do
        if type(b) == 'table' and type(b.kind) == 'string' then
            local c = shallow(b)
            local items = type(b.items) == 'table' and b.items or {}
            if b.kind == 'taxes' then
                c.items = {}
                for _, it in ipairs(items) do
                    local x = shallow(it)
                    x.propose = find(function(o, p) return o.action == 'bill.propose' and p.kind == 'set_tax_rate' and p.tax == it.key end)
                    c.items[#c.items + 1] = x
                end
            elseif b.kind == 'budget' then
                c.decree = find(function(o) return o.action == 'budget.decree' end)
                c.freeze = find(function(o) return o.action == 'budget.freeze' end)
                c.propose_total = find(function(o, p) return o.action == 'bill.propose' and p.kind == 'set_spending_total' end)
                c.propose_shares = find(function(o, p) return o.action == 'bill.propose' and p.kind == 'set_budget_shares' end)
            elseif b.kind == 'bills' then
                c.items = {}
                for _, it in ipairs(items) do
                    local x = shallow(it)
                    x.actions = (by_bill and math.tointeger(it.number) and by_bill[math.tointeger(it.number)]) or {}
                    c.items[#c.items + 1] = x
                end
            elseif b.kind == 'people' then
                c.items = {}
                for _, it in ipairs(items) do
                    local x = shallow(it)
                    if type(it.phone) == 'string' then x.phone_digits = M.parse_phone(it.phone) end
                    c.items[#c.items + 1] = x
                end
            end
            out.blocks[#out.blocks + 1] = c
        end
    end
    return out
end

---Opção do painel pelo índice que a NUI devolveu (inteiro dentro da lista; senão nil).
---@param panel table?
---@param index any
---@return table?
function M.option_at(panel, index)
    if type(panel) ~= 'table' or type(panel.options) ~= 'table' then return nil end
    local i = math.tointeger(tonumber(index))
    if not i or i < 1 or i > #panel.options then return nil end
    return panel.options[i]
end

---Valores do formulário da NUI (objeto por nome) na ordem das entradas, para o Menu.collect.
---@param inputs table[]?
---@param form any
---@return table values
function M.values_from_form(inputs, form)
    local values = {}
    if type(form) ~= 'table' then return values end
    for i, inp in ipairs(inputs or {}) do values[i] = form[inp.name] end
    return values
end

-----------------------------------------------------------------------------
-- Estado da tela no cliente (puro: o client/gov.lua só executa o que isto decide)
-----------------------------------------------------------------------------

M.STALE_TEXT = 'O painel mudou. Confira e confirme de novo.'
M.UNAVAILABLE_TEXT = 'Opção indisponível. Abra o painel de novo.'

local Screen = {}
Screen.__index = Screen
M.Screen = Screen

---@return table
function Screen.new()
    -- serial: sobe a cada gov.panel recebido; um clique só vale contra o painel que estava na tela.
    -- wanted: o jogador pediu o painel (/governo) e não fechou desde então.
    return setmetatable({ serial = 0, current = nil, open = false, wanted = false }, Screen)
end

---/governo: o próximo painel que chegar abre a tela.
function Screen:request() self.wanted = true end

---Jogador fechou (Esc ou botão) ou a tela falhou: respostas seguintes só avisam.
function Screen:close()
    self.open = false
    self.wanted = false
end

---Chegou um gov.panel.
---@param panel table
---@return string what 'open' | 'update' | 'notify', table? vm
function Screen:panel(panel)
    self.serial = self.serial + 1
    self.current = panel
    if self.open then return 'update', M.build(panel, self.serial) end
    if self.wanted then
        self.open = true
        return 'open', M.build(panel, self.serial)
    end
    return 'notify'
end

---Clique da NUI ({ serial, index, values? }) -> opção do painel atual, ou recusa.
---@param data any
---@return table? option, string? err
function Screen:resolve(data)
    if type(data) ~= 'table' or not self.open then return nil, M.UNAVAILABLE_TEXT end
    if math.tointeger(tonumber(data.serial)) ~= self.serial then return nil, M.STALE_TEXT end
    local option = M.option_at(self.current, data.index)
    if not option then return nil, M.UNAVAILABLE_TEXT end
    return option
end

return M
