local SpawnPick = require 'modules.physical.spawnpick'
local Health = require 'modules.physical.health'
local Style = require 'modules.physical.style'
local Payload = require 'modules.physical.payload'
local PhysConfig = require 'modules.physical.config'
local Registry = require 'modules.physical.registry'
local geo = require 'modules.physical.geo'

local function mem_store()
    local data = {}
    return {
        data = data,
        get = function(k) return data[k] end,
        set = function(k, v) data[k] = v end,
    }
end

describe('spawnpick (ponto escondido)', function()
    local player = { x = 0.0, y = 0.0, z = 30.0 }
    local anchor = { x = 0.0, y = 250.0, z = 30.0 }
    local function cand(over)
        local c = { x = 0.0, y = 200.0, z = 30.0, heading = 180.0, cam_angle_deg = 150.0, fov_deg = 50.0,
            los_blocked = false, sphere_visible = true, occupied = false }
        for k, v in pairs(over or {}) do c[k] = v end
        return c
    end
    local ctx = { player = player, anchor = anchor }

    it('aceita ponto fora do cone da câmera, entre 120 e 350 m, perto da âncora', function()
        local picks = SpawnPick.pick({ cand() }, ctx)
        assert.are.equal(1, #picks)
        assert.are.equal(50.0, picks[1].snapped_m)
        assert.are.equal(200.0, picks[1].dist_player_m)
    end)

    it('recusa ponto visível (no cone, sem bloqueio) — nunca relaxa a regra', function()
        local picks, why = SpawnPick.pick({ cand({ cam_angle_deg = 10.0 }) }, ctx)
        assert.are.equal(0, #picks)
        assert.are.equal(1, why.visivel)
    end)

    it('no cone mas atrás de obstáculo e esfera invisível -> escondido', function()
        local picks = SpawnPick.pick({ cand({ cam_angle_deg = 5.0, los_blocked = true, sphere_visible = false }) }, ctx)
        assert.are.equal(1, #picks)
        -- LOS bloqueada mas esfera visível: não serve
        local none = SpawnPick.pick({ cand({ cam_angle_deg = 5.0, los_blocked = true, sphere_visible = true }) }, ctx)
        assert.are.equal(0, #none)
    end)

    it('distâncias: perto/longe do jogador, longe da âncora, perto de outro jogador, ocupado', function()
        local _, why = SpawnPick.pick({
            cand({ y = 50.0 }),                    -- 50 m do jogador
            cand({ y = 400.0 }),                   -- 400 m do jogador
            cand({ x = 300.0, y = 0.0 }),          -- longe da âncora (> 250 m)
            cand({ occupied = true }),
        }, ctx)
        assert.are.same({ perto_do_jogador = 1, longe_do_jogador = 1, longe_da_ancora = 1, ocupado = 1 }, why)
        local _, why2 = SpawnPick.pick({ cand() }, { player = player, anchor = anchor, others = { { x = 0, y = 190, z = 30 } } })
        assert.are.equal(1, why2.perto_de_outro_jogador)
    end)

    it('coordenadas do cliente fora do mapa ou lixo são descartadas', function()
        local _, why = SpawnPick.pick({ cand({ x = 99999 }), cand({ y = 0 / 0 }), 'lixo' }, ctx)
        assert.are.equal(3, why.coords)
    end)

    it('ordena por desvio da âncora, preferindo quem anda em direção ao jogador', function()
        local picks = SpawnPick.pick({
            cand({ y = 300.0, heading = 0.0 }),   -- 50 m da âncora, mas indo para longe (norte)
            cand({ y = 200.0, heading = 180.0 }), -- 50 m da âncora, indo para o jogador (sul)
            cand({ y = 240.0, heading = 180.0 }), -- 10 m da âncora
        }, ctx)
        assert.are.equal(240.0, picks[1].coords.y)
        assert.are.equal(200.0, picks[2].coords.y)
        assert.are.equal(300.0, picks[3].coords.y)
    end)

    it('limita a quantidade de candidatos aceitos do cliente', function()
        local many = {}
        for i = 1, 40 do many[i] = cand() end
        local picks, why = SpawnPick.pick(many, ctx)
        assert.are.equal(30, #picks)
        assert.are.equal(1, why.excesso)
    end)

    it('revalidação final contra todos os jogadores do bucket', function()
        assert.is_true((SpawnPick.still_hidden({ x = 0, y = 200, z = 30 }, { player }, 120)))
        assert.is_false((SpawnPick.still_hidden({ x = 0, y = 100, z = 30 }, { player }, 120)))
    end)
end)

describe('health (veredito por amostras)', function()
    local function sample(over)
        local s = { now_ms = 0, ped_exists = true, has_vehicle = true, veh_exists = true, ped_health = 200,
            engine_health = 1000, ped_in_driver = true, owner = 1, active = true }
        for k, v in pairs(over or {}) do s[k] = v end
        return s
    end

    it('saudável: nada', function()
        assert.are.same({}, Health.new(nil, 0):observe(sample()))
    end)

    it('ped morto e carro destruído, uma vez só', function()
        local h = Health.new(nil, 0)
        local v = h:observe(sample({ ped_health = 0, engine_health = -4000 }))
        assert.are.same({ { state = 'ped_dead' }, { state = 'vehicle_destroyed' } }, v)
        assert.are.same({}, h:observe(sample({ now_ms = 1000, ped_health = 0, engine_health = -4000 })))
    end)

    it('entidade sumida sem a ponte apagar -> entity_lost', function()
        local v = Health.new(nil, 0):observe(sample({ veh_exists = false }))
        assert.are.same({ { state = 'vehicle_destroyed', detail = 'entity_lost' } }, v)
    end)

    it('ped fora do banco do motorista por mais de 10 s -> ped_left_vehicle', function()
        local h = Health.new(nil, 0)
        assert.are.same({}, h:observe(sample({ ped_in_driver = false, now_ms = 0 })))
        assert.are.same({}, h:observe(sample({ ped_in_driver = false, now_ms = 9999 })))
        assert.are.same({ { state = 'ped_dead', detail = 'ped_left_vehicle' } },
            h:observe(sample({ ped_in_driver = false, now_ms = 10000 })))
    end)

    it('sem dono por mais que a carência -> left_relevance; rearma quando volta', function()
        local h = Health.new({ orphan_grace_ms = 5000 }, 0)
        assert.are.same({}, h:observe(sample({ owner = -1, now_ms = 0 })))
        assert.are.same({ { state = 'left_relevance' } }, h:observe(sample({ owner = -1, now_ms = 5000 })))
        assert.are.same({}, h:observe(sample({ owner = -1, now_ms = 6000 })))
        h:observe(sample({ owner = 2, now_ms = 7000 }))
        h:observe(sample({ owner = -1, now_ms = 8000 }))
        assert.are.same({ { state = 'left_relevance' } }, h:observe(sample({ owner = -1, now_ms = 13000 })))
    end)

    it('TTL de segurança só sem comando ativo', function()
        local h = Health.new({ idle_ttl_ms = 1000 }, 0)
        assert.are.same({}, h:observe(sample({ active = true, now_ms = 5000 })))
        assert.are.same({}, h:observe(sample({ active = false, now_ms = 5500 })))
        assert.are.same({ { state = 'safety_ttl' } }, h:observe(sample({ active = false, now_ms = 6000 })))
    end)

    it('stuck: sem progresso de 5 m em 20 s e parado', function()
        local h = Health.new(nil, 0)
        h:start_drive(0)
        assert.are.same({}, h:observe(sample({ now_ms = 0, dist_to_dest = 500, speed = 0 })))
        assert.are.same({}, h:observe(sample({ now_ms = 10000, dist_to_dest = 490, speed = 0 }))) -- progrediu
        assert.are.same({}, h:observe(sample({ now_ms = 29000, dist_to_dest = 488, speed = 0 })))
        assert.are.same({ { state = 'stuck' } }, h:observe(sample({ now_ms = 30000, dist_to_dest = 488, speed = 0.2 })))
        -- andando (velocidade alta) não é stuck
        local h2 = Health.new(nil, 0)
        h2:start_drive(0, 45000)
        h2:observe(sample({ now_ms = 0, dist_to_dest = 100, speed = 0 }))
        assert.are.same({}, h2:observe(sample({ now_ms = 30000, dist_to_dest = 99, speed = 0 })))
    end)
end)

describe('style', function()
    it('normal e careful usam o preset 786603 (já contém 524288 e 128) e diferem por velocidade', function()
        local n, c = Style.resolve('normal'), Style.resolve('careful')
        assert.are.equal(786603, n.flags)
        assert.are.equal(786603, c.flags)
        assert.are.equal(524288, 786603 & 524288)
        assert.are.equal(128, 786603 & 128)
        assert.is_true(n.speed > c.speed)
        assert.is_true(n.aggressiveness > c.aggressiveness)
        assert.is_true(Style.stop_range(10, 'careful') > Style.stop_range(10, 'normal'))
    end)

    it('nome desconhecido cai em normal; stop_range limitado', function()
        assert.are.equal('normal', Style.resolve('rally').name)
        assert.is_false(Style.is_valid('rally'))
        assert.are.equal(3.0, Style.stop_range(0))
        assert.are.equal(18.0, Style.stop_range(500))
    end)
end)

describe('payload npc.* (dados do motor não confiáveis)', function()
    local cfg = PhysConfig.load(function(_, d) return d end, function(_, d) return d end)
    local CID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
    local function mat(over)
        local p = { citizen_id = CID, task_id = 't-1', ped_model = 'a_m_m_business_01', relevant_citizenid = 'ABC123',
            coords = { x = 100.0, y = -200.0, z = 30.0 }, heading = 90.0,
            vehicle = { model = 'asea', plate = 'lw 001', color = { primary = 0, secondary = 1 } } }
        for k, v in pairs(over or {}) do p[k] = v end
        return p
    end

    it('materialize válido é normalizado', function()
        local p = assert(Payload.materialize(mat(), cfg))
        assert.are.equal('LW 001', p.vehicle.plate)
        assert.are.equal(250.0, p.max_snap_m)
        assert.are.same({ x = 100.0, y = -200.0, z = 30.0 }, p.anchor)
    end)

    it('modelo fora da lista permitida é recusado', function()
        assert.is_nil((Payload.materialize(mat({ ped_model = 'u_m_y_zombie_01' }), cfg)))
        assert.is_nil((Payload.materialize(mat({ vehicle = { model = 'rhino', plate = 'X' } }), cfg)))
        assert.is_nil((Payload.materialize(mat({ ped_model = 'a_m_m_business_01; os.exit()' }), cfg)))
    end)

    it('coordenadas fora do mapa / não numéricas são recusadas', function()
        local _, err = Payload.materialize(mat({ coords = { x = 1e9, y = 0, z = 0 } }), cfg)
        assert.are.equal('coords fora do mapa', err)
        assert.is_nil((Payload.materialize(mat({ coords = { x = '1', y = 0, z = 0 } }), cfg)))
        assert.is_nil((Payload.materialize(mat({ coords = { x = 0 / 0, y = 0, z = 0 } }), cfg)))
    end)

    it('placa, ids e snap inválidos', function()
        assert.is_nil((Payload.materialize(mat({ vehicle = { model = 'asea', plate = 'ABCDEFGHI' } }), cfg)))
        assert.is_nil((Payload.materialize(mat({ vehicle = { model = 'asea', plate = '<b>' } }), cfg)))
        assert.is_nil((Payload.materialize(mat({ citizen_id = 'x' }), cfg)))
        assert.is_nil((Payload.materialize(mat({ relevant_citizenid = 'a b' }), cfg)))
        assert.is_nil((Payload.materialize(mat({ max_snap_m = 5000 }), cfg)))
    end)

    it('drive_to e dematerialize', function()
        local d = assert(Payload.drive_to({ citizen_id = CID, task_id = 't', destination = { x = 1, y = 2, z = 3 } }))
        assert.are.equal(25.0, d.arrive_radius_m)
        assert.are.equal('normal', d.driving_style)
        assert.is_nil((Payload.drive_to({ citizen_id = CID, task_id = 't', destination = { x = 1, y = 2, z = 3 }, driving_style = 'insano' })))
        local m = assert(Payload.dematerialize({ citizen_id = CID, task_id = 't' }, cfg))
        assert.are.same({ 'when_hidden', 120 }, { m.mode, m.timeout_s })
        assert.is_nil((Payload.dematerialize({ citizen_id = CID, task_id = 't', mode = 'explode' }, cfg)))
    end)
end)

describe('config física', function()
    it('lista de modelos via convar, saneada', function()
        local set, n = PhysConfig.parse_models('Asea, premier,,bad-name, ../x ,asea')
        assert.are.same({ asea = true, premier = true }, set)
        assert.are.equal(2, n)
    end)

    it('max_spawn fica abaixo do escopo OneSync (424)', function()
        local c = PhysConfig.load(function(_, d) return d end, function(name, d)
            if name == 'lw_npc_max_spawn_m' then return 9999 end
            return d
        end)
        assert.is_true(c.max_spawn_m < 424)
    end)
end)

describe('registry persistido + state_seq', function()
    it('sobrevive a "reinício" (nova instância com o mesmo store) e drena', function()
        local store = mem_store()
        local r = Registry.new({ store = store })
        r:put('c1', { task_id = 't1', command_id = 'k1' })
        r:update('c1', { coords = { x = 1, y = 2, z = 3 } })
        local r2 = Registry.new({ store = store })
        assert.are.equal('t1', r2:get('c1').task_id)
        local all = r2:drain()
        assert.are.equal(3, all.c1.coords.z)
        assert.is_nil(Registry.new({ store = store }):get('c1'))
    end)

    it('state_seq cresce por cidadão e continua acima do anterior após reinício', function()
        local r = Registry.new({ store = mem_store() })
        local a = r:next_state_seq('c1', 1000)
        local b = r:next_state_seq('c1', 1000)
        assert.is_true(b > a)
        local r2 = Registry.new({ store = mem_store() }) -- reinício: sem memória, relógio andou
        assert.is_true(r2:next_state_seq('c1', 1001) > b)
    end)
end)

describe('geo', function()
    it('heading do GTA: 0 = norte, 90 = oeste', function()
        local n = geo.heading_vector(0)
        local w = geo.heading_vector(90)
        assert.is_true(math.abs(n.y - 1) < 1e-9)
        assert.is_true(math.abs(w.x + 1) < 1e-9)
        assert.is_true(math.abs(geo.heading_to({ x = 0, y = 0 }, { x = -10, y = 0 }) - 90) < 1e-9)
    end)
end)

describe('correções da revisão do PR #11 (lógica pura)', function()
    local CID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
    local CMD = '11111111-1111-4111-8111-111111111111'

    it('B2: bridge_restart só para cidadãos do registro do servidor, com ids do registro', function()
        local events, invalid = Registry.restart_events({
            [CID] = { task_id = 't-1', command_id = CMD, coords = { x = 1, y = 2, z = 3 }, heading = 90 },
            ['nao-uuid'] = { task_id = 't' },                       -- cid inválido
            ['bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'] = { },          -- sem task_id
            ['cccccccc-cccc-4ccc-8ccc-cccccccccccc'] = { task_id = 't', command_id = 'lixo',
                coords = { x = 1e9, y = 0, z = 0 }, heading = 0 / 0 },
        })
        assert.are.equal(2, invalid)
        assert.are.equal(2, #events)
        assert.are.same({ citizen_id = CID, task_id = 't-1', command_id = CMD,
            coords = { x = 1.0, y = 2.0, z = 3.0 }, heading = 90 }, events[1])
        assert.is_nil(events[2].command_id)  -- command_id que não é UUID é descartado
        assert.is_nil(events[2].coords)      -- coords fora do mapa descartadas
        assert.are.equal(0.0, events[2].heading)
    end)

    it('safety TTL rearma depois de uma desmaterialização que desistiu', function()
        local h = Health.new({ idle_ttl_ms = 1000 }, 0)
        local s = { ped_exists = true, has_vehicle = false, veh_exists = false, owner = 1, active = false }
        s.now_ms = 1000
        assert.are.same({ { state = 'safety_ttl' } }, h:observe(s))
        h:rearm_ttl(5000)
        s.now_ms = 5500
        assert.are.same({}, h:observe(s))
        s.now_ms = 6000
        assert.are.same({ { state = 'safety_ttl' } }, h:observe(s))
    end)
end)

describe('spawn: placa e combustível (funções sem natives)', function()
    local Spawn = require 'server.physical.spawn'

    it('placa confere ignorando o preenchimento com espaços do jogo', function()
        assert.is_true(Spawn.plate_matches(' LW 001 ', 'LW 001'))
        assert.is_true(Spawn.plate_matches('lw001   ', 'LW001'))
        assert.is_false(Spawn.plate_matches('LW 002', 'LW 001'))
        assert.is_false(Spawn.plate_matches(nil, 'LW 001'))
    end)

    it('fuel limitado a 0..100 e sem NaN/inf (state bag pode vir do cliente)', function()
        assert.are.equal(100.0, Spawn.clamp_fuel(9999))
        assert.are.equal(0.0, Spawn.clamp_fuel(-5))
        assert.are.equal(42.5, Spawn.clamp_fuel('42.5'))
        assert.is_nil(Spawn.clamp_fuel(0 / 0))
        assert.is_nil(Spawn.clamp_fuel(math.huge))
        assert.is_nil(Spawn.clamp_fuel('x'))
    end)
end)
