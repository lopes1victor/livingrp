local Dispatcher = require 'modules.dispatcher'
local Ledger = require 'modules.command_ledger'
local Journal = require 'modules.command_journal'

local NOW = 1796271600 -- 2026-12-03T04:20:00Z
local ID = '33333333-3333-4333-8333-333333333333'

local function mem_store()
    local data = {}
    return { get = function(k) return data[k] end, set = function(k, v) data[k] = v end }
end

local function cmd(over)
    local c = { seq = 1, id = ID, type = 'npc.materialize', issued_at = '2026-12-03T04:19:00Z',
        deadline = '2026-12-03T04:25:00Z', payload = {} }
    for k, v in pairs(over or {}) do c[k] = v end
    return c
end

-- Monta dispatcher + journal como o server/physical/main.lua faz.
local function new(store, now)
    local journal = Journal.new({ store = store, key = 'lw:phys_journal' })
    local ledger = Ledger.new({ rand = function(_, b) return b end })
    local d = Dispatcher.new({ ledger = ledger, now = function() return now or NOW end })
    local hooks = {
        replay = function(c)
            local j = journal:get(c.id)
            if not j then return nil end
            if j.result then return j.result.status, j.result.detail, j.result.data end
            return 'failed', 'bridge_restart'
        end,
        on_pending = function(c) journal:pending(c.id) end,
        on_done = function(c, r) journal:done(c.id, r) end,
    }
    return d, ledger, hooks
end

describe('dispatcher assíncrono', function()
    it('aceita, fica pendente (sem reportar) e reporta ao completar', function()
        local d, ledger, hooks = new(mem_store())
        local done
        d:register_async('npc.materialize', function(_, complete) done = complete end, hooks)
        local action, r = d:process(cmd())
        assert.are.equal('pending', action)
        assert.are.equal('pending', r.status)
        assert.are.same({}, ledger:due(0))
        assert.is_true(done('ok', nil, { ped_net_id = 7 }))
        assert.are.same({ ID }, ledger:due(0))
        assert.are.equal(7, ledger:get(ID).result.data.ped_net_id)
        assert.is_false(done('failed', 'de novo')) -- só a primeira vale
        assert.are.equal('ok', ledger:get(ID).result.status)
    end)

    it('reentrega durante a execução não reexecuta', function()
        local d, _, hooks = new(mem_store())
        local calls = 0
        d:register_async('npc.materialize', function() calls = calls + 1 end, hooks)
        d:process(cmd())
        assert.are.equal('pending', (d:process(cmd({ seq = 2 }))))
        assert.are.equal(1, calls)
    end)

    it('resultado síncrono (ex.: rejected por payload) é reportado na hora', function()
        local d, ledger, hooks = new(mem_store())
        d:register_async('npc.materialize', function() return 'rejected', 'ped_model não permitido' end, hooks)
        local action, r = d:process(cmd())
        assert.are.equal('report', action)
        assert.are.equal('rejected', r.status)
        assert.are.same({ ID }, ledger:due(0))
    end)

    it('erro no handler e status inválido viram failed', function()
        local d, _, hooks = new(mem_store())
        d:register_async('npc.materialize', function() error('boom') end, hooks)
        assert.are.equal('failed', select(2, d:process(cmd())).status)
        local d2, ledger2, hooks2 = new(mem_store())
        local done
        d2:register_async('npc.materialize', function(_, c) done = c end, hooks2)
        d2:process(cmd())
        done('talvez')
        assert.are.equal('failed', ledger2:get(ID).result.status)
    end)

    it('deadline vencido não chama o handler', function()
        local d, _, hooks = new(mem_store())
        local called = false
        d:register_async('npc.materialize', function() called = true end, hooks)
        local _, r = d:process(cmd({ deadline = '2026-12-03T04:19:00Z' }))
        assert.are.equal('deadline', r.detail)
        assert.is_false(called)
    end)
end)

describe('dedupe persistido (journal em KVP) através de reinício', function()
    it('resultado gravado é reenviado após reinício, mesmo com deadline vencido; nunca reexecuta', function()
        local store = mem_store()
        local d1, _, h1 = new(store)
        local done
        d1:register_async('npc.materialize', function(_, c) done = c end, h1)
        d1:process(cmd())
        done('ok', nil, { ped_net_id = 9 })

        -- reinício: ledger em memória vazio, relógio depois do deadline
        local d2, ledger2, h2 = new(store, NOW + 3600)
        local calls = 0
        d2:register_async('npc.materialize', function() calls = calls + 1 end, h2)
        local action, r = d2:process(cmd({ seq = 1 }))
        assert.are.equal('report', action)
        assert.are.equal('ok', r.status)
        assert.are.equal(9, r.data.ped_net_id)
        assert.are.equal(0, calls)
        assert.are.same({ ID }, ledger2:due(0))
    end)

    it('comando que estava em execução quando a ponte caiu -> failed bridge_restart (sem reexecutar)', function()
        local store = mem_store()
        local d1, _, h1 = new(store)
        d1:register_async('npc.materialize', function() end, h1) -- nunca completa
        d1:process(cmd())

        local d2, _, h2 = new(store)
        local calls = 0
        d2:register_async('npc.materialize', function() calls = calls + 1 end, h2)
        local _, r = d2:process(cmd())
        assert.are.same({ 'failed', 'bridge_restart' }, { r.status, r.detail })
        assert.are.equal(0, calls)
        -- e o journal agora guarda o resultado final
        local d3, _, h3 = new(store, NOW + 99999)
        d3:register_async('npc.materialize', function() calls = calls + 1 end, h3)
        assert.are.equal('bridge_restart', select(2, d3:process(cmd())).detail)
    end)

    it('journal limita o tamanho descartando os mais antigos', function()
        local store = mem_store()
        local j = Journal.new({ store = store, max = 3 })
        for i = 1, 5 do j:done('id' .. i, { status = 'ok' }) end
        local j2 = Journal.new({ store = store, max = 3 })
        assert.is_nil(j2:get('id1'))
        assert.is_nil(j2:get('id2'))
        assert.are.equal('ok', j2:get('id5').result.status)
    end)

    it('done não sobrescreve resultado gravado', function()
        local j = Journal.new({ store = mem_store() })
        j:pending('a')
        assert.is_nil(j:get('a').result)
        j:done('a', { status = 'ok' })
        j:done('a', { status = 'failed' })
        assert.are.equal('ok', j:get('a').result.status)
    end)
end)

describe('ledger com pendentes', function()
    it('pendente não é despejado nem reportado; requeue é no-op', function()
        local l = Ledger.new({ max = 1 })
        l:put_pending('p')
        l:put('a', { status = 'ok' }); l:mark_reported('a')
        assert.is_not_nil(l:get('p'))
        l:requeue('p')
        assert.are.same({}, l:due(0))
        assert.is_true(l:resolve('p', { status = 'ok' }))
        assert.is_false(l:resolve('p', { status = 'failed' }))
        assert.are.same({ 'p' }, l:due(0))
    end)
end)

describe('journal: despejo só de resolvidos', function()
    it('pendentes nunca são despejados (comando longo não pode ser reexecutado após reinício)', function()
        local store = mem_store()
        local j = Journal.new({ store = store, max = 2 })
        j:pending('longo')
        for i = 1, 4 do j:done('id' .. i, { status = 'ok' }) end
        local j2 = Journal.new({ store = store, max = 2 })
        assert.is_not_nil(j2:get('longo'))
        assert.is_nil(j2:get('longo').result)
        assert.is_nil(j2:get('id1'))
        assert.are.equal('ok', j2:get('id4').result.status)
    end)
end)
