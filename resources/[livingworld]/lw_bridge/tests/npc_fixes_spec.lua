-- Correções do teste ao vivo do motorista (bugs 1, 10, 16, 17, 18 e "apressar").
local SpawnPick = require 'modules.physical.spawnpick'
local Style = require 'modules.physical.style'
local Payload = require 'modules.physical.payload'
local PhysConfig = require 'modules.physical.config'
local Arrival = require 'modules.physical.arrival'
local ClockSync = require 'modules.clock_sync'

local function dist2d(a, b) return math.sqrt((a.x - b.x) ^ 2 + (a.y - b.y) ^ 2) end

describe('spawnpick: âncora fora da faixa (bug 16)', function()
    local player = { x = 100.0, y = 100.0, z = 30.0 }

    it('empurra âncora colada no jogador para min_m ao longo da reta', function()
        local a = SpawnPick.push_anchor({ x = 100.0, y = 160.0, z = 30.0 }, player, 150.0, 300.0)
        assert.is_true(math.abs(dist2d(a, player) - 150.0) < 0.01)
        assert.is_true(math.abs(a.x - 100.0) < 0.01) -- mesma direção (sul->norte)
        assert.is_true(a.y > 100.0)
    end)

    it('âncora em cima do jogador usa o eixo x', function()
        local a = SpawnPick.push_anchor({ x = 100.0, y = 100.0, z = 30.0 }, player, 150.0, 300.0)
        assert.is_true(math.abs(dist2d(a, player) - 150.0) < 0.01)
    end)

    it('traz de volta uma âncora longe demais', function()
        local a = SpawnPick.push_anchor({ x = 1100.0, y = 100.0, z = 30.0 }, player, 150.0, 300.0)
        assert.is_true(math.abs(dist2d(a, player) - 300.0) < 0.01)
    end)

    it('âncora dentro da faixa não muda', function()
        local a = SpawnPick.push_anchor({ x = 300.0, y = 100.0, z = 30.0 }, player, 150.0, 300.0)
        assert.are.equal(300.0, a.x)
        assert.are.equal(100.0, a.y)
    end)

    it('amplia o raio antes de desistir, sem passar do escopo (424 m) e sem pedir mais que 60 nós', function()
        local att = SpawnPick.attempts({ min_spawn_m = 120.0, max_spawn_m = 350.0, max_snap_m = 250.0 })
        assert.are.equal(3, #att)
        assert.is_nil(att[1].relaxed)
        assert.is_nil(att[2].relaxed)
        assert.is_true(att[3].relaxed) -- só a última relaxa rodovia/desnível/rota (nunca a invisibilidade)
        assert.are.equal(350.0, att[1].max_spawn_m)
        assert.is_true(att[2].max_spawn_m > att[1].max_spawn_m)
        assert.is_true(att[2].max_spawn_m < 424.0)
        assert.is_true(att[2].max_snap_m > att[1].max_snap_m)
        assert.are.equal(60, att[2].nodes)
    end)

    it('a segunda tentativa aceita um ponto que a primeira recusou (longe da âncora)', function()
        local ctxp = { x = 0.0, y = 0.0, z = 30.0 }
        local c = { x = 0.0, y = 200.0, z = 30.0, heading = 180.0, cam_angle_deg = 150.0, fov_deg = 50.0,
            los_blocked = false, sphere_visible = true, occupied = false }
        local att = SpawnPick.attempts({ min_spawn_m = 120.0, max_spawn_m = 350.0, max_snap_m = 100.0 })
        local anchor = { x = 0.0, y = 330.0, z = 30.0 }
        local p1 = SpawnPick.pick({ c }, { player = ctxp, anchor = anchor, min_spawn_m = 120.0,
            max_spawn_m = att[1].max_spawn_m, max_snap_m = att[1].max_snap_m })
        local p2 = SpawnPick.pick({ c }, { player = ctxp, anchor = anchor, min_spawn_m = 120.0,
            max_spawn_m = att[2].max_spawn_m, max_snap_m = att[2].max_snap_m })
        assert.are.equal(0, #p1)
        assert.are.equal(1, #p2)
    end)
end)

describe('style rush (apressar)', function()
    it('é válido, mais rápido e mais agressivo que o normal, com o preset sem margem', function()
        assert.is_true(Style.is_valid('rush'))
        local n, r = Style.resolve('normal'), Style.resolve('rush')
        assert.are.equal('rush', r.name)
        assert.is_true(r.speed > n.speed)
        assert.is_true(r.aggressiveness > n.aggressiveness)
        assert.are.equal(Style.PRESET_RUSH, r.flags)
        assert.are.equal(Style.PRESET, n.flags)
    end)

    it('o payload do drive_to aceita driving_style rush', function()
        local cfg = PhysConfig.load(function(_, d) return d end, function(_, d) return d end)
        local p = Payload.drive_to({ citizen_id = '11111111-1111-4111-8111-111111111111', task_id = '22222222-2222-4222-8222-222222222222',
            destination = { x = 1, y = 2, z = 3 }, driving_style = 'rush' }, cfg)
        assert.are.equal('rush', p and p.driving_style)
    end)
end)

describe('arrival (chegada forçada, bug 17)', function()
    it('não dispara longe do destino', function()
        local a = Arrival.new()
        for t = 0, 120000, 1000 do assert.is_nil(a:observe(t, 400.0, 1000.0)) end
    end)

    it('dispara por tempo perto do destino sem chegar', function()
        local a = Arrival.new({ near_m = 60.0, near_timeout_ms = 25000 })
        assert.is_nil(a:observe(0, 50.0, 1000.0))
        assert.is_nil(a:observe(24000, 45.0, 1000.0))
        assert.are.equal('near_timeout', a:observe(25000, 45.0, 1000.0))
    end)

    it('dispara depois de voltas ao redor do destino', function()
        local a = Arrival.new({ near_m = 60.0, near_timeout_ms = 999999, max_passes = 3 })
        assert.is_nil(a:observe(0, 50.0))
        assert.is_nil(a:observe(1000, 200.0))
        assert.is_nil(a:observe(2000, 50.0))
        assert.is_nil(a:observe(3000, 200.0))
        assert.are.equal('laps', a:observe(4000, 50.0))
    end)

    it('dispara depois de batidas repetidas dentro da zona de chegada', function()
        local a = Arrival.new({ near_m = 60.0, near_timeout_ms = 999999, hit_drop = 25.0, max_hits = 3 })
        assert.is_nil(a:observe(0, 80.0, 1000.0))
        assert.is_nil(a:observe(1000, 80.0, 950.0))
        assert.is_nil(a:observe(2000, 80.0, 900.0))
        assert.are.equal('collisions', a:observe(3000, 80.0, 850.0))
    end)

    it('três batidas a 150 m (fora da zona, ex.: estilo rush) não declaram chegada', function()
        local a = Arrival.new({ near_m = 60.0, near_timeout_ms = 999999, hit_drop = 25.0, max_hits = 3 })
        assert.is_nil(a:observe(0, 150.0, 1000.0))
        assert.is_nil(a:observe(1000, 150.0, 950.0))
        assert.is_nil(a:observe(2000, 150.0, 900.0))
        assert.is_nil(a:observe(3000, 150.0, 850.0))
    end)

    it('batida longe do destino não conta', function()
        local a = Arrival.new({ near_m = 60.0, hit_drop = 25.0, max_hits = 1 })
        assert.is_nil(a:observe(0, 900.0, 1000.0))
        assert.is_nil(a:observe(1000, 900.0, 800.0))
    end)

    it('só dispara uma vez', function()
        local a = Arrival.new({ near_timeout_ms = 1000 })
        a:observe(0, 10.0)
        assert.are.equal('near_timeout', a:observe(1000, 10.0))
        assert.is_nil(a:observe(2000, 10.0))
    end)
end)

describe('clock_sync (bug 1)', function()
    it('extrai a hora do dia UTC da hora virtual', function()
        local t = ClockSync.time_of_day('2026-12-03T06:18:45.250Z')
        assert.are.same({ h = 6, m = 18, s = 45 }, t)
    end)

    it('hora inválida ou sem fuso é recusada', function()
        assert.is_nil(ClockSync.time_of_day('2026-12-03 06:18:45'))
        assert.is_nil(ClockSync.time_of_day(42))
    end)

    it('minuto do jogo segue a escala do motor, com limites', function()
        assert.are.equal(60000, ClockSync.ms_per_game_minute(1))
        assert.are.equal(1000, ClockSync.ms_per_game_minute(60))
        assert.are.equal(60000, ClockSync.ms_per_game_minute('lixo'))
        assert.are.equal(100, ClockSync.ms_per_game_minute(1e9))
    end)

    it('payload exige ok=true e hora válida', function()
        local p = ClockSync.payload({ ok = true, virtual_time = '2026-12-03T00:05:00Z', time_scale = 1 })
        assert.are.same({ h = 0, m = 5, s = 0, ms_per_min = 60000 }, p)
        assert.is_nil(ClockSync.payload({ ok = false, virtual_time = '2026-12-03T00:05:00Z' }))
        assert.is_nil(ClockSync.payload(nil))
    end)
end)
