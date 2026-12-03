local uuid = require 'modules.uuid'
local backoff = require 'modules.backoff'
local time = require 'modules.time'
local throttle = require 'modules.throttle'
local money = require 'modules.money'
local config = require 'modules.config'

describe('uuid', function()
    it('gera v4 válido e único', function()
        local seen = {}
        for _ = 1, 2000 do
            local id = uuid.v4()
            assert.is_true(uuid.is_valid(id))
            assert.are.equal('4', id:sub(15, 15))
            assert.truthy(id:sub(20, 20):match('[89ab]'))
            assert.is_nil(seen[id])
            seen[id] = true
        end
    end)

    it('força versão e variante mesmo com bytes 0xFF', function()
        local id = uuid.v4(function() return 255 end)
        assert.are.equal('ffffffff-ffff-4fff-bfff-ffffffffffff', id)
    end)

    it('recusa formatos inválidos', function()
        for _, v in ipairs({ nil, 42, '', 'abc', '123e4567-e89b-12d3-a456-42661417400', '123e4567e89b12d3a456426614174000',
            'g23e4567-e89b-12d3-a456-426614174000', '123e4567-e89b-12d3-a456-426614174000\n' }) do
            assert.is_false(uuid.is_valid(v))
        end
        assert.is_true(uuid.is_valid('123E4567-E89B-12D3-A456-426614174000'))
    end)
end)

describe('backoff', function()
    local maxr = function(_, b) return b end
    local minr = function(a) return a end

    it('cresce exponencialmente e respeita o teto', function()
        assert.are.equal(1000, backoff.delay(1, 1000, 30000, maxr))
        assert.are.equal(2000, backoff.delay(2, 1000, 30000, maxr))
        assert.are.equal(16000, backoff.delay(5, 1000, 30000, maxr))
        assert.are.equal(30000, backoff.delay(6, 1000, 30000, maxr))
        assert.are.equal(30000, backoff.delay(1000, 1000, 30000, maxr))
    end)

    it('jitter fica entre metade e o valor cheio', function()
        assert.are.equal(500, backoff.delay(1, 1000, 30000, minr))
        for attempt = 1, 40 do
            local d = backoff.delay(attempt, 1000, 30000)
            assert.is_true(d >= 500 and d <= 30000)
        end
    end)
end)

describe('time', function()
    it('converte ISO-8601 UTC', function()
        assert.are.equal(0, time.parse_iso8601('1970-01-01T00:00:00Z'))
        assert.are.equal(1796271600, time.parse_iso8601('2026-12-03T04:20:00Z'))
        assert.are.equal(1796271600.5, time.parse_iso8601('2026-12-03T04:20:00.5Z'))
        assert.are.equal(1796271600, time.parse_iso8601('2026-12-03T01:20:00-03:00'))
        assert.are.equal(1796271600, time.parse_iso8601('2026-12-03T06:20:00+0200'))
        assert.are.equal(951782400, time.parse_iso8601('2000-02-29T00:00:00Z'))
    end)

    it('recusa datas inválidas ou sem fuso', function()
        for _, v in ipairs({ nil, 5, '', '2026-12-03', '2026-12-03T04:20:00', '2026-13-01T00:00:00Z',
            '2026-02-30T00:00:00Z', '2025-02-29T00:00:00Z', '2026-12-03T24:00:00Z', '2026-12-03T04:20:00.Z',
            '2026-12-03T04:20:00+25:00', 'xxxx' }) do
            assert.is_nil(time.parse_iso8601(v))
        end
    end)

    it('formata e faz ida e volta', function()
        assert.are.equal('2026-12-03T04:20:00Z', time.iso_utc(1796271600))
        local now = os.time()
        assert.are.equal(now, time.parse_iso8601(time.iso_utc(now)))
    end)
end)

describe('throttle', function()
    it('permite 1 por intervalo por chave', function()
        local t = throttle.new(5000)
        assert.is_true(t:allow('A', 0))
        assert.is_false(t:allow('A', 4999))
        assert.is_true(t:allow('B', 4999))
        assert.is_true(t:allow('A', 5000))
        assert.is_false(t:allow('A', 9999))
        t:forget('A')
        assert.is_true(t:allow('A', 10000))
    end)
end)

describe('money (centavos -> unidades do Qbox)', function()
    it('converte múltiplos de 100', function()
        assert.are.equal(15, money.cents_to_units(1500))
        assert.are.equal(15, money.cents_to_units(1500.0))
        assert.are.equal(1, money.cents_to_units(100))
        assert.are.equal(1500, money.units_to_cents(15))
    end)

    it('recusa centavos quebrados, zero, negativos e não inteiros', function()
        for _, v in ipairs({ 1550, 99, 1, 0, -100, 15.5, 0 / 0, math.huge, '1500', nil, true }) do
            local units, err = money.cents_to_units(v)
            assert.is_nil(units)
            assert.is_string(err)
        end
    end)
end)

describe('config', function()
    local function loader(values)
        return function(name, default)
            local v = values[name]
            if v == nil then return default end
            return v
        end
    end

    it('usa os padrões do contrato', function()
        local cfg = config.load(loader({}), loader({}))
        assert.are.equal('http://127.0.0.1:4100', cfg.engine_url)
        assert.are.equal(5000, cfg.position_interval_ms)
        assert.are.equal(25, cfg.poll_wait_s)
        assert.are.equal('', cfg.token)
    end)

    it('saneia url e limites', function()
        local cfg = config.load(loader({ lw_engine_url = ' http://10.0.0.2:4100/// ', lw_engine_token = 's3cr3t' }),
            loader({ lw_position_interval_ms = 10, lw_poll_wait_s = 999 }))
        assert.are.equal('http://10.0.0.2:4100', cfg.engine_url)
        assert.are.equal(1000, cfg.position_interval_ms)
        assert.are.equal(55, cfg.poll_wait_s)
        local bad = config.load(loader({ lw_engine_url = 'file:///etc/passwd' }), loader({}))
        assert.are.equal('http://127.0.0.1:4100', bad.engine_url)
    end)

    it('nunca expõe o token no resumo', function()
        local cfg = config.load(loader({ lw_engine_token = 'super-secreto-123' }), loader({}))
        local s = config.describe(cfg)
        assert.is_nil(s:find('super-secreto-123', 1, true))
        assert.truthy(s:find('token=definido', 1, true))
    end)
end)
