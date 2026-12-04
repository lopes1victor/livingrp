-- F5-18 etapa 2 (CONTRACT.md, extensão escort): npc.escort_follow — FSM, payload, comboio e o laço da escolta.
local Fsm = require 'modules.physical.fsm'
local Payload = require 'modules.physical.payload'
local Convoy = require 'modules.physical.convoy'
local PhysConfig = require 'modules.physical.config'
local validate = require 'modules.validate'
local S = Fsm.S

local ME = 'aaaaaaaa-bbbb-4ccc-8ddd-000000000011'
local LEADER = 'aaaaaaaa-bbbb-4ccc-8ddd-000000000001'
local FRONT = 'aaaaaaaa-bbbb-4ccc-8ddd-000000000012'
local TASK = 'cccccccc-bbbb-4ccc-8ddd-eeeeeeeeeeee'

local function payload(over)
    local p = { citizen_id = ME, task_id = TASK, leader_citizen_id = LEADER, follow_citizen_id = LEADER }
    for k, v in pairs(over or {}) do p[k] = v end
    return p
end

describe('npc.escort_follow: contrato', function()
    it('é um tipo de comando conhecido (extensão escort)', function()
        assert.is_true(validate.COMMAND_TYPES['npc.escort_follow'])
    end)

    it('modelos da escolta estão na lista padrão da ponte', function()
        local cfg = PhysConfig.load(function(_, d) return d end, function(_, d) return d end)
        assert.is_true(cfg.ped_models['s_m_m_highsec_01'])
        assert.is_true(cfg.vehicle_models['baller'])
    end)
end)

describe('npc.escort_follow: fsm', function()
    it('aceito em estados utilizáveis -> ESCORTING (substitui o comando anterior)', function()
        for _, st in ipairs({ S.STOPPED, S.DRIVING, S.PARKING, S.WAITING, S.CARRYING, S.ESCORTING }) do
            local d = Fsm.on_command(st, 'npc.escort_follow')
            assert.is_true(d.accept, st)
            assert.is_true(d.supersede, st)
            assert.are.equal(S.ESCORTING, d.next_state, st)
        end
    end)

    it('sem entidade -> not_materialized; FAILED/SPAWNING/DESPAWNING -> invalid_state', function()
        assert.are.equal('not_materialized', Fsm.on_command(S.IDLE, 'npc.escort_follow').detail)
        for _, st in ipairs({ S.FAILED, S.SPAWNING, S.DESPAWNING }) do
            local d = Fsm.on_command(st, 'npc.escort_follow')
            assert.are.same({ false, 'rejected', 'invalid_state' }, { d.accept, d.status, d.detail }, st)
        end
    end)

    it('ESCORTING tem entidade, é utilizável e conta como direção ativa', function()
        assert.is_true(Fsm.has_entity(S.ESCORTING))
        assert.is_true(Fsm.is_moving(S.ESCORTING))
        -- dá para mandar dirigir, esperar ou apagar no meio da escolta
        assert.are.equal(S.DRIVING, Fsm.on_command(S.ESCORTING, 'npc.drive_to').next_state)
        assert.are.equal(S.WAITING, Fsm.on_command(S.ESCORTING, 'npc.wait_for_player').next_state)
        assert.are.equal(S.DESPAWNING, Fsm.on_command(S.ESCORTING, 'npc.dematerialize').next_state)
        assert.are.equal('invalid_state', Fsm.on_command(S.ESCORTING, 'npc.materialize').detail)
    end)

    it('escort_ended: ESCORTING -> STOPPED parando o carro, sem emitir; fora dele não muda nada', function()
        local r = Fsm.on_event(S.ESCORTING, 'escort_ended')
        assert.are.same({ S.STOPPED, true }, { r.next, r.stop })
        assert.is_nil(r.emit)
        assert.is_nil(r.fail)
        assert.are.equal(S.DRIVING, Fsm.on_event(S.DRIVING, 'escort_ended').next)
    end)

    it('prazo, morte e jogador caído na escolta: como nos outros comandos de direção', function()
        local d = Fsm.on_event(S.ESCORTING, 'deadline')
        assert.are.same({ S.STOPPED, 'deadline', true }, { d.next, d.fail, d.stop })
        local k = Fsm.on_event(S.ESCORTING, 'vehicle_destroyed')
        assert.are.same({ S.FAILED, 'vehicle_destroyed', true, true }, { k.next, k.emit, k.terminal, k.stop })
        local pd = Fsm.on_event(S.ESCORTING, 'player_dropped')
        assert.are.same({ S.STOPPED, 'player_unreachable', 'player_dropped', true }, { pd.next, pd.emit, pd.fail, pd.stop })
    end)
end)

