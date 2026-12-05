-- Comboio do governador em formação (fase B): carros à frente do líder (modules/physical/formation.lua)
-- e os campos novos do contrato (position/lights no npc.escort_follow; crew/board no npc.materialize).
local Formation = require 'modules.physical.formation'
local Payload = require 'modules.physical.payload'
local PhysConfig = require 'modules.physical.config'

-- líder na origem, rumo ao norte (heading 0 = +y)
local function leader(speed) return { coords = { x = 0.0, y = 0.0, z = 30.0 }, heading = 0.0, speed = speed } end
local DEST = { x = 0.0, y = 1000.0, z = 30.0 }
local function at(y) return { coords = { x = 0.0, y = y, z = 30.0 } } end

describe('Formation.ahead: quem vai na frente do líder', function()
    it('mede o vão ao longo da direção do líder', function()
        assert.are.equal(12.0, Formation.along({ x = 0, y = 0 }, 0.0, { x = 0, y = 12 }))
        assert.are.equal(-5.0, Formation.along({ x = 0, y = 0 }, 0.0, { x = 0, y = -5 }))
        -- heading 90 (oeste): à frente é -x
        assert.is_true(math.abs(Formation.along({ x = 0, y = 0 }, 90.0, { x = -10, y = 0 }) - 10.0) < 1e-9)
    end)

    it('líder andando: vai para o destino dele; atrás do lugar acelera, além do lugar alivia', function()
        local behind = Formation.ahead({ leader = leader(16.0), dest = DEST, me = at(2.0), gap_m = 12.0 })
        local right = Formation.ahead({ leader = leader(16.0), dest = DEST, me = at(12.0), gap_m = 12.0 })
        local beyond = Formation.ahead({ leader = leader(16.0), dest = DEST, me = at(30.0), gap_m = 12.0 })
        assert.are.equal('drive', behind.op)
        assert.are.same({ 0.0, 1000.0 }, { behind.x, behind.y })
        assert.is_true(behind.speed > right.speed)
        assert.is_true(right.speed > beyond.speed)
        assert.are.equal(16.0, right.speed)
        assert.is_true(behind.speed <= Formation.SPEED_MAX and beyond.speed >= Formation.SPEED_MIN)
    end)

    it('nunca deixa o líder passar: líder colado atrás ou à frente dele = velocidade de alcance', function()
        local passed = Formation.ahead({ leader = leader(16.0), dest = DEST, me = at(-40.0), gap_m = 24.0 })
        assert.are.equal('drive', passed.op)
        assert.are.equal(Formation.SPEED_MAX, passed.speed)
    end)

    it('longe demais à frente: para e espera o líder', function()
        local far = Formation.ahead({ leader = leader(16.0), dest = DEST, me = at(12.0 + Formation.WAIT_AHEAD_M + 1), gap_m = 12.0 })
        assert.are.equal('hold', far.op)
    end)

    it('líder parado (embarque): para no lugar dele; ainda atrás do lugar, vai devagar até lá', function()
        assert.are.equal('hold', Formation.ahead({ leader = leader(0.0), dest = DEST, me = at(14.0), gap_m = 12.0 }).op)
        local creep = Formation.ahead({ leader = leader(0.0), dest = DEST, me = at(-20.0), gap_m = 12.0 })
        assert.are.equal('creep', creep.op)
        assert.are.same({ 0.0, 12.0 }, { creep.x, creep.y })
        assert.are.equal(Formation.SPEED_MIN, creep.speed)
    end)

    it('líder chegando ao destino: os da frente não passam do lugar deles', function()
        local near = { x = 0.0, y = 30.0, z = 30.0 }
        assert.are.equal('hold', Formation.ahead({ leader = leader(10.0), dest = near, me = at(12.0), gap_m = 12.0 }).op)
    end)

    it('republica só quando muda: op, velocidade ou destino', function()
        local a = { op = 'drive', speed = 16.0, x = 0, y = 1000 }
        assert.is_true(Formation.changed(nil, a))
        assert.is_false(Formation.changed(a, { op = 'drive', speed = 16.0, x = 0, y = 1005 }))
        assert.is_true(Formation.changed(a, { op = 'drive', speed = 18.0, x = 0, y = 1000 }))
        assert.is_true(Formation.changed(a, { op = 'hold' }))
        assert.is_true(Formation.changed(a, { op = 'drive', speed = 16.0, x = 0, y = 1100 }))
    end)

    it('ordem na rua e bancos dos ocupantes', function()
        assert.are.same({ 'police', 'front', 'official', 'rear' }, Formation.ORDER)
        assert.are.same({ 1, 2 }, Formation.SEATS.suv)
        assert.are.same({ 0 }, Formation.SEATS.official)
    end)
end)

