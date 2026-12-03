-- Integração Dispatcher + Ledger + MoneyService reais, com KVP simulado que sobrevive a "reinícios"
-- (cada reinício cria Dispatcher, Ledger e MoneyService novos sobre o mesmo store).
local Dispatcher = require 'modules.dispatcher'
local Ledger = require 'modules.command_ledger'
local MoneyService = require 'modules.money_service'

local T0 = 1796271600 -- 2026-12-03T04:20:00Z

local function new_store()
    local data = {}
    return {
        data = data,
        get = function(k) return data[k] end,
        set = function(k, v) data[k] = v end,
        delete = function(k) data[k] = nil end,
    }
end

local function new_players(balance)
    local p = { balance = balance, removes = 0, adds = 0, saves = 0 }
    p.get_source = function(cid) return cid == 'ABC12345' and 1 or nil end
    p.get_balance = function() return p.balance end
    p.remove = function(_, _, units) p.removes = p.removes + 1; p.balance = p.balance - units; return true end
    p.add = function(_, _, units) p.adds = p.adds + 1; p.balance = p.balance + units; return true end
    p.persist = function() p.saves = p.saves + 1 end
    return p
end

-- "Sobe" a ponte: instâncias novas, mesmo store e mesmos jogadores; relógio controlável.
local function boot(store, players, clock)
    local money = MoneyService.new({ store = store, players = players, max_cents = 1000000000 })
    local d = Dispatcher.new({ ledger = Ledger.new(), now = function() return clock.now end })
    d:register('money.charge_player', function(c) return money:execute('charge', c) end,
        { replay = function(c) return money:replay('charge', c) end })
    d:register('money.pay_player', function(c) return money:execute('pay', c) end,
        { replay = function(c) return money:replay('pay', c) end })
    return d
end

local function charge(over)
    local c = {
        seq = 1,
        id = '11111111-1111-4111-8111-111111111111',
        type = 'money.charge_player',
        deadline = '2026-12-03T04:25:00Z',
        payload = { citizenid = 'ABC12345', account = 'bank', amount_cents = 2500, reason = 'corrida',
            idempotency_key = 'task-1:charge' },
    }
    for k, v in pairs(over or {}) do c[k] = v end
    return c
end

describe('integração dispatcher + dinheiro com reinício', function()
    it('comando aplicado e reentregue após reinício com deadline vencido devolve o resultado gravado', function()
        local store, players, clock = new_store(), new_players(100), { now = T0 }
        local _, r1 = boot(store, players, clock):process(charge())
        assert.are.equal('ok', r1.status)
        assert.are.equal(75, players.balance)

        -- POST do resultado falhou; a ponte reinicia; o motor reentrega 10 min depois do issue.
        clock.now = T0 + 600
        local action, r2 = boot(store, players, clock):process(charge())
        assert.are.equal('report', action)
        assert.are.equal('ok', r2.status)
        assert.are.same({ charged = true }, r2.data)
        assert.are.equal(75, players.balance)
        assert.are.equal(1, players.removes)
    end)

    it('pagamento idem: resultado gravado vence o deadline, sem pagar de novo', function()
        local store, players, clock = new_store(), new_players(0), { now = T0 }
        local pay = charge({ type = 'money.pay_player' })
        boot(store, players, clock):process(pay)
        clock.now = T0 + 3600
        local _, r = boot(store, players, clock):process(pay)
        assert.are.equal('ok', r.status)
        assert.are.same({ paid = true }, r.data)
        assert.are.equal(25, players.balance)
        assert.are.equal(1, players.adds)
    end)

    it('estado incerto (applying) também vence o deadline: failed incerto, nunca "deadline"', function()
        local store, players, clock = new_store(), new_players(100), { now = T0 + 600 }
        store.set('money:task-1:charge', { state = 'applying', fp = 'charge|ABC12345|bank|2500' })
        local _, r = boot(store, players, clock):process(charge())
        assert.are.equal('failed', r.status)
        assert.is_true(r.data.uncertain)
        assert.are.equal(0, players.removes)
    end)

    it('sem registro gravado e deadline vencido -> failed "deadline" sem mover dinheiro', function()
        local store, players, clock = new_store(), new_players(100), { now = T0 + 600 }
        local _, r = boot(store, players, clock):process(charge())
        assert.are.equal('failed', r.status)
        assert.are.equal('deadline', r.detail)
        assert.are.equal(0, players.removes)
        assert.is_nil(store.data['money:task-1:charge'])
    end)

    it('outro comando com a mesma chave após reinício e deadline vencido também recebe o gravado', function()
        local store, players, clock = new_store(), new_players(100), { now = T0 }
        boot(store, players, clock):process(charge())
        clock.now = T0 + 600
        local _, r = boot(store, players, clock):process(charge({ id = '22222222-2222-4222-8222-222222222222', seq = 9 }))
        assert.are.equal('ok', r.status)
        assert.are.equal(1, players.removes)
    end)

    it('persiste o jogador (Save) depois de mover o dinheiro', function()
        local store, players, clock = new_store(), new_players(100), { now = T0 }
        boot(store, players, clock):process(charge())
        assert.are.equal(1, players.saves)
    end)

    it('tolerância de relógio: deadline dentro da folga ainda executa', function()
        local store, players = new_store(), new_players(100)
        local money = MoneyService.new({ store = store, players = players, max_cents = 1000000000 })
        local d = Dispatcher.new({ ledger = Ledger.new(), now = function() return T0 + 301 end, deadline_grace_s = 2 })
        d:register('money.charge_player', function(c) return money:execute('charge', c) end)
        local _, r = d:process(charge()) -- deadline T0+300, agora T0+301, folga 2 s
        assert.are.equal('ok', r.status)
        local d2 = Dispatcher.new({ ledger = Ledger.new(), now = function() return T0 + 302 end, deadline_grace_s = 2 })
        assert.is_true(d2:expired(charge()))
    end)
end)

describe('dispatcher: replay genérico', function()
    it('replay que devolve nil não interfere; erro no replay cai no fluxo normal', function()
        local d = Dispatcher.new({ ledger = Ledger.new(), now = function() return T0 end })
        d:register('money.pay_player', function() return 'ok', nil, { paid = true } end,
            { replay = function() error('kvp quebrado') end })
        local _, r = d:process(charge({ type = 'money.pay_player' }))
        assert.are.equal('ok', r.status)
    end)

    it('register sem opts continua funcionando (API compatível)', function()
        local d = Dispatcher.new({ ledger = Ledger.new(), now = function() return T0 end })
        d:register('money.pay_player', function() return 'ok' end)
        local _, r = d:process(charge({ type = 'money.pay_player' }))
        assert.are.equal('ok', r.status)
    end)
end)
