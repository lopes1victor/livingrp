-- Polícia física, Leva 1 (CONTRACT.md, extensão patrol): npc.patrol e npc.stop_target — contrato, FSM,
-- payloads, rota em laço, acompanhamento da abordagem e os laços do servidor com natives falsos.
local Fsm = require 'modules.physical.fsm'
local Police = require 'modules.physical.police'
local PhysConfig = require 'modules.physical.config'
local validate = require 'modules.validate'
local S = Fsm.S

local ME = 'aaaaaaaa-bbbb-4ccc-8ddd-000000000101'
local OTHER = 'aaaaaaaa-bbbb-4ccc-8ddd-000000000777'
local TASK = 'cccccccc-bbbb-4ccc-8ddd-eeeeeeeeeeee'

local function pt(x, y) return { x = x, y = y, z = 30.0 } end
local SQUARE = { pt(250, 0), pt(0, 250), pt(-250, 0), pt(0, -250) }

local function patrol(over)
    local p = { citizen_id = ME, task_id = TASK, waypoints = SQUARE }
    for k, v in pairs(over or {}) do p[k] = v end
    return p
end
local NONE = {} -- tira o campo padrão (pairs não vê chave nil)
local function stop(over)
    local p = { citizen_id = ME, task_id = TASK, coords = pt(100, 0) }
    for k, v in pairs(over or {}) do
        if v == NONE then p[k] = nil else p[k] = v end
    end
    return p
end

describe('polícia (extensão patrol): contrato', function()
    it('npc.patrol e npc.stop_target são tipos de comando conhecidos', function()
        assert.is_true(validate.COMMAND_TYPES['npc.patrol'])
        assert.is_true(validate.COMMAND_TYPES['npc.stop_target'])
    end)

    it('policial e viatura estão na lista padrão da ponte', function()
        local cfg = PhysConfig.load(function(_, d) return d end, function(_, d) return d end)
        assert.is_true(cfg.ped_models['csb_cop']) -- fora da lista do qbx_entitiesblacklist
        assert.is_true(cfg.ped_models['s_m_y_cop_01'])
        assert.is_true(cfg.vehicle_models['police'])
    end)
end)

describe('polícia (extensão patrol): fsm', function()
    it('aceitos em estados utilizáveis (substituem o comando anterior)', function()
        for _, st in ipairs({ S.STOPPED, S.DRIVING, S.WAITING, S.CARRYING, S.PATROLLING, S.STOPPING }) do
            assert.are.equal(S.PATROLLING, Fsm.on_command(st, 'npc.patrol').next_state, st)
            local d = Fsm.on_command(st, 'npc.stop_target')
            assert.are.same({ true, true, S.STOPPING }, { d.accept, d.supersede, d.next_state }, st)
        end
    end)

    it('sem entidade -> not_materialized; FAILED/SPAWNING/DESPAWNING -> invalid_state', function()
        assert.are.equal('not_materialized', Fsm.on_command(S.IDLE, 'npc.patrol').detail)
        assert.are.equal('not_materialized', Fsm.on_command(S.IDLE, 'npc.stop_target').detail)
        for _, st in ipairs({ S.FAILED, S.SPAWNING, S.DESPAWNING }) do
            assert.are.equal('invalid_state', Fsm.on_command(st, 'npc.patrol').detail, st)
            assert.are.equal('invalid_state', Fsm.on_command(st, 'npc.stop_target').detail, st)
        end
    end)

    it('patrulha e abordagem têm entidade, contam como direção ativa e aceitam apagar no meio', function()
        for _, st in ipairs({ S.PATROLLING, S.STOPPING }) do
            assert.is_true(Fsm.has_entity(st))
            assert.is_true(Fsm.is_moving(st))
            assert.are.equal(S.DESPAWNING, Fsm.on_command(st, 'npc.dematerialize').next_state)
            assert.are.equal(S.DRIVING, Fsm.on_command(st, 'npc.drive_to').next_state)
        end
    end)

    it('police_done: para (freia o carro, menos a pé); fora delas não muda nada', function()
        local r = Fsm.on_event(S.PATROLLING, 'police_done')
        assert.are.same({ S.STOPPED, true }, { r.next, r.stop })
        assert.is_nil(r.emit)
        assert.is_false(Fsm.on_event(S.STOPPING, 'police_done', 'on_foot').stop)
        assert.are.equal(S.DRIVING, Fsm.on_event(S.DRIVING, 'police_done').next)
    end)

    it('prazo e morte: como nos outros comandos de direção', function()
        for _, st in ipairs({ S.PATROLLING, S.STOPPING }) do
            local d = Fsm.on_event(st, 'deadline')
            assert.are.same({ S.STOPPED, 'deadline' }, { d.next, d.fail })
            local k = Fsm.on_event(st, 'ped_dead', 'ped_dead')
            assert.are.same({ S.FAILED, 'ped_dead', true }, { k.next, k.emit, k.terminal })
            assert.are.same({ S.FAILED, 'stuck' }, { Fsm.on_event(st, 'stuck').next, Fsm.on_event(st, 'stuck').fail })
        end
    end)
end)