describe('npc.escort_follow: payload', function()
    it('normaliza e aplica os padrões (12 m, 3600 s)', function()
        local p = assert(Payload.escort_follow(payload({ leader_citizen_id = LEADER:upper() })))
        assert.are.same({ ME, TASK, LEADER, LEADER, 12.0, 3600 },
            { p.citizen_id, p.task_id, p.leader_citizen_id, p.follow_citizen_id, p.distance_m, p.timeout_s })
        local q = assert(Payload.escort_follow(payload({ follow_citizen_id = FRONT, distance_m = 20, timeout_s = 30 })))
        assert.are.same({ FRONT, 20.0, 30 }, { q.follow_citizen_id, q.distance_m, q.timeout_s })
    end)

    it('recusa ids inválidos e seguir a si mesmo', function()
        local cases = {
            { { leader_citizen_id = 'x' }, 'invalid_leader_citizen_id' },
            { { leader_citizen_id = ME }, 'invalid_leader_citizen_id' },
            { { follow_citizen_id = nil }, 'invalid_follow_citizen_id' },
            { { follow_citizen_id = ME }, 'invalid_follow_citizen_id' },
            { { citizen_id = 'nope' }, 'invalid_citizen_id' },
            { { task_id = 'bad id!' }, 'invalid_task_id' },
        }
        for _, c in ipairs(cases) do
            local p = payload(c[1])
            if c[2] == 'invalid_follow_citizen_id' and c[1].follow_citizen_id == nil then p.follow_citizen_id = nil end
            local out, err = Payload.escort_follow(p)
            assert.is_nil(out)
            assert.are.equal(c[2], err)
        end
    end)

    it('distance_m 5..40 e timeout_s 30..7200', function()
        for _, d in ipairs({ 4, 41, 0 / 0, 'x' }) do
            assert.are.equal('invalid_distance_m', select(2, Payload.escort_follow(payload({ distance_m = d }))))
        end
        for _, t in ipairs({ 29, 7201 }) do
            assert.are.equal('invalid_timeout_s', select(2, Payload.escort_follow(payload({ timeout_s = t }))))
        end
        assert.is_not_nil(Payload.escort_follow(payload({ distance_m = 5, timeout_s = 7200 })))
        assert.is_not_nil(Payload.escort_follow(payload({ distance_m = 40 })))
    end)
end)

describe('comboio (reagrupar / perdido)', function()
    it('longe: reagrupa na hora, repete no máximo a cada 5 s e volta ao normal quando encosta', function()
        local c = Convoy.new(nil, 0)
        assert.are.equal(Convoy.SPEED.normal, c:speed())
        assert.are.equal('regroup', c:observe(1000, 200))
        assert.are.equal(Convoy.SPEED.catch_up, c:speed())
        assert.is_nil(c:observe(2000, 150))
        assert.are.equal('regroup', c:observe(6000, 90))
        assert.is_nil(c:observe(7000, 45)) -- entre close_m e regroup_m: segue alcançando
        assert.are.equal('regrouped', c:observe(8000, 20))
        assert.are.equal(Convoy.SPEED.normal, c:speed())
        assert.is_nil(c:observe(9000, 15))
    end)

    it('perto o tempo todo: nada a fazer', function()
        local c = Convoy.new(nil, 0)
        for t = 1, 30 do assert.is_nil(c:observe(t * 1000, 14)) end
    end)

    it('perdido só depois de 90 s seguidos acima de 300 m (aproximar zera a conta)', function()
        local c = Convoy.new(nil, 0)
        c:observe(0, 400)
        assert.are_not.equal('lost', c:observe(80000, 400))
        c:observe(81000, 250) -- voltou para menos de 300 m
        assert.are_not.equal('lost', c:observe(100000, 400))
        assert.are_not.equal('lost', c:observe(189000, 400))
        assert.are.equal('lost', c:observe(190000, 400))
    end)

    it('distância inválida é ignorada', function()
        local c = Convoy.new(nil, 0)
        assert.is_nil(c:observe(1000, nil))
        assert.is_nil(c:observe(1000, 0 / 0))
    end)
end)

