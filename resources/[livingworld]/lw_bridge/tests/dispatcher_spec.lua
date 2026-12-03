local Dispatcher = require 'modules.dispatcher'
local Ledger = require 'modules.command_ledger'
local validate = require 'modules.validate'

local NOW = 1796271600 -- 2026-12-03T04:20:00Z

local function cmd(over)
    local c = {
        seq = 1,
        id = '11111111-1111-4111-8111-111111111111',
        type = 'money.pay_player',
        issued_at = '2026-12-03T04:19:00Z',
        deadline = '2026-12-03T04:25:00Z',
        payload = {},
    }
    for k, v in pairs(over or {}) do c[k] = v end
    return c
end

local function new()
    local ledger = Ledger.new({ rand = function(_, b) return b end })
    local d = Dispatcher.new({ ledger = ledger, now = function() return NOW end })
    return d, ledger
end

describe('dispatcher de comandos', function()
    it('executa o handler registrado e grava o resultado', function()
        local d, ledger = new()
        local calls = 0
        d:register('money.pay_player', function() calls = calls + 1; return 'ok', nil, { paid = true } end)
        local action, r = d:process(cmd())
        assert.are.equal('report', action)
        assert.are.equal('ok', r.status)
        assert.are.same({ paid = true }, r.data)
        assert.are.equal(1, calls)
        assert.are.equal(1, ledger.max_seq)
    end)

    it('dedupe: mesmo id nunca reexecuta e reenvia o mesmo resultado', function()
        local d, ledger = new()
        local calls = 0
        d:register('money.pay_player', function() calls = calls + 1; return 'ok', nil, { paid = true } end)
        local _, r1 = d:process(cmd())
        ledger:mark_reported(cmd().id)
        local action, r2 = d:process(cmd({ seq = 7 }))
        assert.are.equal('resend', action)
        assert.are.equal(r1, r2)
        assert.are.equal(1, calls)
        assert.are.same({ cmd().id }, ledger:due(0)) -- volta para a caixa de saída
        assert.are.equal(7, ledger.max_seq)
    end)

    it('deadline vencido -> failed "deadline" sem chamar o handler', function()
        local d = new()
        local called = false
        d:register('money.pay_player', function() called = true; return 'ok' end)
        local _, r = d:process(cmd({ deadline = '2026-12-03T04:19:59Z' }))
        assert.are.equal('failed', r.status)
        assert.are.equal('deadline', r.detail)
        assert.is_false(called)
    end)

    it('deadline exatamente agora também venceu', function()
        local d = new()
        d:register('money.pay_player', function() return 'ok' end)
        local _, r = d:process(cmd({ deadline = '2026-12-03T04:20:00Z' }))
        assert.are.equal('deadline', r.detail)
    end)

    it('tipos do contrato ainda sem handler -> rejected "não implementado"', function()
        local d = new()
        for t in pairs(validate.COMMAND_TYPES) do
            if not t:match('^money%.') then
                local _, r = d:process(cmd({ type = t, id = ('%08d-1111-4111-8111-111111111111'):format(#t) }))
                assert.are.equal('rejected', r.status)
                assert.are.equal('não implementado', r.detail)
            end
        end
    end)

    it('tipo fora do contrato -> rejected', function()
        local d = new()
        local _, r = d:process(cmd({ type = 'server.execute_command' }))
        assert.are.equal('rejected', r.status)
        assert.are.equal('tipo de comando desconhecido', r.detail)
    end)

    it('erro no handler vira failed sem derrubar a ponte', function()
        local d = new()
        d:register('money.pay_player', function() error('boom') end)
        local _, r = d:process(cmd())
        assert.are.equal('failed', r.status)
    end)

    it('status inválido do handler vira failed', function()
        local d = new()
        d:register('money.pay_player', function() return 'talvez' end)
        local _, r = d:process(cmd())
        assert.are.equal('failed', r.status)
    end)

    it('envelope inválido com id válido -> rejected; sem id -> skip', function()
        local d = new()
        local _, r = d:process(cmd({ payload = 'os.exit()' }))
        assert.are.equal('rejected', r.status)
        local _, r2 = d:process(cmd({ id = '22222222-2222-4222-8222-222222222222', deadline = 'amanhã' }))
        assert.are.equal('rejected', r2.status)
        assert.are.equal('skip', (d:process({ seq = 3, id = 'x', type = 'money.pay_player' })))
        assert.are.equal('skip', (d:process('lixo')))
    end)

    it('ordena por seq', function()
        local sorted = Dispatcher.sort({ { seq = 3 }, { seq = 1 }, 'lixo', { seq = 2 } })
        assert.are.same({ 1, 2, 3 }, { sorted[1].seq, sorted[2].seq, sorted[3].seq })
    end)
end)

describe('ledger de comandos (caixa de saída de resultados)', function()
    it('reenvia resultado com backoff até ser entregue', function()
        local l = Ledger.new({ base_ms = 1000, max_backoff_ms = 8000, rand = function(_, b) return b end })
        l:put('a', { status = 'ok' })
        assert.are.same({ 'a' }, l:due(0))
        assert.are.equal(1000, l:report_failed('a', 0))
        assert.are.same({}, l:due(999))
        assert.are.same({ 'a' }, l:due(1000))
        l:mark_reported('a')
        assert.are.same({}, l:due(99999))
        assert.is_not_nil(l:get('a')) -- continua lembrado para dedupe
    end)

    it('put não sobrescreve resultado já gravado', function()
        local l = Ledger.new()
        l:put('a', { status = 'ok' })
        l:put('a', { status = 'failed' })
        assert.are.equal('ok', l:get('a').result.status)
    end)

    it('despeja só registros já reportados quando passa do limite', function()
        local l = Ledger.new({ max = 2 })
        l:put('a', { status = 'ok' }); l:mark_reported('a')
        l:put('b', { status = 'ok' })
        l:put('c', { status = 'ok' })
        assert.is_nil(l:get('a'))
        assert.is_not_nil(l:get('b'))
        l:put('d', { status = 'ok' }) -- b e c não reportados: ninguém é despejado
        assert.is_not_nil(l:get('b'))
        assert.is_not_nil(l:get('c'))
    end)

    it('max_seq só cresce', function()
        local l = Ledger.new()
        l:observe_seq(5); l:observe_seq(3); l:observe_seq(9.0)
        assert.are.equal(9, l.max_seq)
        assert.are.equal('integer', math.type(l.max_seq))
    end)
end)