describe('Formation: o líder só parte com a formação montada e alivia para ninguém ficar para trás', function()
    local function mem(o)
        local m = { position = 'behind', gap = 12.0, along = -12.0, dist = 12.0, seated = true }
        for k, v in pairs(o or {}) do m[k] = v end
        return m
    end
    local police = mem({ position = 'ahead', gap = 24.0, along = 24.0, dist = 24.0 })
    local front = mem({ position = 'ahead', gap = 12.0, along = 12.0, dist = 12.0 })
    local rear = mem()

    it('no lugar: à frente entre metade do vão e vão + folga; atrás a até vão + folga; motorista sentado', function()
        assert.is_true(Formation.in_place(police))
        assert.is_true(Formation.in_place(rear))
        assert.is_false(Formation.in_place(mem({ position = 'ahead', gap = 24.0, along = 5.0, dist = 5.0 })))
        assert.is_false(Formation.in_place(mem({ dist = 60.0, along = -60.0 })))
        assert.is_false(Formation.in_place(mem({ seated = false })))
        -- "atrás" que está na frente do líder não está no lugar
        assert.is_false(Formation.in_place(mem({ along = 10.0, dist = 10.0 })))
    end)

    it('partida: espera a formação; com teto curto, sai mesmo assim', function()
        assert.are.equal('go', Formation.depart({ police, front, rear }, 0))
        local lagging = mem({ dist = 90.0, along = -90.0 })
        assert.are.equal('wait', Formation.depart({ police, front, lagging }, 5000))
        assert.are.equal('wait', Formation.depart({ police, mem({ seated = false }) }, Formation.FORM_WAIT_MS - 1))
        assert.are.equal('go', Formation.depart({ police, lagging }, Formation.FORM_WAIT_MS))
        assert.are.equal('go', Formation.depart({}, 0))
    end)

    it('ritmo: todos no lugar = velocidade do estilo; atrasado alivia; muito atrasado quase para', function()
        assert.are.equal(17.0, Formation.leader_speed(17.0, { police, front, rear }))
        local soft = Formation.leader_speed(17.0, { police, mem({ dist = 12.0 + Formation.LAG_SOFT_M + 5, along = -50 }) })
        local hard = Formation.leader_speed(17.0, { police, mem({ dist = 12.0 + Formation.LAG_HARD_M + 5, along = -100 }) })
        assert.is_true(soft < 17.0 and hard < soft)
        assert.is_true(hard >= Formation.SPEED_MIN)
        -- o líder alcançou a viatura (ela ficou lenta na frente): alivia também, sem ultrapassar
        local caught = Formation.leader_speed(17.0, { mem({ position = 'ahead', gap = 24.0, along = -30.0, dist = 30.0 }) })
        assert.is_true(caught < 17.0)
        -- motorista fora do carro (segurança voltando) não pesa no ritmo depois da partida
        assert.are.equal(17.0, Formation.leader_speed(17.0, { mem({ seated = false, dist = 500.0 }) }))
    end)
end)