describe('polícia (extensão patrol): payloads', function()
    it('npc.patrol: normaliza e aplica os padrões (careful, 1800 s)', function()
        local p = assert(Police.patrol_payload(patrol({ citizen_id = ME:upper() })))
        assert.are.same({ ME, TASK, 4, 'careful', 1800 }, { p.citizen_id, p.task_id, #p.waypoints, p.driving_style, p.timeout_s })
        local q = assert(Police.patrol_payload(patrol({ driving_style = 'normal', timeout_s = 30.0 })))
        assert.are.same({ 'normal', 30 }, { q.driving_style, q.timeout_s })
    end)

    it('npc.patrol: recusa rota curta/longa/fora do mapa, estilo e prazo inválidos', function()
        local cases = {
            { { waypoints = { pt(0, 0) } }, 'invalid_waypoints' },
            { { waypoints = { pt(0, 0), pt(1, 1), pt(2, 2), pt(3, 3), pt(4, 4), pt(5, 5), pt(6, 6), pt(7, 7), pt(8, 8) } }, 'invalid_waypoints' },
            { { waypoints = { pt(0, 0), { x = 99999, y = 0, z = 0 } } }, 'invalid_waypoints' },
            { { waypoints = 'x' }, 'invalid_waypoints' },
            { { driving_style = 'turbo' }, 'invalid_driving_style' },
            { { timeout_s = 29 }, 'invalid_timeout_s' },
            { { timeout_s = 7201 }, 'invalid_timeout_s' },
            { { timeout_s = 60.5 }, 'invalid_timeout_s' },
            { { citizen_id = 'nope' }, 'invalid_citizen_id' },
        }
        for _, c in ipairs(cases) do
            local out, err = Police.patrol_payload(patrol(c[1]))
            assert.is_nil(out)
            assert.are.equal(c[2], err)
        end
    end)

    it('npc.stop_target: padrões (3 m, sirene, 60 m, 20 s, 300 s) e cada tipo de alvo', function()
        local p = assert(Police.stop_payload(stop()))
        assert.are.same({ 3.0, true, 60.0, 20, 300 }, { p.stop_distance_m, p.siren, p.flee_distance_m, p.lose_sight_s, p.timeout_s })
        assert.are.equal(100.0, p.coords.x)
        local c = assert(Police.stop_payload(stop({ coords = NONE, target_citizen_id = OTHER:upper(), siren = false })))
        assert.are.same({ OTHER, false }, { c.target_citizen_id, c.siren })
        local j = assert(Police.stop_payload(stop({ coords = NONE, target_citizenid = 'ABC123' })))
        assert.are.equal('ABC123', j.target_citizenid)
    end)

    it('npc.stop_target: exatamente um alvo, nunca ele mesmo; limites dos números', function()
        local cases = {
            { { coords = NONE }, 'invalid_target' },
            { { target_citizenid = 'ABC' }, 'invalid_target' },
            { { coords = NONE, target_citizen_id = ME }, 'invalid_target' },
            { { coords = NONE, target_citizenid = 'bad id' }, 'invalid_target' },
            { { coords = { x = 0 } }, 'invalid_target' },
            { { stop_distance_m = 0.5 }, 'invalid_stop_distance_m' },
            { { stop_distance_m = 11 }, 'invalid_stop_distance_m' },
            { { siren = 'yes' }, 'invalid_siren' },
            { { flee_distance_m = 10 }, 'invalid_flee_distance_m' },
            { { lose_sight_s = 4 }, 'invalid_lose_sight_s' },
            { { lose_sight_s = 121 }, 'invalid_lose_sight_s' },
            { { timeout_s = 901 }, 'invalid_timeout_s' },
        }
        for _, c in ipairs(cases) do
            local out, err = Police.stop_payload(stop(c[1]))
            assert.is_nil(out)
            assert.are.equal(c[2], err)
        end
    end)
end)

describe('rota da patrulha', function()
    it('passa ao próximo ponto a 30 m e conta as voltas', function()
        local r = Police.Route.new(SQUARE)
        assert.are.same(SQUARE[1], r:current())
        assert.is_nil(r:observe(pt(0, 0)))
        assert.are.same(SQUARE[2], r:observe(pt(240, 5)))
        r:observe(pt(0, 250))
        r:observe(pt(-250, 0))
        assert.are.equal(0, r.laps)
        assert.are.same(SQUARE[1], r:observe(pt(0, -250)))
        assert.are.equal(1, r.laps)
        assert.is_nil(r:observe(nil))
    end)
end)

describe('acompanhamento da abordagem', function()
    local O = { stop_distance_m = 3, flee_distance_m = 60, lose_sight_s = 20 }

    it('aproxima, desce a 25 m (uma vez), anda e aborda na distância', function()
        local s = Police.Stop.new(O, 0)
        assert.is_nil(s:observe(1000, pt(0, 0), pt(100, 0)))
        assert.are.equal('dismount', s:observe(2000, pt(80, 0), pt(100, 0)))
        assert.is_nil(s:observe(3000, pt(80, 0), pt(100, 0))) -- ainda descendo
        s:on_foot()
        assert.is_nil(s:observe(4000, pt(90, 0), pt(100, 0)))
        assert.are.equal('stopped', s:observe(5000, pt(96.5, 0), pt(100, 0)))
    end)

    it('alvo alcançado que se afasta mais que flee_distance_m -> target_fled', function()
        local s = Police.Stop.new(O, 0)
        assert.is_nil(s:observe(1000, pt(0, 0), pt(50, 0))) -- alcançou (50 m <= 60)
        assert.is_nil(s:observe(2000, pt(10, 0), pt(100, 0)))
        assert.are.equal('target_fled', s:observe(3000, pt(20, 0), pt(115, 0)))
    end)

    it('alvo que anda antes de ser alcançado não é fuga (a viatura segue)', function()
        local s = Police.Stop.new(O, 0)
        for t = 1, 10 do assert.is_nil(s:observe(t * 1000, pt(0, 0), pt(100 + t * 20, 0))) end
    end)

    it('alvo sumido ou a mais de 300 m por lose_sight_s seguidos -> lost_sight; reaparecer zera', function()
        local s = Police.Stop.new(O, 0)
        assert.is_nil(s:observe(1000, pt(0, 0), nil))
        assert.is_nil(s:observe(15000, pt(0, 0), pt(400, 0)))
        assert.is_nil(s:observe(16000, pt(0, 0), pt(200, 0))) -- voltou
        assert.is_nil(s:observe(30000, pt(0, 0), nil))
        assert.are.equal('lost_sight', s:observe(50000, pt(0, 0), nil))
    end)

    it('aproximação de longe (> 300 m) não é lost_sight: a distância só conta depois de alcançado', function()
        local s = Police.Stop.new(O, 0)
        for t = 1, 60 do assert.is_nil(s:observe(t * 1000, pt(600 - t * 5, 0), pt(0, 0))) end
        -- alcançou (a 50 m) e o policial ficou para trás (a viatura parou, o alvo parado)
        assert.is_nil(s:observe(61000, pt(50, 0), pt(0, 0)))
        assert.is_nil(s:observe(62000, pt(400, 0), pt(0, 0)))
        assert.are.equal('lost_sight', s:observe(82000, pt(400, 0), pt(0, 0)))
    end)

    it('posição fixa: nem foge nem some', function()
        local s = Police.Stop.new({ stop_distance_m = 3, flee_distance_m = 60, lose_sight_s = 5, fixed = true }, 0)
        assert.is_nil(s:observe(1000, pt(0, 0), pt(1000, 0)))
        assert.is_nil(s:observe(60000, pt(0, 0), pt(1000, 0)))
        assert.are.equal('dismount', s:observe(61000, pt(990, 0), pt(1000, 0)))
    end)
end)

---------------------------------------------------------------------------
-- Laços do servidor (server/physical/police.lua) com natives e Spawn falsos
---------------------------------------------------------------------------
describe('polícia: laços do servidor', function()
    local Server, clock, world, seat, saved, intents

    local PED, VEH, TPED = 1001, 1, 2001

    setup(function()
        saved = {
            spawn = package.loaded['server.physical.spawn'],
            drive = package.loaded['server.physical.drive'],
            police = package.loaded['server.physical.police'],
            Wait = _G.Wait, GetGameTimer = _G.GetGameTimer, Net = _G.NetworkGetNetworkIdFromEntity,
            Seat = _G.GetPedInVehicleSeat, PlayerPed = _G.GetPlayerPed,
        }
        package.loaded['server.physical.spawn'] = {
            exists = function(e) return e ~= nil and world[e] ~= nil end,
            snapshot = function(ped, veh)
                local c = (veh and world[veh]) or (ped and world[ped])
                if not c then return nil end
                return { coords = { x = c.x, y = c.y, z = c.z }, heading = 0.0, speed = 10.0 }
            end,
        }
        package.loaded['server.physical.drive'] = { owner_src = function() return nil end }
        package.loaded['server.physical.police'] = nil
        Server = require 'server.physical.police'
        _G.GetGameTimer = function() return clock.now end
        _G.NetworkGetNetworkIdFromEntity = function(e) return e + 500 end
        _G.GetPedInVehicleSeat = function(veh, s) return s == -1 and seat[veh] or 0 end
        _G.GetPlayerPed = function(src) return src == 7 and TPED or 0 end
    end)

    teardown(function()
        package.loaded['server.physical.spawn'] = saved.spawn
        package.loaded['server.physical.drive'] = saved.drive
        package.loaded['server.physical.police'] = saved.police
        _G.Wait, _G.GetGameTimer, _G.NetworkGetNetworkIdFromEntity = saved.Wait, saved.GetGameTimer, saved.Net
        _G.GetPedInVehicleSeat, _G.GetPlayerPed = saved.Seat, saved.PlayerPed
    end)

    local function step_toward(c, dest, m)
        local dx, dy = dest.x - c.x, dest.y - c.y
        local d = math.sqrt(dx * dx + dy * dy)
        if d <= m then c.x, c.y = dest.x, dest.y else c.x, c.y = c.x + dx / d * m, c.y + dy / d * m end
    end

    ---Mundo simples: o carro anda 40 m por Wait até o último longrange; a pé, o ped anda 3 m.
    local function harness(entry, script)
        local calls = { events = {}, emits = {}, finish = nil }
        local job = { cmd = {} }
        intents = {}
        local last
        local C = {
            entry_of = function(cid) return cid == OTHER and { state = S.STOPPED, ped = TPED } or nil end,
            get_source = function(cid) return cid == 'ABC123' and 7 or nil end,
            client_call = function() return nil end,
            set_drive = function(_, intent)
                intents[#intents + 1] = intent
                if intent.op == 'exit' then seat[VEH] = nil end
                if intent.op == 'stop' then last = nil end -- freou: o carro fica onde está
                if intent.op == 'enter' and not entry.no_reenter then seat[VEH] = PED end
                if intent.op == 'longrange' or intent.op == 'walk_to' then last = intent end
            end,
            apply_event = function(e, ev, detail)
                calls.events[#calls.events + 1] = ev
                local r = Fsm.on_event(e.state, ev, detail)
                e.state = r.next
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
            if last and last.op == 'longrange' and seat[VEH] then
                step_toward(world[VEH], last, 40)
                world[PED].x, world[PED].y = world[VEH].x, world[VEH].y
            elseif last and last.op == 'walk_to' and not seat[VEH] then
                step_toward(world[PED], last, 3)
            end
            script(tick)
            if tick > 3000 then error('laço não terminou') end
        end
        return C, job, calls
    end

    local function cop(state)
        world[VEH] = pt(0, 0)
        world[PED] = pt(0, 0)
        seat[VEH] = PED
        return { citizen_id = ME, state = state, has_vehicle = true, ped = PED, veh = VEH }
    end

    before_each(function()
        clock = { now = 0 }
        world, seat = {}, {}
    end)

    it('patrulha: roda os pontos em laço e termina ok no prazo com as voltas', function()
        local me = cop(S.PATROLLING)
        local C, job, calls = harness(me, function() end)
        Server.run_patrol(C, me, job, assert(Police.patrol_payload(patrol({ timeout_s = 120 }))))
        assert.are.equal('ok', calls.finish[1])
        assert.is_true(calls.finish[3].laps >= 1)
        assert.are.equal(S.STOPPED, me.state)
        assert.are.same({ 'police_done' }, calls.events)
        assert.are.equal(false, intents[1].siren)
        assert.is_nil(me.siren_on) -- sem sirene: a dispensa não mexe nela
        assert.are.equal(120000, clock.now)
        assert.are.equal('en_route', calls.emits[1][1])
    end)

    it('abordagem de posição: sirene, para a 25 m, desce, anda e aborda (ok stopped, a pé)', function()
        local me = cop(S.STOPPING)
        local C, job, calls = harness(me, function() end)
        Server.run_stop(C, me, job, assert(Police.stop_payload(stop({ coords = pt(300, 0) }))))
        assert.are.same({ 'ok', nil }, { calls.finish[1], calls.finish[2] })
        assert.are.equal('stopped', calls.finish[3].outcome)
        assert.is_true(calls.finish[3].distance_m <= 4.0)
        assert.are.equal('longrange', intents[1].op)
        assert.is_true(intents[1].siren)
        assert.is_true(me.siren_on) -- a dispensa (npc.dematerialize) desliga
        assert.is_true(me.on_foot) -- a dispensa volta o policial ao volante antes de sair
        local ops = {}
        for _, i in ipairs(intents) do ops[#ops + 1] = i.op end
        local seq = table.concat(ops, ',')
        assert.truthy(seq:find('stop,exit,walk_to', 1, true))
        assert.are.equal('face', ops[#ops])
        assert.is_true(me.on_foot)
        assert.are.equal(S.STOPPED, me.state)
        assert.are.same({ 'police_done' }, calls.events)
    end)

    it('depois da abordagem, a patrulha volta ao volante primeiro', function()
        local me = cop(S.PATROLLING)
        me.on_foot, seat[VEH] = true, nil
        local C, job, calls = harness(me, function() end)
        Server.run_patrol(C, me, job, assert(Police.patrol_payload(patrol({ timeout_s = 30 }))))
        assert.are.equal('enter', intents[1].op)
        assert.is_nil(me.on_foot)
        assert.are.equal('ok', calls.finish[1])
    end)

    it('não consegue voltar ao volante em 20 s -> failed reenter_failed', function()
        local me = cop(S.PATROLLING)
        me.on_foot, seat[VEH], me.no_reenter = true, nil, true
        local C, job, calls = harness(me, function() end)
        Server.run_patrol(C, me, job, assert(Police.patrol_payload(patrol())))
        assert.are.same({ 'failed', 'reenter_failed' }, { calls.finish[1], calls.finish[2] })
        assert.are.equal(S.STOPPED, me.state)
    end)

    it('jogador alcançado que acelera para longe -> ok target_fled', function()
        local me = cop(S.STOPPING)
        world[TPED] = pt(80, 0)
        local C, job, calls = harness(me, function(tick)
            if tick >= 2 then world[TPED].x = world[TPED].x + 60 end -- foge mais rápido que a viatura
        end)
        Server.run_stop(C, me, job, assert(Police.stop_payload(stop({ coords = NONE, target_citizenid = 'ABC123' }))))
        assert.are.same({ 'ok', 'target_fled' }, { calls.finish[1], calls.finish[3].outcome })
        assert.are.equal(S.STOPPED, me.state)
    end)

    it('cidadão alvo que some -> ok lost_sight depois de lose_sight_s', function()
        local me = cop(S.STOPPING)
        world[TPED] = pt(500, 0)
        local C, job, calls = harness(me, function(tick)
            if tick == 2 then world[TPED] = nil end
        end)
        Server.run_stop(C, me, job, assert(Police.stop_payload(stop({ coords = NONE, target_citizen_id = OTHER, lose_sight_s = 10 }))))
        assert.are.same({ 'ok', 'lost_sight' }, { calls.finish[1], calls.finish[3].outcome })
        assert.is_true(clock.now >= 10000)
    end)

    it('timeout_s da abordagem -> failed deadline', function()
        local me = cop(S.STOPPING)
        world[TPED] = pt(80, 0)
        local C, job, calls = harness(me, function()
            world[TPED].x = world[VEH].x + 200 -- sempre 200 m à frente: nem alcança nem perde
        end)
        Server.run_stop(C, me, job, assert(Police.stop_payload(stop({ coords = NONE, target_citizenid = 'ABC123', timeout_s = 30 }))))
        assert.are.same({ 'failed', 'deadline' }, { calls.finish[1], calls.finish[2] })
        assert.are.equal(S.STOPPED, me.state)
    end)
end)
