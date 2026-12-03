local MoneyService = require 'modules.money_service'
local validate = require 'modules.validate'

-- Store em memória que imita o KVP do servidor (persistente entre "reinícios" da ponte).
local function new_store()
    local data = {}
    return {
        data = data,
        get = function(k) return data[k] end,
        set = function(k, v) data[k] = v end,
        delete = function(k) data[k] = nil end,
    }
end

-- Jogador fake do qbx_core: saldo em unidades; 'bank' pode ficar negativo no Qbox real.
local function new_players(online)
    local p = { balances = {}, calls = { remove = 0, add = 0, statement = 0 } }
    for cid, bal in pairs(online) do p.balances[cid] = bal end
    local src_of = {}
    local i = 0
    for cid in pairs(online) do i = i + 1; src_of[cid] = i end
    local cid_of = {}
    for cid, s in pairs(src_of) do cid_of[s] = cid end
    p.get_source = function(cid) return src_of[cid] end
    p.get_balance = function(src) return p.balances[cid_of[src]] end
    p.remove = function(src, _, units)
        p.calls.remove = p.calls.remove + 1
        p.balances[cid_of[src]] = p.balances[cid_of[src]] - units
        return true
    end
    p.add = function(src, _, units)
        p.calls.add = p.calls.add + 1
        p.balances[cid_of[src]] = p.balances[cid_of[src]] + units
        return true
    end
    p.statement = function() p.calls.statement = p.calls.statement + 1 end
    return p
end

local function svc(store, players)
    return MoneyService.new({ store = store, players = players, max_cents = 1000000000 })
end

local function cmd(over, id)
    local payload = { citizenid = 'ABC12345', account = 'bank', amount_cents = 2500, reason = 'corrida do Carlos',
        idempotency_key = 'task-1:charge' }
    for k, v in pairs(over or {}) do payload[k] = v end
    return { id = id or '11111111-1111-4111-8111-111111111111', type = 'money.charge_player', payload = payload }
end

describe('money.charge_player', function()
    it('debita o banco e confirma charged=true', function()
        local store, players = new_store(), new_players({ ABC12345 = 100 })
        local status, detail, data = svc(store, players):execute('charge', cmd())
        assert.are.equal('ok', status)
        assert.is_nil(detail)
        assert.are.same({ charged = true }, data)
        assert.are.equal(75, players.balances.ABC12345)
        assert.are.equal(1, players.calls.statement)
    end)

    it('idempotência: mesma idempotency_key (outro comando) não cobra de novo', function()
        local store, players = new_store(), new_players({ ABC12345 = 100 })
        local s = svc(store, players)
        s:execute('charge', cmd())
        local status, _, data = s:execute('charge', cmd(nil, '22222222-2222-4222-8222-222222222222'))
        assert.are.equal('ok', status)
        assert.are.same({ charged = true }, data)
        assert.are.equal(75, players.balances.ABC12345)
        assert.are.equal(1, players.calls.remove)
    end)

    it('idempotência sobrevive a reinício da ponte (KVP persistido)', function()
        local store, players = new_store(), new_players({ ABC12345 = 100 })
        svc(store, players):execute('charge', cmd())
        local restarted = svc(store, players) -- nova instância, mesmo KVP
        local status = restarted:execute('charge', cmd())
        assert.are.equal('ok', status)
        assert.are.equal(75, players.balances.ABC12345)
        assert.are.equal(1, players.calls.remove)
    end)

    it('queda entre gravar intenção e confirmar -> failed incerto, sem cobrar de novo', function()
        local store, players = new_store(), new_players({ ABC12345 = 100 })
        store.set('money:task-1:charge', { state = 'applying', fp = 'charge|ABC12345|bank|2500' })
        local status, detail, data = svc(store, players):execute('charge', cmd())
        assert.are.equal('failed', status)
        assert.are.equal('unknown_after_restart', detail)
        assert.is_true(data.uncertain)
        assert.are.equal(0, players.calls.remove)
        -- e continua estável nas próximas tentativas
        local status2 = svc(store, players):execute('charge', cmd())
        assert.are.equal('failed', status2)
        assert.are.equal(0, players.calls.remove)
    end)

    it('chave reutilizada com payload diferente -> rejected', function()
        local store, players = new_store(), new_players({ ABC12345 = 100 })
        local s = svc(store, players)
        s:execute('charge', cmd())
        local status, detail = s:execute('charge', cmd({ amount_cents = 5000 }))
        assert.are.equal('rejected', status)
        assert.are.equal('idempotency_key_conflict', detail)
        local status2 = s:execute('pay', cmd())
        assert.are.equal('rejected', status2) -- mesma chave usada para cobrar não serve para pagar
        assert.are.equal(75, players.balances.ABC12345)
    end)

    it('saldo insuficiente -> failed charged=false, sem consumir a chave', function()
        local store, players = new_store(), new_players({ ABC12345 = 10 })
        local s = svc(store, players)
        local status, detail, data = s:execute('charge', cmd())
        assert.are.equal('failed', status)
        assert.are.equal('insufficient_funds', detail)
        assert.are.same({ charged = false }, data)
        assert.are.equal(10, players.balances.ABC12345)
        assert.is_nil(store.data['money:task-1:charge'])
        players.balances.ABC12345 = 100
        assert.are.equal('ok', (s:execute('charge', cmd())))
    end)

    it('jogador offline -> rejected', function()
        local store, players = new_store(), new_players({})
        local status, detail = svc(store, players):execute('charge', cmd())
        assert.are.equal('rejected', status)
        assert.are.equal('player_offline', detail)
    end)

    it('qbx_core recusa (hook) -> failed e libera a chave', function()
        local store, players = new_store(), new_players({ ABC12345 = 100 })
        players.remove = function() return false end
        local status, _, data = svc(store, players):execute('charge', cmd())
        assert.are.equal('failed', status)
        assert.are.same({ charged = false }, data)
        assert.is_nil(store.data['money:task-1:charge'])
    end)

    it('erro lançado pelo adaptador -> failed incerto e chave consumida', function()
        local store, players = new_store(), new_players({ ABC12345 = 100 })
        players.remove = function() error('export sumiu') end
        local status, _, data = svc(store, players):execute('charge', cmd())
        assert.are.equal('failed', status)
        assert.is_true(data.uncertain)
        assert.are.equal('done', store.data['money:task-1:charge'].state)
    end)

    it('falha no extrato não afeta o resultado', function()
        local store, players = new_store(), new_players({ ABC12345 = 100 })
        players.statement = function() error('Renewed-Banking fora') end
        assert.are.equal('ok', (svc(store, players):execute('charge', cmd())))
    end)
end)