describe('payload: campos do comboio em formação', function()
    local cfg = PhysConfig.load(function(_, d) return d end, function(_, d) return d end)
    local CID = 'aaaaaaaa-bbbb-4ccc-8ddd-000000000011'
    local LEADER = 'aaaaaaaa-bbbb-4ccc-8ddd-000000000001'
    local G3 = 'aaaaaaaa-bbbb-4ccc-8ddd-000000000013'
    local G4 = 'aaaaaaaa-bbbb-4ccc-8ddd-000000000014'
    local function mat(over)
        local p = { citizen_id = CID, task_id = 't-1', ped_model = 's_m_m_highsec_01', relevant_citizenid = 'ABC123',
            coords = { x = 100.0, y = -200.0, z = 30.0 }, heading = 90.0,
            vehicle = { model = 'baller', plate = 'SEG 0001' } }
        for k, v in pairs(over or {}) do if v == 'NONE' then p[k] = nil else p[k] = v end end
        return p
    end
    local function follow(over)
        local p = { citizen_id = CID, task_id = 't-1', leader_citizen_id = LEADER, follow_citizen_id = LEADER }
        for k, v in pairs(over or {}) do if v == 'NONE' then p[k] = nil else p[k] = v end end
        return p
    end

    it('crew: ocupantes sentados nos bancos 0 a 2, sem repetir banco nem pessoa', function()
        local p = assert(Payload.materialize(mat({ crew = {
            { citizen_id = G3, ped_model = 's_m_m_highsec_01', seat = 0 },
            { citizen_id = G4, ped_model = 's_m_m_highsec_01', seat = 1 },
        } }), cfg))
        assert.are.same({ 0, 1 }, { p.crew[1].seat, p.crew[2].seat })
        assert.are.equal('invalid_crew', select(2, Payload.materialize(mat({ crew = {
            { citizen_id = G3, ped_model = 's_m_m_highsec_01', seat = 0 },
            { citizen_id = G4, ped_model = 's_m_m_highsec_01', seat = 0 },
        } }), cfg)))
        assert.are.equal('invalid_crew', select(2, Payload.materialize(mat({ crew = {
            { citizen_id = CID, ped_model = 's_m_m_highsec_01', seat = 0 },
        } }), cfg)))
        assert.are.equal('invalid_crew', select(2, Payload.materialize(mat({ crew = {
            { citizen_id = G3, ped_model = 's_m_m_highsec_01', seat = -1 },
        } }), cfg)))
        assert.are.equal('model_not_allowed', select(2, Payload.materialize(mat({ crew = {
            { citizen_id = G3, ped_model = 'u_m_y_zombie_01', seat = 0 },
        } }), cfg)))
        -- sem carro não há onde sentar
        assert.are.equal('invalid_crew', select(2, Payload.materialize(mat({ vehicle = 'NONE', crew = {
            { citizen_id = G3, ped_model = 's_m_m_highsec_01', seat = 0 },
        } }), cfg)))
    end)

    it('board: o segurança nasce no banco do passageiro do carro de outro NPC, sem carro próprio', function()
        local p = assert(Payload.materialize(mat({ vehicle = 'NONE', board_citizen_id = LEADER, board_seat = 0 }), cfg))
        assert.are.same({ LEADER, 0 }, { p.board_citizen_id, p.board_seat })
        assert.are.equal('invalid_board', select(2, Payload.materialize(mat({ board_citizen_id = LEADER, board_seat = 0 }), cfg)))
        assert.are.equal('invalid_board', select(2, Payload.materialize(mat({ vehicle = 'NONE', board_citizen_id = LEADER, board_seat = 3 }), cfg)))
        assert.are.equal('invalid_board', select(2, Payload.materialize(mat({ vehicle = 'NONE', board_seat = 0 }), cfg)))
        assert.are.equal('invalid_board', select(2, Payload.materialize(mat({ vehicle = 'NONE', board_citizen_id = CID, board_seat = 0 }), cfg)))
    end)

    it('escort_follow: position ahead só seguindo o líder; lights booleano', function()
        local p = assert(Payload.escort_follow(follow({ position = 'ahead', lights = true, distance_m = 24 })))
        assert.are.same({ 'ahead', true, 24.0 }, { p.position, p.lights, p.distance_m })
        local d = assert(Payload.escort_follow(follow()))
        assert.are.same({ 'behind', false }, { d.position, d.lights })
        assert.are.equal('invalid_position', select(2, Payload.escort_follow(follow({ position = 'left' }))))
        assert.are.equal('invalid_position', select(2, Payload.escort_follow(follow({ position = 'ahead', follow_citizen_id = G3 }))))
        assert.are.equal('invalid_lights', select(2, Payload.escort_follow(follow({ lights = 'yes' }))))
    end)
end)
