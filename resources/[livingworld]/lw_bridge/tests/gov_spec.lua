-- Painel do governador (ADR 0011 §5.1; CONTRACT.md v0.5). Parte da ponte de GOV-11 (citizenid do
-- servidor, limite de taxa) e de GOV-12 (gov.panel com o jogador offline -> rejected player_offline).
local GovService = require 'modules.gov.service'
local Menu = require 'modules.gov.menu'
local Dispatcher = require 'modules.dispatcher'
local Ledger = require 'modules.command_ledger'
local validate = require 'modules.validate'

local NOW = 1796271600 -- 2026-12-03T04:20:00Z
local CMD_ID = '44444444-4444-4444-8444-444444444444'

local function cfg(over)
    local c = GovService.load_config(function(_, d) return d end, function(_, d) return d end)
    c.enabled = true
    for k, v in pairs(over or {}) do c[k] = v end
    return c
end

-- Serviço com tudo injetado; `clock.ms` avança à mão.
local function new(over)
    local emitted, notified, shown = {}, {}, {}
    local clock = { ms = 0 }
    local svc = GovService.new({
        cfg = cfg(over and over.cfg),
        emit = function(t, p) emitted[#emitted + 1] = { type = t, payload = p } end,
        get_citizenid = function(src) return ({ [7] = 'ABC123', [8] = 'XYZ789' })[src] end,
        get_source = (over and over.get_source) or function(cid) return ({ ABC123 = 7, XYZ789 = 8 })[cid] end,
        now_ms = function() return clock.ms end,
        show = function(src, panel, cb) shown[#shown + 1] = { src = src, panel = panel, cb = cb } end,
        notify = function(src, text) notified[#notified + 1] = { src = src, text = text } end,
    })
    return svc, emitted, notified, shown, clock
end

local function panel(over)
    local p = {
        citizenid = 'ABC123',
        reply_to = '55555555-5555-4555-8555-555555555555',
        title = 'Governo de San Andreas: Resumo',
        sections = {
            { title = 'Tesouro do estado', rows = { { label = 'Saldo', value = '$ 1.234' } } },
        },
        options = {
            { label = 'Ver: Fiscal', action = 'panel.view', params = { view = 'fiscal' } },
            { label = 'Decreto', action = 'budget.decree', params = {}, inputs = {
                { name = 'security', label = 'Segurança', type = 'number', min = 0, max = 10000, default = 3000 },
            } },
        },
    }
    for k, v in pairs(over or {}) do p[k] = v end
    return p
end

describe('gov: configuração', function()
    it('padrões: desligado, 5/10s para ações e 30/10s para leitura, 10 s de prazo', function()
        local c = GovService.load_config(function(_, d) return d end, function(_, d) return d end)
        assert.is_false(c.enabled)
        assert.are.same({ max = 5, window_ms = 10000 }, c.action_rate)
        assert.are.same({ max = 30, window_ms = 10000 }, c.view_rate)
        assert.are.equal(10000, c.panel_timeout_ms)
    end)

    it('taxa inválida volta ao padrão; prazo fica entre 1 e 30 s', function()
        assert.is_nil(GovService.parse_rate('5 por 10'))
        assert.is_nil(GovService.parse_rate('0/10s'))
        assert.are.same({ max = 3, window_ms = 60000 }, GovService.parse_rate(' 3/60s '))
        local c = GovService.load_config(
            function(n, d) return n == 'lw_gov_action_rate' and 'muitas' or d end,
            function(n, d) return n == 'lw_gov_panel_timeout_ms' and 999999 or d end)
        assert.are.same({ max = 5, window_ms = 10000 }, c.action_rate)
        assert.are.equal(30000, c.panel_timeout_ms)
    end)

    it('gov.panel é tipo do contrato (sem handler -> rejected not_implemented)', function()
        assert.is_true(validate.COMMAND_TYPES['gov.panel'])
    end)
end)

describe('gov: clique no painel (GOV-11, ponte)', function()
    it('o citizenid é o do SOURCE: o do cliente é ignorado', function()
        local svc, emitted = new()
        assert.are.equal('emitted', svc:on_client_action(7, 'budget.decree', { security = 3400, citizenid = 'XYZ789' }))
        assert.are.equal(1, #emitted)
        assert.are.equal('gov.action', emitted[1].type)
        assert.are.same({ citizenid = 'ABC123', action = 'budget.decree', params = { security = 3400 } }, emitted[1].payload)
    end)

    it('source sem personagem carregado não emite nada', function()
        local svc, emitted = new()
        assert.are.equal('no_player', svc:on_client_action(99, 'panel.view', {}))
        assert.are.equal(0, #emitted)
    end)

    it('forget (saída do jogador) esvazia a janela do limite de ações', function()
        local svc, emitted = new({ cfg = { action_rate = { max = 1, window_ms = 10000 } } })
        assert.are.equal('emitted', svc:on_client_action(7, 'budget.decree', { security = 3400 }))
        assert.are_not.equal('emitted', svc:on_client_action(7, 'budget.decree', { security = 3400 }))
        svc:forget('ABC123')
        assert.are.equal('emitted', svc:on_client_action(7, 'budget.decree', { security = 3400 }))
        assert.are.equal(2, #emitted)
    end)

    it('sem params: o campo some (tabela vazia viraria [] no json)', function()
        local svc, emitted = new()
        svc:on_client_action(7, 'panel.view', {})
        assert.are.same({ citizenid = 'ABC123', action = 'panel.view' }, emitted[1].payload)
        assert.is_nil(emitted[1].payload.params)
    end)

    it('ação ou params fora do formato são descartados', function()
        local svc, emitted = new()
        for _, a in ipairs({ 'PANEL.VIEW', 'panel', 'panel.view; drop', 42, ('a'):rep(70) .. '.b' }) do
            assert.are.equal('invalid', svc:on_client_action(7, a, {}))
        end
        assert.are.equal('invalid', svc:on_client_action(7, 'panel.view', { View = 'x' }))
        assert.are.equal('invalid', svc:on_client_action(7, 'panel.view', { view = { nested = true } }))
        assert.are.equal('invalid', svc:on_client_action(7, 'panel.view', { view = 'a\nb' }))
        assert.are.equal('invalid', svc:on_client_action(7, 'budget.decree', { security = 1.5 }))
        local many = {}
        for i = 1, 13 do many['k' .. string.char(96 + i)] = i end
        assert.are.equal('invalid', svc:on_client_action(7, 'budget.decree', many))
        assert.are.equal(0, #emitted)
    end)

    it('a 6ª ação de mudança em 10 s não chega ao motor; 10 panel.view seguidos chegam', function()
        local svc, emitted, notified, _, clock = new()
        for i = 1, 5 do assert.are.equal('emitted', svc:on_client_action(7, 'budget.decree', { security = 3000 + i })) end
        assert.are.equal('rate_limited', svc:on_client_action(7, 'budget.decree', { security = 3010 }))
        assert.are.equal(5, #emitted)
        assert.are.equal(1, #notified)
        for _ = 1, 10 do assert.are.equal('emitted', svc:on_client_action(7, 'panel.view', { view = 'fiscal' })) end
        assert.are.equal(15, #emitted)
        -- Outro jogador tem a própria janela.
        assert.are.equal('emitted', svc:on_client_action(8, 'bill.sanction', {}))
        -- A janela desliza: 10 s depois da 1ª, cabe de novo.
        clock.ms = 10000
        assert.are.equal('emitted', svc:on_client_action(7, 'budget.decree', { security = 3011 }))
    end)

    it('leitura também tem limite (30/10s), só contra abuso', function()
        local svc = new()
        for _ = 1, 30 do assert.are.equal('emitted', svc:on_client_action(7, 'panel.view', {})) end
        assert.are.equal('rate_limited', svc:on_client_action(7, 'panel.view', {}))
    end)

    it('painel desligado (lw_gov_enabled 0): avisa e não emite', function()
        local svc, emitted, notified = new({ cfg = { enabled = false } })
        assert.are.equal('disabled', svc:on_client_action(7, 'panel.view', {}))
        assert.are.equal(0, #emitted)
        assert.are.equal(1, #notified)
    end)
end)

describe('gov: comando gov.panel', function()
    local function dispatch(svc)
        local ledger = Ledger.new({ rand = function(_, b) return b end })
        local d = Dispatcher.new({ ledger = ledger, now = function() return NOW end })
        d:register_async('gov.panel', function(cmd, complete) return svc:panel_command(cmd, complete) end)
        return d, ledger
    end
    local function cmd(payload)
        return { seq = 1, id = CMD_ID, type = 'gov.panel', issued_at = '2026-12-03T04:19:00Z', payload = payload }
    end

    it('GOV-12: jogador offline -> rejected player_offline', function()
        local svc = new({ get_source = function() return nil end })
        local d = dispatch(svc)
        local action, r = d:process(cmd(panel()))
        assert.are.equal('report', action)
        assert.are.equal('rejected', r.status)
        assert.are.equal('player_offline', r.detail)
    end)

    it('mostra ao jogador e reporta {shown} quando o cliente confirma', function()
        local svc, _, _, shown = new()
        local d, ledger = dispatch(svc)
        assert.are.equal('pending', (d:process(cmd(panel()))))
        assert.are.equal(1, #shown)
        assert.are.equal(7, shown[1].src)
        shown[1].cb(true)
        local r = ledger:get(CMD_ID).result
        assert.are.equal('ok', r.status)
        assert.are.same({ shown = true }, r.data)
    end)

    it('sem resposta do cliente no prazo -> failed client_timeout', function()
        local svc, _, _, shown = new()
        local d, ledger = dispatch(svc)
        d:process(cmd(panel()))
        shown[1].cb(nil)
        local r = ledger:get(CMD_ID).result
        assert.are.equal('failed', r.status)
        assert.are.equal('client_timeout', r.detail)
    end)

    it('árvore fora do contrato -> rejected invalid_payload (nada mostrado)', function()
        local bad = {
            panel({ title = 'a\nb' }),
            panel({ title = ('x'):rep(81) }),
            panel({ sections = { { title = 'S', rows = { { label = 'L', value = ('v'):rep(121) } } } } }),
            panel({ options = { { label = 'X', action = 'nada' } } }),
            panel({ options = { { label = 'X', action = 'a.b', inputs = { { name = 'Bad', label = 'L', type = 'number' } } } } }),
            panel({ notice = { code = 'Nao', text = 'x' } }),
        }
        local tooMany = {}
        for i = 1, 9 do tooMany[i] = { title = 'S' .. i, rows = {} } end
        bad[#bad + 1] = panel({ sections = tooMany })
        for _, p in ipairs(bad) do
            local svc, _, _, shown = new()
            local _, r = dispatch(svc):process(cmd(p))
            assert.are.equal('rejected', r.status)
            assert.are.equal('invalid_payload', r.detail)
            assert.are.equal(0, #shown)
        end
        local svc = new()
        local _, r = dispatch(svc):process(cmd(panel({ citizenid = 'a-b' })))
        assert.are.equal('invalid_citizenid', r.detail)
    end)
end)

describe('gov: menu do ox_lib (só mostra e repassa)', function()
    it('aviso no topo, seções curtas em linha, longas em submenu, opções com índice', function()
        local rows = {}
        for i = 1, 15 do rows[i] = { label = 'Deputado ' .. i, value = '555010' .. ('%04d'):format(i) } end
        local p = panel({
            notice = { code = 'not_governor', text = 'Só leitura.' },
            sections = {
                { title = 'Tesouro do estado', rows = { { label = 'Saldo', value = '$ 1.234' } } },
                { title = 'Deputados (contato)', rows = rows },
            },
        })
        local main, subs = Menu.context(p)
        assert.are.equal('lw_gov', main.id)
        assert.are.equal(p.title, main.title)
        local o = main.options
        assert.are.same({ title = 'Só leitura.', icon = 'circle-exclamation', readOnly = true }, o[1])
        assert.are.equal('Tesouro do estado', o[2].title)
        assert.are.same({ title = 'Saldo', description = '$ 1.234', readOnly = true }, o[3])
        assert.are.equal('lw_gov_s2', o[4].menu)
        assert.are.equal(1, #subs)
        assert.are.equal(15, #subs[1].options)
        assert.are.equal('lw_gov', subs[1].menu)
        assert.are.equal(1, o[5].option_index)
        assert.is_false(o[5].arrow)
        assert.are.equal(2, o[6].option_index)
        assert.is_true(o[6].arrow)
        -- Nenhuma função no modelo: o cliente acrescenta o onSelect.
        for _, opt in ipairs(o) do
            for _, v in pairs(opt) do assert.are_not.equal('function', type(v)) end
        end
    end)

    it('entradas: número inteiro e texto curto viram params, junto dos fixos', function()
        local inputs = {
            { name = 'security', label = 'Segurança', type = 'number', min = 0, max = 10000, default = 3000 },
            { name = 'title', label = 'Ementa', type = 'text' },
        }
        local rows = Menu.dialog_rows(inputs)
        assert.are.same({ type = 'number', label = 'Segurança', default = 3000, min = 0, max = 10000, required = true }, rows[1])
        assert.are.equal('input', rows[2].type)
        assert.are.same({ view = 'x', security = 3400, title = 'Saúde já' }, Menu.collect(inputs, { 3400, '  Saúde já ' }, { view = 'x' }))
        assert.is_nil((Menu.collect(inputs, { 3400.5, 'a' })))
        assert.is_nil((Menu.collect(inputs, { 1, '   ' })))
        assert.is_nil((Menu.collect(inputs, nil)))
    end)
end)