describe('money.pay_player', function()
    it('credita o banco e confirma paid=true, uma vez só', function()
        local store, players = new_store(), new_players({ ABC12345 = 0 })
        local s = svc(store, players)
        local p = { idempotency_key = 'salario:2026-12:ABC12345', amount_cents = 150000 }
        local status, _, data = s:execute('pay', cmd(p))
        assert.are.equal('ok', status)
        assert.are.same({ paid = true }, data)
        s:execute('pay', cmd(p, '33333333-3333-4333-8333-333333333333'))
        svc(store, players):execute('pay', cmd(p))
        assert.are.equal(1500, players.balances.ABC12345)
        assert.are.equal(1, players.calls.add)
    end)
end)

describe('validação do payload de dinheiro', function()
    local cases = {
        { { amount_cents = 1550 }, 'amount_not_multiple_of_100' },
        { { amount_cents = 0 }, 'invalid_amount' },
        { { amount_cents = -100 }, 'invalid_amount' },
        { { amount_cents = 25.5 }, 'invalid_amount' },
        { { amount_cents = '2500' }, 'invalid_amount' },
        { { amount_cents = 100000000100 }, 'amount_over_limit' },
        { { account = 'cash' }, 'invalid_account' },
        { { citizenid = 'ABC; DROP TABLE' }, 'invalid_citizenid' },
        { { citizenid = 7 }, 'invalid_citizenid' },
        { { reason = '' }, 'invalid_reason' },
        { { reason = string.rep('x', 201) }, 'invalid_reason' },
        { { idempotency_key = 'chave com espaço' }, 'invalid_idempotency_key' },
        { { idempotency_key = string.rep('k', 129) }, 'invalid_idempotency_key' },
    }
    for _, c in ipairs(cases) do
        it('recusa ' .. c[2] .. ' (' .. tostring(next(c[1])) .. ')', function()
            local store, players = new_store(), new_players({ ABC12345 = 1e9 })
            local status, detail = svc(store, players):execute('charge', cmd(c[1]))
            assert.are.equal('rejected', status)
            assert.are.equal(c[2], detail) -- código exato (CONTRACT §2)
            assert.are.equal(0, players.calls.remove)
        end)
    end

    it('payload ausente', function()
        local _, err = validate.money_payload(nil, 100)
        assert.are.equal('invalid_payload', err)
    end)
end)

describe('impressão digital e limpeza do KVP', function()
    it('reason fica fora da impressão digital: mesma chave com outro reason devolve o gravado', function()
        local store, players = new_store(), new_players({ ABC12345 = 100 })
        local s = svc(store, players)
        s:execute('charge', cmd())
        local status, _, data = s:execute('charge', cmd({ reason = 'outro texto' }))
        assert.are.equal('ok', status)
        assert.are.same({ charged = true }, data)
        assert.are.equal(1, players.calls.remove)
    end)

    it('replay não move dinheiro e devolve nil sem registro', function()
        local store, players = new_store(), new_players({ ABC12345 = 100 })
        local s = svc(store, players)
        assert.is_nil(s:replay('charge', cmd()))
        assert.is_nil(s:replay('charge', { payload = 'lixo' }))
        s:execute('charge', cmd())
        assert.are.equal('ok', (s:replay('charge', cmd())))
        assert.is_nil(s:replay('charge', cmd({ amount_cents = 9900 }))) -- outro payload: execute rejeita
        assert.are.equal(1, players.calls.remove)
    end)

    it('should_purge: só done mais velho que o TTL; applying nunca', function()
        local now = 1796271600
        local day = 86400
        local old = '2026-11-01T00:00:00Z'
        assert.is_true(MoneyService.should_purge({ state = 'done', at = old }, now, 30 * day))
        assert.is_false(MoneyService.should_purge({ state = 'done', at = '2026-12-02T00:00:00Z' }, now, 30 * day))
        assert.is_false(MoneyService.should_purge({ state = 'applying', at = old }, now, 1))
        assert.is_false(MoneyService.should_purge({ state = 'done', at = 'quebrado' }, now, 1))
        assert.is_false(MoneyService.should_purge(nil, now, 1))
    end)
end)
