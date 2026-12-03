-- Códigos de `detail` que a ponte devolve ao motor (docs/CONTRACT.md §2): estáveis, em inglês,
-- snake_case, com sufixos opcionais `:<sub>` (ex.: `spawn_error:vehicle`, `recover:3`). O motor
-- decide por eles (ex.: `player_offline` => retryable no ledger), então texto livre em português
-- quebra a integração sem erro visível.
--
-- A varredura cobre TODOS os .lua de modules/ e server/ (não só uma lista fixa): um módulo novo
-- já nasce coberto.
local MoneyService = require 'modules.money_service'
local validate = require 'modules.validate'
local money = require 'modules.money'

-- código: snake_case, com zero ou mais sufixos `:<sub>`. Um literal pode terminar em ':' quando é o
-- prefixo de uma concatenação (`'recover:' .. step`).
local CODE = '^[a-z][a-z0-9_]*$'
local function is_code(s)
    local head, rest = s:match('^([^:]*)(.*)$')
    if not head:match(CODE) then return false end
    for sub in rest:gmatch(':([^:]*)') do
        if sub ~= '' and not sub:match('^[a-z0-9_]+$') then return false end
    end
    return true
end

-- Onde um `detail` (ou um erro que vira `detail`) aparece como literal no código.
local PATTERNS = {
    "'rejected',%s*'([^']*)'",
    "'failed',%s*'([^']*)'",
    "return nil,%s*'([^']*)'",
    "return false,%s*'([^']*)'",
    "reject%('([^']*)'%)",
    "fail%('([^']*)'%)",
    "detail%s*=%s*'([^']*)'",
    -- detail montado com fallback: `detail or 'x'`, `err or 'x'`, `e or 'x'`
    "detail%s+or%s+'([^']*)'",
    "%f[%w_]err%s+or%s+'([^']*)'",
    "%f[%w_]e%s+or%s+'([^']*)'",
}

local function lua_files()
    local p = io.popen("find modules server -name '*.lua' | sort")
    local files = {}
    for line in p:lines() do files[#files + 1] = line end
    p:close()
    return files
end

local function read(f)
    local fh = assert(io.open(f, 'r'))
    local s = fh:read('a')
    fh:close()
    return s
end

local function scan(src)
    local hits = {}
    for _, pat in ipairs(PATTERNS) do
        for code in src:gmatch(pat) do hits[#hits + 1] = code end
    end
    return hits
end

describe('códigos de detail (contrato)', function()
    it('o próprio teste reconhece códigos válidos e inválidos', function()
        for _, ok in ipairs({ 'player_offline', 'spawn_error:vehicle', 'recover:3', 'recover:3:skipped', 'recover:' }) do
            assert.is_true(is_code(ok), ok)
        end
        for _, bad in ipairs({ 'jogador offline', 'Player_Offline', 'spawn_error:Vehicle', 'saldo insuficiente', '' }) do
            assert.is_false(is_code(bad), bad)
        end
        -- fallback com `or` também é pego
        assert.are.same({ 'texto livre' }, scan("local d = err or 'texto livre'"))
        assert.are.same({ 'spawn_error' }, scan("return abort('failed', x or (err or 'spawn_error'))"))
        assert.are.same({ 'forced' }, scan("delete, detail = true, detail or 'forced'"))
    end)

    local files = lua_files()
    it('varre todos os módulos (modules/ e server/)', function()
        assert.is_true(#files >= 30, 'poucos arquivos encontrados: ' .. #files)
    end)

    local total = 0
    for _, f in ipairs(files) do
        it('só códigos em ' .. f, function()
            for _, code in ipairs(scan(read(f))) do
                total = total + 1
                assert.is_true(is_code(code), ('%s: detail fora do padrão: %q'):format(f, code))
            end
        end)
    end

    it('a varredura encontrou detail de verdade (o padrão do teste não quebrou)', function()
        assert.is_true(total >= 100, 'só ' .. total .. ' detail encontrados')
    end)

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