---------------------------------------------------------------------------
-- Laço da escolta (server/physical/escort.lua) com natives e Spawn falsos
---------------------------------------------------------------------------
describe('escolta: laço do servidor', function()
    local Escort, clock, world, saved

    -- carro falso: entidade = número; posição em world[ent]
    local function car(cid, ent, state, x)
        world[ent] = { x = x, y = 0.0, z = 30.0 }
        return { citizen_id = cid, state = state, has_vehicle = true, ped = ent + 1000, veh = ent }
    end

    setup(function()
        saved = {
            spawn = package.loaded['server.physical.spawn'],
            escort = package.loaded['server.physical.escort'],
            Wait = _G.Wait, GetGameTimer = _G.GetGameTimer,
            Net = _G.NetworkGetNetworkIdFromEntity,
        }
        package.loaded['server.physical.spawn'] = {
            exists = function(e) return e ~= nil and world[e] ~= nil end,
            snapshot = function(_, veh)
                local c = world[veh]
                if not c then return nil end
                return { coords = { x = c.x, y = c.y, z = c.z }, heading = 90.0, speed = 10.0 }
            end,
        }
        package.loaded['server.physical.escort'] = nil
        Escort = require 'server.physical.escort'
        _G.GetGameTimer = function() return clock.now end
        _G.NetworkGetNetworkIdFromEntity = function(e) return e + 500 end
    end)

    teardown(function()
        package.loaded['server.physical.spawn'] = saved.spawn
        package.loaded['server.physical.escort'] = saved.escort
        _G.Wait, _G.GetGameTimer, _G.NetworkGetNetworkIdFromEntity = saved.Wait, saved.GetGameTimer, saved.Net
    end)

    ---Contexto C falso. script(tick) roda a cada Wait (move os carros, apaga o líder...).
    local function harness(entries, script)
        local calls = { drives = {}, events = {}, emits = {}, finish = nil }
        local job = { cmd = {} }
        local C = {
            entry_of = function(cid) return entries[cid] end,
            set_drive = function(_, intent) calls.drives[#calls.drives + 1] = intent end,
            apply_event = function(entry, ev)
                calls.events[#calls.events + 1] = ev
                local r = Fsm.on_event(entry.state, ev)
                entry.state = r.next
                if r.fail and not job.done then
                    job.done = true
                    calls.finish = { 'failed', r.fail }
                end
                return r
            end,
            finish = function(_, j, status, detail, data)
                if j.done then return end
                j.done = true
                calls.finish = { status, detail, data }
            end,
            stale = function(j) return j.done == true end,
            deadline_passed = function() return false end,
            emit_state = function(_, state, _, extra) calls.emits[#calls.emits + 1] = { state, extra } end,
            log = function() end,
            position_interval_ms = 5000,
        }
        local tick = 0
        _G.Wait = function(ms)
            clock.now = clock.now + ms
            tick = tick + 1
            script(tick)
            if tick > 500 then error('laço não terminou') end
        end
        return C, job, calls
    end

    before_each(function()
        clock = { now = 0 }
        world = {}
    end)

    it('segue o líder atrás a distance_m e termina ok leader_gone quando ele some', function()
        local me = car(ME, 1, S.ESCORTING, -12)
        local entries = { [LEADER] = car(LEADER, 2, S.CARRYING, 0), [ME] = me }
        local C, job, calls = harness(entries, function(tick)
            if tick == 10 then world[2] = nil end -- líder desmaterializado
        end)
        local p = assert(Payload.escort_follow(payload()))
        Escort.run_escort(C, me, job, p)
        local d = calls.drives[1]
        assert.are.same({ 'escort', 2 + 500, -1, 12.0, Convoy.SPEED.normal }, { d.op, d.target, d.mode, d.distance, d.speed })
        assert.are.equal(1, #calls.drives) -- perto o tempo todo: não republicou
        assert.are.equal('ok', calls.finish[1])
        assert.are.equal('leader_gone', calls.finish[2])
        assert.are.equal(12.0, calls.finish[3].distance_m)
        assert.are.equal(S.STOPPED, me.state)
        assert.are.same({ 'escort_ended' }, calls.events)
        assert.is_true(#calls.emits >= 1)
        assert.are.equal('en_route', calls.emits[1][1])
    end)

    it('líder já sumido ao começar -> ok leader_gone sem publicar tarefa', function()
        local me = car(ME, 1, S.ESCORTING, 0)
        local C, job, calls = harness({ [ME] = me }, function() end)
        Escort.run_escort(C, me, job, assert(Payload.escort_follow(payload())))
        assert.are.same({ 'ok', 'leader_gone' }, { calls.finish[1], calls.finish[2] })
        assert.are.equal(0, #calls.drives)
    end)

    it('segue o carro da frente; quando ele sai do comboio passa a seguir o líder', function()
        local me = car(ME, 1, S.ESCORTING, -24)
        local front = car(FRONT, 3, S.ESCORTING, -12)
        local entries = { [LEADER] = car(LEADER, 2, S.CARRYING, 0), [FRONT] = front, [ME] = me }
        local C, job, calls = harness(entries, function(tick)
            if tick == 3 then front.state = S.DESPAWNING end
            if tick == 6 then world[2] = nil end
        end)
        Escort.run_escort(C, me, job, assert(Payload.escort_follow(payload({ follow_citizen_id = FRONT }))))
        assert.are.equal(3 + 500, calls.drives[1].target)
        assert.are.equal(2 + 500, calls.drives[#calls.drives].target)
        assert.are.equal('leader_gone', calls.finish[2])
    end)

    it('ficou para trás: reagrupa com velocidade de alcance e volta ao normal ao encostar', function()
        local me = car(ME, 1, S.ESCORTING, -200)
        local entries = { [LEADER] = car(LEADER, 2, S.CARRYING, 0), [ME] = me }
        local C, job, calls = harness(entries, function(tick)
            world[1].x = math.min(-12, -200 + tick * 40) -- alcança 40 m/s
            if tick == 12 then world[2] = nil end
        end)
        Escort.run_escort(C, me, job, assert(Payload.escort_follow(payload())))
        local speeds = {}
        for _, d in ipairs(calls.drives) do speeds[#speeds + 1] = d.speed end
        assert.are.equal(Convoy.SPEED.normal, speeds[1])
        assert.are.equal(Convoy.SPEED.catch_up, speeds[2])
        assert.are.equal(Convoy.SPEED.normal, speeds[#speeds])
        assert.are.equal('leader_gone', calls.finish[2])
    end)

    it('longe demais por 90 s -> failed escort_lost e para', function()
        local me = car(ME, 1, S.ESCORTING, -1000)
        local entries = { [LEADER] = car(LEADER, 2, S.CARRYING, 0), [ME] = me }
        local C, job, calls = harness(entries, function() end)
        Escort.run_escort(C, me, job, assert(Payload.escort_follow(payload())))
        assert.are.same({ 'failed', 'escort_lost' }, { calls.finish[1], calls.finish[2] })
        assert.are.equal(S.STOPPED, me.state)
        assert.is_true(clock.now >= 90000)
    end)

    it('timeout_s da escolta -> failed deadline (o motor desfaz a comitiva)', function()
        local me = car(ME, 1, S.ESCORTING, -12)
        local entries = { [LEADER] = car(LEADER, 2, S.CARRYING, 0), [ME] = me }
        local C, job, calls = harness(entries, function() end)
        Escort.run_escort(C, me, job, assert(Payload.escort_follow(payload({ timeout_s = 30 }))))
        assert.are.same({ 'failed', 'deadline' }, { calls.finish[1], calls.finish[2] })
        assert.are.equal(S.STOPPED, me.state)
        assert.are.equal(30000, clock.now)
    end)

    it('encerrado de fora (supersede/morte): sai sem mexer em nada', function()
        local me = car(ME, 1, S.ESCORTING, -12)
        local entries = { [LEADER] = car(LEADER, 2, S.CARRYING, 0), [ME] = me }
        local job_ref
        local C, job, calls = harness(entries, function(tick)
            if tick == 2 then job_ref.done = true end
        end)
        job_ref = job
        Escort.run_escort(C, me, job, assert(Payload.escort_follow(payload())))
        assert.is_nil(calls.finish)
        assert.are.same({}, calls.events)
    end)
end)
