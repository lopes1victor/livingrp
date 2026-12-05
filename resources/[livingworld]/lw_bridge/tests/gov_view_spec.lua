-- Painel do governador em NUI: modelo de tela (modules/gov/view.lua) a partir do gov.panel.
-- A ponte só mostra e repassa: estes testes cobrem a leitura dos valores já formatados pelo motor,
-- as abas, a escolha de layout e o caminho de volta (índice + valores -> ação/params da opção).
local View = require 'modules.gov.view'
local Menu = require 'modules.gov.menu'
local GovService = require 'modules.gov.service'
local P = require 'tests.fixtures.gov_panels'

local function tab_keys(vm)
    local out = {}
    for _, t in ipairs(vm.tabs) do out[#out + 1] = t.key end
    return out
end

local function section(vm, title_prefix)
    for _, s in ipairs(vm.sections) do
        if s.title:sub(1, #title_prefix) == title_prefix then return s end
    end
end

describe('gov view: leitura dos valores do motor', function()
    it('dinheiro: "$ 1.234.567" vira dólares inteiros e é mostrado como R$', function()
        assert.are.equal(1234567, View.parse_money('$ 1.234.567'))
        assert.are.equal(-18100, View.parse_money('-$ 18.100'))
        assert.are.equal(0, View.parse_money('$ 0'))
        assert.is_nil(View.parse_money('$ 1.23'))
        assert.is_nil(View.parse_money('$ 1234.567'))
        assert.is_nil(View.parse_money('1.234'))
        assert.are.equal('R$ 1.234', View.money_text('$ 1.234'))
        assert.are.equal('-R$ 18.100', View.money_text('-$ 18.100'))
        assert.are.equal('Gasto semanal total em R$ 1.000', View.money_text('Gasto semanal total em $ 1.000'))
        assert.are.equal('R$ 5', View.money_text('R$ 5'))
    end)

    it('percentual em bps, aprovação com sinal, cadeiras, placar e telefone', function()
        assert.are.equal(1250, View.parse_bps('12,50%'))
        assert.are.equal(-50, View.parse_bps('-0,50%'))
        assert.is_nil(View.parse_bps('12.50%'))

        local v = View.parse_value('32,00% ($ 185.600)')
        assert.are.same({ kind = 'pct_money', display = '32,00% (R$ 185.600)', bps = 3200, money = 185600, money_display = 'R$ 185.600' }, v)
        v = View.parse_value('$ 612.400 / $ 580.000 / -$ 18.100')
        assert.are.equal('triple', v.kind)
        assert.are.same({ 612400, 580000, -18100 }, { v.revenue, v.spend, v.net })
        assert.are.same({ kind = 'signed', num = 12, display = '+12' }, View.parse_value('+12'))
        assert.are.same({ kind = 'signed', num = -100, display = '-100' }, View.parse_value('-100'))
        assert.are.same({ kind = 'count', num = 6, display = '6 cadeiras' }, View.parse_value('6 cadeiras'))
        v = View.parse_value('9 sim, 5 não, 1 abstenções')
        assert.are.same({ 9, 5, 1 }, { v.yes, v.no, v.abstain })
        -- Telefone não é confundido com aprovação (número curto) nem com data.
        assert.are.same({ kind = 'phone', phone = '5550104411', display = '5550104411' }, View.parse_value('5550104411'))
        assert.are.equal('phone', View.parse_value('555-010-4411').kind)
        assert.are.equal('text', View.parse_value('04/12/2026').kind)
        assert.are.equal('text', View.parse_value('sem número').kind)
        assert.are.equal('text', View.parse_value('vago').kind)
    end)

    it('título: cabeçalho, visão e marca de leitura', function()
        assert.are.same({ 'Governo de San Andreas', 'Resumo', false }, { View.parse_title('Governo de San Andreas: Resumo') })
        assert.are.same({ 'Governo de San Andreas', 'Projetos', true }, { View.parse_title('Governo de San Andreas: Projetos (leitura)') })
        assert.are.same({ 'Sem visão', '', false }, { View.parse_title('Sem visão') })
    end)

    it('nome e complemento entre parênteses', function()
        assert.are.same({ 'Helena Prado', 'Renova San Andreas, Los Santos' }, { View.split_paren('Helena Prado (Renova San Andreas, Los Santos)') })
        assert.are.same({ 'vago' }, { View.split_paren('vago') })
    end)
end)

describe('gov view: unidades das entradas', function()
    it('bps, centavos, escolha a partir do rótulo; senão nada', function()
        assert.are.equal('bps', View.input_unit({ name = 'security', label = 'Segurança (centésimos de %; vale de 2026-W50)', type = 'number' }))
        assert.are.equal('cents', View.input_unit({ name = 'weekly_cents', label = 'Gasto semanal', type = 'number' }))
        local unit, choices = View.input_unit({ name = 'position', label = 'Posição (-1 contra, 0 neutro, 1 a favor)', type = 'number', min = -1, max = 1 })
        assert.are.equal('choice', unit)
        assert.are.same({ { value = -1, label = 'contra' }, { value = 0, label = 'neutro' }, { value = 1, label = 'a favor' } }, choices)
        -- Lista que não cobre a faixa inteira: campo numérico comum.
        assert.is_nil((View.input_unit({ name = 'x', label = 'X (-1 contra, 1 a favor)', type = 'number', min = -1, max = 1 })))
        assert.is_nil((View.input_unit({ name = 'title', label = 'Título (curto)', type = 'text' })))
    end)
end)

describe('gov view: modelo da tela a partir do gov.panel', function()
    it('as amostras passam na validação do servidor (mesmo formato do motor)', function()
        for _, k in ipairs(P.ORDER) do
            local ok, err = GovService.validate_panel(P[k])
            assert.is_true(ok, k .. ': ' .. tostring(err))
        end
    end)

    it('Resumo: abas na ordem fixa, a atual sem índice, aviso ok, aprovação/tesouro/mandato', function()
        local vm = View.build(P.summary)
        assert.are.equal('summary', vm.view)
        assert.is_false(vm.readonly)
        assert.are.same({ 'summary', 'fiscal', 'bills', 'poll', 'people' }, tab_keys(vm))
        assert.are.same({ key = 'summary', label = 'Resumo', active = true }, vm.tabs[1])
        assert.are.same({ key = 'fiscal', label = 'Orçamento', index = 1, active = false }, vm.tabs[2])
        assert.are.equal('Projetos de lei', vm.tabs[3].label)
        assert.are.same({ code = 'ok', text = P.summary.notice.text, ok = true }, vm.notice)
        assert.are.equal('approval', vm.sections[1].layout)
        assert.are.equal(12, vm.sections[1].rows[1].num)
        assert.are.equal('stats', vm.sections[2].layout)
        assert.are.equal(4825310, vm.sections[2].rows[1].money)
        assert.are.equal('R$ 4.825.310', vm.sections[2].rows[1].display)
        assert.are.equal('stats', vm.sections[3].layout)
        -- Abas não são ações.
        assert.are.same({}, vm.actions)
    end)

    it('Orçamento: barras, histórico e o decreto com índice e unidade bps', function()
        local vm = View.build(P.fiscal)
        assert.are.equal('fiscal', vm.view)
        assert.are.equal('bars', section(vm, 'Alíquotas').layout)
        local spend = section(vm, 'Gasto semanal')
        assert.are.equal('bars', spend.layout)
        assert.are.equal('money', spend.rows[1].kind)
        assert.are.equal(3200, spend.rows[2].bps)
        assert.are.equal('history', section(vm, 'Últimas semanas').layout)
        assert.are.equal(1, #vm.actions)
        local d = vm.actions[1]
        assert.are.equal(1, d.index)
        assert.are.equal('decree', d.group)
        assert.are.equal('budget.decree', d.action)
        assert.are.equal(4, #d.inputs)
        assert.are.equal('bps', d.inputs[1].unit)
        assert.are.equal(3200, d.inputs[1].default)
    end)

    it('Projetos: cartões por projeto com as ações dele, voto nominal, propostas agrupadas', function()
        local vm = View.build(P.bills)
        local b7 = vm.sections[1]
        assert.are.equal('bill', b7.layout)
        assert.are.equal(7, b7.bill)
        assert.are.equal('em votação', b7.status)
        assert.are.same({ 1 }, b7.actions)
        local b6 = vm.sections[2]
        assert.are.equal('aprovado, aguarda sanção', b6.status)
        assert.are.same({ 2, 3 }, b6.actions)
        assert.are.equal('score', b6.rows[3].kind)
        assert.are.equal('votes', vm.sections[3].layout)
        assert.are.equal(6, vm.sections[3].bill)

        local groups = {}
        for _, a in ipairs(vm.actions) do groups[#groups + 1] = a.group end
        assert.are.same({ 'bill', 'bill', 'bill', 'propose', 'propose', 'propose', 'propose' }, groups)
        assert.is_true(vm.actions[3].danger) -- veto
        assert.is_false(vm.actions[2].danger)
        assert.are.equal('choice', vm.actions[1].inputs[1].unit)
        assert.are.equal('cents', vm.actions[6].inputs[2].unit)
    end)

    it('Pessoas: cadeiras, cartões do executivo e contatos com telefone', function()
        local vm = View.build(P.people)
        assert.are.equal('seats', vm.sections[1].layout)
        local ex = vm.sections[2]
        assert.are.equal('cards', ex.layout)
        assert.are.same({ 'Vice-governador', 'Antônio Leme', 'Renova San Andreas' }, { ex.rows[1].label, ex.rows[1].name, ex.rows[1].meta })
        assert.are.same({ 'Joana Barros' }, { ex.rows[2].name, ex.rows[2].meta })
        local c = vm.sections[3]
        assert.are.equal('contacts', c.layout)
        assert.are.same({ 'Helena Prado', 'Renova San Andreas, Los Santos', '5550104411' }, { c.rows[1].name, c.rows[1].meta, c.rows[1].phone })
        assert.is_nil(c.rows[6].phone)
    end)

    it('Pesquisa e leitura: aprovação por faixa; não governador vê só as públicas', function()
        local vm = View.build(P.poll)
        assert.are.equal('poll', vm.view)
        for _, s in ipairs(vm.sections) do assert.are.equal('approval', s.layout) end
        vm = View.build(P.bills_readonly)
        assert.is_true(vm.readonly)
        assert.are.equal('bills', vm.view)
        assert.are.same({ 'bills', 'people' }, tab_keys(vm))
        assert.is_false(vm.notice.ok)
        assert.are.same({}, vm.actions)
    end)

    it('visão desconhecida e seção não reconhecida: nada se perde (aba extra, tabela, ação genérica)', function()
        local vm = View.build({
            -- (Agenda virou visão conhecida com a F5-20; o exemplo de visão desconhecida é outro.)
            title = 'Governo de San Andreas: Cerimonial',
            sections = { { title = 'Compromissos', rows = {
                { label = 'a', value = 'x' }, { label = 'b', value = 'y' }, { label = 'c', value = 'z' },
                { label = 'd', value = 'w' }, { label = 'e', value = 'v' },
            } } },
            options = {
                { label = 'Ver: Resumo', action = 'panel.view', params = { view = 'summary' } },
                { label = 'Ver: Gabinete', action = 'panel.view', params = { view = 'cabinet' } },
                { label = 'Nomear secretário', action = 'office.appoint', params = { office = 'state.secretary.health' }, inputs = {
                    { name = 'citizen', label = 'Cidadão', type = 'text' },
                } },
                { label = 'Exonerar', action = 'office.dismiss', params = {} },
            },
        })
        assert.is_nil(vm.view)
        assert.are.same({ 'summary', 'cabinet' }, tab_keys(vm))
        assert.are.equal('Gabinete', vm.tabs[2].label)
        assert.are.equal(2, vm.tabs[2].index)
        assert.are.equal('table', vm.sections[1].layout)
        assert.are.equal(2, #vm.actions)
        assert.are.same({ 'other', 3, false }, { vm.actions[1].group, vm.actions[1].index, vm.actions[1].danger })
        assert.is_true(vm.actions[2].danger)
    end)
end)

describe('gov view: volta da NUI (índice + valores)', function()
    it('option_at só aceita índice inteiro dentro da lista', function()
        assert.are.equal(P.fiscal.options[1], View.option_at(P.fiscal, 1))
        assert.are.equal(P.fiscal.options[2], View.option_at(P.fiscal, '2'))
        assert.is_nil(View.option_at(P.fiscal, 0))
        assert.is_nil(View.option_at(P.fiscal, #P.fiscal.options + 1))
        assert.is_nil(View.option_at(P.fiscal, 1.5))
        assert.is_nil(View.option_at(P.fiscal, 'x'))
        assert.is_nil(View.option_at(nil, 1))
    end)

    it('valores por nome viram params com os fixos da opção (pelo mesmo Menu.collect)', function()
        local opt = P.bills.options[4] -- Propor: imposto de renda
        local values = View.values_from_form(opt.inputs, { rate_bps = '1100', title = '  Menos IR  ', citizenid = 'HACK' })
        local params = Menu.collect(opt.inputs, values, opt.params)
        assert.are.same({ kind = 'set_tax_rate', tax = 'income', title = 'Menos IR', rate_bps = 1100 }, params)

        local decree = P.fiscal.options[1]
        params = Menu.collect(decree.inputs, View.values_from_form(decree.inputs, { security = 3000, health = '3000', education = 2200, infrastructure = 1800 }), decree.params)
        assert.are.same({ security = 3000, health = 3000, education = 2200, infrastructure = 1800 }, params)

        -- Campo vazio, ausente ou não inteiro: recusado no cliente (o motor valida a faixa de novo).
        assert.is_nil((Menu.collect(opt.inputs, View.values_from_form(opt.inputs, { title = 'x', rate_bps = '' }), opt.params)))
        assert.is_nil((Menu.collect(opt.inputs, View.values_from_form(opt.inputs, { title = 'x' }), opt.params)))
        assert.is_nil((Menu.collect(opt.inputs, View.values_from_form(opt.inputs, { title = 'x', rate_bps = '11,5' }), opt.params)))
        assert.are.same({}, View.values_from_form(opt.inputs, 'lixo'))
    end)

    it('o params final passa no build_action do servidor', function()
        local opt = P.bills.options[1] -- posição no projeto 7
        local params = Menu.collect(opt.inputs, View.values_from_form(opt.inputs, { position = '-1' }), opt.params)
        local payload = GovService.build_action('ABC123', opt.action, params)
        assert.are.same({ citizenid = 'ABC123', action = 'bill.position', params = { bill = 7, position = -1 } }, payload)
    end)
end)

describe('gov view: estado da tela (serial, abrir, avisar)', function()
    it('/governo abre; painéis seguintes atualizam com serial novo; o vm leva o serial', function()
        local s = View.Screen.new()
        assert.are.equal('notify', (s:panel(P.summary))) -- ninguém pediu: só avisa
        s:request()
        local what, vm = s:panel(P.summary)
        assert.are.equal('open', what)
        assert.are.equal(2, vm.serial)
        assert.is_true(s.open)
        what, vm = s:panel(P.fiscal)
        assert.are.equal('update', what)
        assert.are.equal(3, vm.serial)
    end)

    it('clique com serial velho é recusado, mesmo com índice válido no painel novo', function()
        local s = View.Screen.new()
        s:request()
        local _, old = s:panel(P.bills)            -- índice 2 = sancionar o projeto 6
        local _, new = s:panel(P.fiscal)           -- chegou outro painel antes do Confirmar
        local opt, err = s:resolve({ serial = old.serial, index = 2 })
        assert.is_nil(opt)
        assert.are.equal('O painel mudou. Confira e confirme de novo.', err)
        assert.is_nil((s:resolve({ index = 1 })))  -- sem serial
        assert.is_nil((s:resolve('lixo')))
        assert.are.equal(P.fiscal.options[1], (s:resolve({ serial = new.serial, index = 1 })))
        assert.are.equal(P.fiscal.options[1], (s:resolve({ serial = new.serial + 0.0, index = 1.0 })))
        assert.is_nil((s:resolve({ serial = new.serial, index = 99 })))
    end)

    it('fechada pelo jogador: a resposta seguinte só avisa e nenhum clique vale', function()
        local s = View.Screen.new()
        s:request()
        local _, vm = s:panel(P.fiscal)
        s:close()
        assert.is_nil((s:resolve({ serial = vm.serial, index = 1 })))
        assert.are.equal('notify', (s:panel(P.summary)))
        assert.is_false(s.open)
        s:request()
        assert.are.equal('open', (s:panel(P.summary)))
    end)
end)

describe('gov view: reenvio da tela depois do ready', function()
    it('o vm refeito do painel atual leva o serial em vigor e o clique dele vale', function()
        local s = View.Screen.new()
        s:request()
        s:panel(P.summary)
        s:panel(P.fiscal) -- chegou outro enquanto a página carregava
        local vm = View.build(s.current, s.serial)
        assert.are.equal('fiscal', vm.view)
        assert.are.equal(P.fiscal.options[1], (s:resolve({ serial = vm.serial, index = 1 })))
    end)
end)
