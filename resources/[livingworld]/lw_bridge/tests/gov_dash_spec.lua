-- Gabinete v2: o campo opcional `data` do gov.panel (números estruturados pelo motor) no modelo da
-- NUI. A ponte não calcula nada: confere a forma (service.validate_data), repassa os blocos e liga
-- cada número à opção do painel que age sobre ele, SEMPRE por índice da opção.
local View = require 'modules.gov.view'
local GovService = require 'modules.gov.service'
local P = require 'tests.fixtures.gov_panels_v2'
local Legacy = require 'tests.fixtures.gov_panels'

local function tab_keys(vm)
    local out = {}
    for _, t in ipairs(vm.tabs) do out[#out + 1] = t.key end
    return out
end

local function block(vm, kind, title)
    for _, b in ipairs(vm.dash.blocks) do
        if b.kind == kind and (title == nil or b.title == title) then return b end
    end
end

local function deep_copy(t)
    if type(t) ~= 'table' then return t end
    local c = {}
    for k, v in pairs(t) do c[k] = deep_copy(v) end
    return c
end

describe('gov dash: validação do servidor', function()
    it('as amostras v2 (mesmo formato do motor, validadas pelo zod) passam com o data intacto', function()
        for _, k in ipairs(P.ORDER) do
            local p = deep_copy(P[k])
            local ok, err = GovService.validate_panel(p)
            assert.is_true(ok, k .. ': ' .. tostring(err))
            assert.is_table(p.data, k)
        end
    end)

    it('data fora do formato é descartado sem recusar o painel (o texto continua)', function()
        local bad = {
            { view = 'summary', blocks = { { kind = 'kpis', title = 'x', items = { { label = 'linha\nquebrada' } } } } },
            { view = 'Resumo', blocks = {} },
            { view = 'summary', blocks = { { kind = 'kpis', ['Chave'] = 1 } } },
            { view = 'summary', blocks = { { kind = 'kpis', value = 1.5 } } },
            { view = 'summary', blocks = { { kind = 'kpis', f = function() end } } },
            'texto',
        }
        for i, d in ipairs(bad) do
            local p = deep_copy(P.summary)
            p.data = d
            local ok, err = GovService.validate_panel(p)
            assert.is_true(ok, i .. ': ' .. tostring(err))
            assert.is_nil(p.data, 'caso ' .. i)
        end
        -- Profundidade e tamanho limitados.
        local deep = {}
        local cur = deep
        for _ = 1, 12 do cur.a = {} cur = cur.a end
        assert.is_false(GovService.validate_data({ view = 'summary', blocks = { deep } }))
        local big = {}
        for i = 1, 5000 do big[i] = i end
        assert.is_false(GovService.validate_data({ view = 'summary', blocks = { { kind = 'series', lines = big } } }))
    end)

    it('o panel_command avisa no log quando descarta o data, e mostra o painel', function()
        local logs, shown = {}, nil
        local svc = GovService.new({
            cfg = { enabled = true, action_rate = { max = 5, window_ms = 10000 }, view_rate = { max = 30, window_ms = 10000 } },
            emit = function() end,
            get_citizenid = function() return 'ABC123' end,
            get_source = function() return 7 end,
            now_ms = function() return 0 end,
            show = function(_, panel) shown = panel end,
            log = function(level, msg) logs[#logs + 1] = level .. ':' .. msg end,
        })
        local p = deep_copy(P.summary)
        p.data = { view = 'summary', blocks = { { kind = 'kpis', title = 'a\tb' } } }
        local status = svc:panel_command({ payload = p }, function() return true end)
        assert.is_nil(status)
        assert.is_table(shown)
        assert.is_nil(shown.data)
        assert.matches('campo data', logs[1])
    end)
end)

describe('gov dash: modelo da tela', function()
    it('abas novas na ordem: Resumo, Receita, Orçamento, Projetos, Opinião, Pessoas', function()
        local vm = View.build(P.summary, 3)
        assert.are.same({ 'summary', 'revenue', 'fiscal', 'bills', 'poll', 'people' }, tab_keys(vm))
        assert.are.equal('Receita', vm.tabs[2].label)
        assert.are.equal('Opinião', vm.tabs[5].label)
        assert.are.equal('summary', vm.view)
        assert.are.equal('summary', vm.dash.view)
        -- Os números passam como o motor mandou (nada recalculado na ponte).
        local kpis = block(vm, 'kpis')
        assert.are.same(P.summary.data.blocks[1].items[2], kpis.items[2])
        assert.are.equal(8, #kpis.items)
    end)

    it('a visão vem do data mesmo com título desconhecido; motor antigo (Pesquisa) ainda é poll', function()
        local p = deep_copy(P.poll)
        p.title = 'Governo de San Andreas: Outro nome'
        assert.are.equal('poll', View.build(p).view)
        local vm = View.build(Legacy.poll)
        assert.are.equal('poll', vm.view)
        assert.is_nil(vm.dash)
    end)

    it('Receita: cada imposto ligado à proposta que muda a SUA alíquota (por índice)', function()
        local vm = View.build(P.revenue)
        local taxes = block(vm, 'taxes')
        assert.are.equal(2, #taxes.items)
        for _, it in ipairs(taxes.items) do
            local opt = P.revenue.options[it.propose]
            assert.are.equal('bill.propose', opt.action)
            assert.are.equal('set_tax_rate', opt.params.kind)
            assert.are.equal(it.key, opt.params.tax)
            -- A ação da NUI resolve pelo mesmo índice.
            local a
            for _, x in ipairs(vm.actions) do if x.index == it.propose then a = x end end
            assert.are.equal('propose', a.group)
        end
        assert.are.equal(1000, taxes.items[1].rate_bps)
        assert.are.equal(700, taxes.items[2].next_rate_bps)
    end)

    it('Receita com a crise: a curva de cada imposto chega intacta à NUI, e a 40% estima menos que hoje', function()
        -- O motor manda a curva (laffer) no item; a NUI estima com html/tax_estimate.js, que o teste do
        -- motor confere contra o fechamento alíquota a alíquota. Aqui: o que a ponte entrega basta para
        -- a conta do contrato (CONTRACT.md, bloco taxes) dar a 40% menos que a arrecadação de hoje.
        local p = deep_copy(P.revenue)
        local taxes
        for _, b in ipairs(p.data.blocks) do if b.kind == 'taxes' then taxes = b end end
        local function factor(rate, l)
            local d = math.max(0, rate - l.ref_bps)
            return math.max(l.floor_bps, 10000 - (16 * d * d) // 10000)
        end
        -- Medido na revisão: IR em 18% e consumo em 17%, base gravada já encolhida pela curva.
        local cases = { income = { rate = 1800, ref = 1400 }, consumption = { rate = 1700, ref = 1200 } }
        for _, it in ipairs(taxes.items) do
            local c = cases[it.key]
            local l = { ref_bps = c.ref, base_cents = 100000000, curve = 16, floor_bps = 2500 }
            it.rate_bps = c.rate
            it.base_cents = 100000000 * factor(c.rate, l) // 10000
            it.revenue_cents = it.base_cents * c.rate // 10000
            it.laffer = l
        end
        local ok, err = GovService.validate_panel(p)
        assert.is_true(ok, tostring(err))
        assert.is_table(p.data)
        local vm = View.build(p)
        for _, it in ipairs(block(vm, 'taxes').items) do
            local l = it.laffer
            assert.are.same({ ref_bps = cases[it.key].ref, base_cents = 100000000, curve = 16, floor_bps = 2500 }, l)
            local est = (l.base_cents * factor(4000, l) // 10000) // 100 * 100 * 4000 // 10000
            assert.is_true(est < it.revenue_cents, it.key .. ': ' .. est .. ' >= ' .. it.revenue_cents)
            -- A conta linear (sem a curva) prometia mais que o dobro: é o número que a tela não mostra mais.
            assert.is_true(it.base_cents * 4000 // 10000 > 2 * it.revenue_cents, it.key)
        end
    end)

    it('Orçamento: o bloco liga o decreto e as propostas de gasto total e de fatias', function()
        local vm = View.build(P.fiscal)
        local b = block(vm, 'budget')
        assert.are.equal('budget.decree', P.fiscal.options[b.decree].action)
        assert.are.equal('set_spending_total', P.fiscal.options[b.propose_total].params.kind)
        assert.are.equal('set_budget_shares', P.fiscal.options[b.propose_shares].params.kind)
        assert.are.equal(4, #b.items)
        assert.are.equal('Camila Rocha', b.items[2].holder)
    end)

    it('Orçamento: contingenciamento liga a ação budget.freeze e repassa congelado e efetivo por área', function()
        local vm = View.build(P.fiscal)
        local b = block(vm, 'budget')
        assert.are.equal('budget.freeze', P.fiscal.options[b.freeze].action)
        assert.are.equal(3000, b.freeze_max_bps)
        assert.are.equal('2026-W51', b.freeze_target)
        assert.is_false(b.freeze_used)
        assert.is_false(b.freeze_opinion)
        assert.are.equal(115500, b.frozen_total_cents)
        assert.are.equal(1000, b.items[2].frozen_bps)
        assert.are.equal(b.items[2].cents - b.items[2].frozen_cents, b.items[2].effective_cents)
        assert.is_nil(b.items[1].frozen_bps)
        -- A ação vira grupo próprio, com entradas em bps (sem a soma de 100% do decreto de fatias).
        local fa
        for _, a in ipairs(vm.actions) do if a.action == 'budget.freeze' then fa = a end end
        assert.are.equal('freeze', fa.group)
        assert.are.equal(b.freeze, fa.index)
        assert.are.equal(4, #fa.inputs)
        for _, inp in ipairs(fa.inputs) do
            assert.are.equal('bps', inp.unit)
            assert.are.equal(3000, inp.max)
        end
        assert.are.equal(1000, fa.inputs[2].default)
    end)

    it('Projetos: autor com partido, previsão por partido e as ações de cada projeto por índice', function()
        local vm = View.build(P.bills)
        local bills = block(vm, 'bills')
        local by = {}
        for _, it in ipairs(bills.items) do by[it.number] = it end
        assert.are.equal('Rafael Monteiro', by[7].author.name)
        assert.are.equal('Governador', by[7].author.role)
        assert.are.equal('Renova San Andreas', by[7].author.party)
        assert.are.equal(15, by[7].forecast.yes + by[7].forecast.no + by[7].forecast.abstain)
        local actions = {}
        for _, i in ipairs(by[5].actions) do actions[#actions + 1] = P.bills.options[i].action end
        assert.are.same({ 'bill.sanction', 'bill.veto' }, actions)
        assert.are.equal('bill.position', P.bills.options[by[7].actions[1]].action)
        assert.are.same({}, by[4].actions) -- rejeitado: nada a fazer
        assert.are.equal(15, #by[5].votes)
    end)

    it('Pessoas: telefone canônico para copiar; pasta e orçamento dos secretários', function()
        local vm = View.build(P.people)
        local cab = block(vm, 'people', 'Gabinete')
        assert.are.equal('Governador', cab.items[1].role)
        assert.are.equal('5550104420', cab.items[3].phone_digits)
        assert.are.equal('security', cab.items[3].portfolio)
        local deps = block(vm, 'people', 'Deputados')
        assert.are.equal(15, #deps.items)
        assert.is_nil(deps.items[15].phone_digits)
        assert.are.equal(15, block(vm, 'seats').total)
    end)

    it('não governador: leitura, só abas públicas e nenhuma ação ligada', function()
        local vm = View.build(P.bills_readonly)
        assert.is_true(vm.readonly)
        assert.are.same({ 'bills', 'people' }, tab_keys(vm))
        for _, it in ipairs(block(vm, 'bills').items) do assert.are.same({}, it.actions) end
    end)

    it('barra do topo: head repassado como veio; leitura só com o público', function()
        local vm = View.build(P.fiscal)
        assert.are.same(P.fiscal.data.head, vm.dash.head)
        assert.are.equal(500, vm.dash.head.decree_shift_bps)
        local ro = View.build(P.bills_readonly)
        assert.is_nil(ro.dash.head.balance_cents)
        assert.is_nil(ro.dash.head.approval)
        assert.are.equal('04/01/2027', ro.dash.head.election)
    end)

    it('ações levam o tipo da proposta (kind/tax) para o texto da confirmação', function()
        local vm = View.build(P.revenue)
        local kinds = {}
        for _, a in ipairs(vm.actions) do kinds[#kinds + 1] = (a.kind or '-') .. ':' .. (a.tax or '-') end
        assert.are.same({ 'set_tax_rate:income', 'set_tax_rate:consumption' }, kinds)
        local f = View.build(P.fiscal)
        assert.is_nil(f.actions[1].kind) -- decreto: sem kind
        assert.are.equal('set_spending_total', f.actions[2].kind)
    end)

    it('Projetos: tema, resumo, objetivo, proposta e linha do tempo passam intactos; "meus" só do governador', function()
        local vm = View.build(P.bills)
        local by = {}
        for _, it in ipairs(block(vm, 'bills').items) do by[it.number] = it end
        assert.are.equal('Imposto de renda', by[7].theme)
        assert.are.equal('Imposto de renda: 10,00% → 9,00%', by[7].summary)
        assert.are.equal(900, by[7].proposal.value)
        assert.are.equal(1000, by[7].proposal.from)
        assert.is_true(by[7].mine)
        assert.are.equal(15, #by[7].forecast.deputies)
        assert.are.equal('Proposto', by[7].events[1].text)
        assert.are.equal('enacted', by[3].status)
        assert.are.same({}, by[3].actions)
        local ro = View.build(P.bills_readonly)
        for _, it in ipairs(block(ro, 'bills').items) do assert.is_nil(it.mine) end
    end)

    it('o clique continua só por índice + serial (o data não muda o caminho de volta)', function()
        local screen = View.Screen.new()
        screen:request()
        local what, vm = screen:panel(P.revenue)
        assert.are.equal('open', what)
        local idx = block(vm, 'taxes').items[1].propose
        local opt = screen:resolve({ serial = vm.serial, index = idx, values = { title = 'Renda', rate_bps = '1100' } })
        assert.are.equal('bill.propose', opt.action)
        screen:panel(P.fiscal)
        local stale, err = screen:resolve({ serial = vm.serial, index = idx })
        assert.is_nil(stale)
        assert.are.equal(View.STALE_TEXT, err)
    end)
end)
