-- Códigos de `detail` que a ponte devolve ao motor (docs/CONTRACT.md §2): estáveis, em inglês,
-- snake_case. O motor decide por eles (ex.: `player_offline` => retryable no ledger), então
-- texto livre em português quebra a integração sem erro visível.
local MoneyService = require 'modules.money_service'
local validate = require 'modules.validate'
local money = require 'modules.money'

local CODE = '^[a-z][a-z0-9_]*$'

-- Arquivos cujos `detail` vão para o motor como resultado de comando.
local FILES = {
    'modules/validate.lua',
    'modules/money.lua',
    'modules/money_service.lua',
    'modules/dispatcher.lua',
    'modules/physical/payload.lua',
    'modules/physical/geo.lua',
    'modules/physical/fsm.lua',
    'modules/phone/service.lua',
    'server/physical/main.lua',
}

local function read(f)
    local fh = assert(io.open(f, 'r'))
    local s = fh:read('a')
    fh:close()
    return s
end

describe('códigos de detail (contrato)', function()
    for _, f in ipairs(FILES) do
        it('só códigos snake_case em ' .. f, function()
            local src = read(f)
            local found = 0
            -- 'rejected'/'failed' seguidos de um literal; erros de validação `return nil|false, '<x>'`
            for _, pat in ipairs({
                "'rejected',%s*'([^']*)'",
                "'failed',%s*'([^']*)'",
                "return nil,%s*'([^']*)'",
                "return false,%s*'([^']*)'",
                "reject%('([^']*)'%)",
                "detail%s*=%s*'([^']*)'",
            }) do
                for code in src:gmatch(pat) do
                    found = found + 1
                    assert.truthy(code:match(CODE), ('%s: detail fora do padrão: %q'):format(f, code))
                end
            end
            assert.is_true(found > 0, f .. ': nenhum detail encontrado (padrão do teste quebrou?)')
        end)
    end

    it('detalhes compostos de coordenadas também são códigos', function()
        local payload = require 'modules.physical.payload'
        local cfg = require('modules.physical.config').load(function(_, d) return d end, function(_, d) return d end)
        local _, err = payload.drive_to({
            citizen_id = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', task_id = 't', destination = { x = 1e9, y = 0, z = 0 },
        })
        assert.are.equal('destination_coords_out_of_map', err)
        local _, err2 = payload.dematerialize({
            citizen_id = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', task_id = 't', away_hint = { x = 'a', y = 0, z = 0 },
        }, cfg)
        assert.are.equal('away_hint_invalid_coords', err2)
    end)
end)

describe('dinheiro: códigos que o motor usa para decidir', function()
    local function store()
        local data = {}
        return { get = function(k) return data[k] end, set = function(k, v) data[k] = v end, delete = function(k) data[k] = nil end }
    end
    local cmd = {
        id = '11111111-1111-4111-8111-111111111111',
        payload = { citizenid = 'ABC123', account = 'bank', amount_cents = 2500, reason = 'corrida', idempotency_key = 'k-1' },
    }

    it('jogador offline -> rejected player_offline (o motor reenfileira com a mesma chave)', function()
        local svc = MoneyService.new({
            store = store(),
            players = { get_source = function() return nil end },
            now_iso = function() return '2026-12-03T00:00:00Z' end,
        })
        local status, detail = svc:execute('charge', cmd)
        assert.are.equal('rejected', status)
        assert.are.equal('player_offline', detail)
    end)

    it('validação: códigos exatos', function()
        assert.are.equal('amount_not_multiple_of_100', select(2, money.cents_to_units(150)))
        assert.are.equal('invalid_amount', select(2, money.cents_to_units(-100)))
        assert.are.equal('invalid_account', select(2, validate.money_payload({ citizenid = 'A', account = 'cash' }, 100)))
        local ok, err = validate.command({ id = 'x' })
        assert.is_false(ok)
        assert.are.equal('invalid_command_id', err)
    end)
end)
