-- Task E (CONTRACT.md, capacidade guards): segurança a pé ao lado do governador. Máquina pura
-- (modules/physical/guard.lua), payload (protect_citizenid) e o laço da escolta com natives falsas
-- (server/physical/escort.lua + server/physical/guards.lua).
local Guard = require 'modules.physical.guard'
local Payload = require 'modules.physical.payload'
local Fsm = require 'modules.physical.fsm'
local S = Fsm.S
local G = Guard.S

local ME = 'aaaaaaaa-bbbb-4ccc-8ddd-000000000011'
local LEADER = 'aaaaaaaa-bbbb-4ccc-8ddd-000000000001'
local FRONT = 'aaaaaaaa-bbbb-4ccc-8ddd-000000000012'
local TASK = 'cccccccc-bbbb-4ccc-8ddd-eeeeeeeeeeee'
local GOV = 'QBXGOV18'

local function kinds(actions)
    local out = {}
    for i, a in ipairs(actions) do out[i] = a[1] end
    return out
end

---Sentido padrão: governador presente a pé, perto do carro e do segurança; segurança no carro.
local function sense(now, over)
    local s = { now = now, gov_present = true, gov_on_foot = true, gov_dist_car = 10.0, gov_dist_guard = 10.0,
        guard_in_car = true, guard_on_foot = false }
    for k, v in pairs(over or {}) do s[k] = v end
    return s
end

describe('segurança a pé: máquina (pura)', function()
    it('desce só com o governador a pé há 2 s e a até 40 m do carro', function()
        local g = Guard.new(0)
        assert.are.same({}, g:step(sense(0)))
        assert.are.same({}, g:step(sense(1000)))
        assert.are.same({ 'exit' }, kinds(g:step(sense(2000))))
        assert.are.equal(G.EXITING, g.state)
        assert.is_true(g:busy())

        local far = Guard.new(0)
        for t = 0, 10000, 1000 do assert.are.same({}, far:step(sense(t, { gov_dist_car = 41.0 }))) end
        -- a pé e no carro alternando não acumula
        local flick = Guard.new(0)
        flick:step(sense(0))
        flick:step(sense(1000, { gov_on_foot = false }))
        assert.are.same({}, flick:step(sense(2000)))
        assert.are.same({ 'exit' }, kinds(flick:step(sense(4000))))
        -- governador sumido (offline): nada
        local gone = Guard.new(0)
        for t = 0, 5000, 1000 do assert.are.same({}, gone:step(sense(t, { gov_present = false }))) end
        assert.is_false(gone:busy())
    end)

    it('desceu: fica ao lado (bodyguard); não desceu em 8 s: volta a dirigir; governador embarcou antes: volta', function()
        local g = Guard.new(0)
        g:step(sense(0)); g:step(sense(2000))
        assert.are.same({}, g:step(sense(3000)))
        assert.are.same({ 'bodyguard' }, kinds(g:step(sense(4000, { guard_in_car = false, guard_on_foot = true }))))
        assert.are.equal(G.ON_FOOT, g.state)

        local stuck = Guard.new(0)
        stuck:step(sense(0)); stuck:step(sense(2000))
        assert.are.same({}, stuck:step(sense(9000)))
        assert.are.same({ 'escort' }, kinds(stuck:step(sense(10000))))
        assert.are.equal(G.CAR, stuck.state)

        local back = Guard.new(0)
        back:step(sense(0)); back:step(sense(2000))
        assert.are.same({ 'escort' }, kinds(back:step(sense(3000, { gov_on_foot = false }))))
        local half = Guard.new(0)
        half:step(sense(0)); half:step(sense(2000))
        assert.are.same({ 'enter' }, kinds(half:step(sense(3000, { gov_on_foot = false, guard_in_car = false, guard_on_foot = true }))))
        assert.are.equal(G.ENTERING, half.state)
    end)

    local function on_foot(now)
        local g = Guard.new(0)
        g:step(sense(0)); g:step(sense(2000))
        g:step(sense(now or 3000, { guard_in_car = false, guard_on_foot = true }))
        assert.are.equal(G.ON_FOOT, g.state)
        return g
    end
    local function foot(now, over)
        local s = sense(now, { guard_in_car = false, guard_on_foot = true })
        for k, v in pairs(over or {}) do s[k] = v end
        return s
    end

    it('a pé: o governador a mais de 30 m ouve "não se afaste" no máximo a cada 20 s', function()
        local g = on_foot()
        assert.are.same({}, g:step(foot(4000, { gov_dist_guard = 30.0 })))
        assert.are.same({ 'warn' }, kinds(g:step(foot(5000, { gov_dist_guard = 31.0 }))))
        assert.are.same({}, g:step(foot(6000, { gov_dist_guard = 40.0 })))
        assert.are.same({}, g:step(foot(24000, { gov_dist_guard = 40.0 })))
        assert.are.same({ 'warn' }, kinds(g:step(foot(25000, { gov_dist_guard = 40.0 }))))
    end)

    it('a pé: alguém a até 3 m do governador -> alerta (8 s entre alertas; a mesma pessoa só depois de 30 s)', function()
        local g = on_foot()
        local p1 = { key = 'player:7', dist = 3.5, src = 7 }
        assert.are.same({}, g:step(foot(4000, { intruder = p1 })))
        p1.dist = 2.9
        local a = g:step(foot(5000, { intruder = p1 }))
        assert.are.same({ 'alert' }, kinds(a))
        assert.are.same({ key = 'player:7', src = 7 }, a[1].intruder)
        local p2 = { key = 'ped:44', dist = 1.0 }
        assert.are.same({}, g:step(foot(9000, { intruder = p2 })))       -- 8 s entre alertas
        assert.are.same({ 'alert' }, kinds(g:step(foot(13000, { intruder = p2 }))))
        assert.are.same({}, g:step(foot(30000, { intruder = p1 })))      -- mesma pessoa antes de 30 s
        assert.are.same({ 'alert' }, kinds(g:step(foot(35000, { intruder = p1 }))))
    end)

    it('a pé: governador embarcou há 1 s, sumiu ou ficou a mais de 80 m -> volta ao carro; sentou -> escolta', function()
        local g = on_foot()
        assert.are.same({}, g:step(foot(4000, { gov_on_foot = false })))
        assert.are.same({ 'enter' }, kinds(g:step(foot(5000, { gov_on_foot = false }))))
        assert.are.equal(G.ENTERING, g.state)
        assert.are.same({}, g:step(foot(6000, { gov_on_foot = false })))
        assert.are.same({ 'escort' }, kinds(g:step(sense(7000, { gov_on_foot = false }))))
        assert.are.equal(G.CAR, g.state)
        assert.is_false(g:busy())

        local gone = on_foot()
        assert.are.same({ 'enter' }, kinds(gone:step(foot(4000, { gov_present = false }))))
        local far = on_foot()
        assert.are.same({ 'enter' }, kinds(far:step(foot(4000, { gov_dist_guard = 81.0 }))))
    end)

    it('plano B adiado (alguém perto ou vendo): o seat volta em SEAT_RETRY_MS, não em 20 s', function()
        local g = on_foot()
        g:step(foot(4000, { gov_on_foot = false }))
        g:step(foot(5000, { gov_on_foot = false }))
        assert.are.same({ 'seat' }, kinds(g:step(foot(25000, { gov_on_foot = false }))))
        g:defer_seat(25000)
        -- até lá, só o enter de sempre (o último foi aos 5 s; R2 da revisão do #127)
        assert.are.same({ 'enter' }, kinds(g:step(foot(25000 + Guard.SEAT_RETRY_MS - 1, { gov_on_foot = false }))))
        assert.are.same({ 'seat' }, kinds(g:step(foot(25000 + Guard.SEAT_RETRY_MS, { gov_on_foot = false }))))
        -- fora do ENTERING não mexe em nada
        local car = Guard.new(0)
        car:defer_seat(1000)
        assert.are.equal(0, car.since)
    end)

    it('lado e porta: formação pelo position; fila de antes pelo follow (dois seguranças nunca no mesmo lugar nem na mesma porta)', function()
        -- formação com 2 SUVs: a da frente fica com o lado 1 e a porta; a de trás com o lado 2, sem porta
        assert.are.same({ 1, true }, { Guard.side_of('ahead', true, false) })
        assert.are.same({ 2, false }, { Guard.side_of('behind', true, true) })
        -- só a SUV de trás (verba para 1): ela abre a porta
        assert.are.same({ 1, true }, { Guard.side_of('behind', true, false) })
        -- fila de antes: o 1º carro (segue o líder) e o 2º (segue o 1º)
        assert.are.same({ 1, true }, { Guard.side_of(nil, true, false) })
        assert.are.same({ 2, false }, { Guard.side_of(nil, false, false) })
    end)

    it('voltando ao carro: sem sentar em 20 s, plano B (seat) a cada 20 s; governador desceu de novo perto: volta ao lado dele', function()
        local g = on_foot()
        g:step(foot(4000, { gov_on_foot = false }))
        g:step(foot(5000, { gov_on_foot = false }))
        assert.are.equal(G.ENTERING, g.state)
        assert.are.same({ 'enter' }, kinds(g:step(foot(24000, { gov_on_foot = false })))) -- 10 s sem sentar: enter de novo
        assert.are.same({ 'seat' }, kinds(g:step(foot(25000, { gov_on_foot = false }))))
        assert.are.same({}, g:step(foot(30000, { gov_on_foot = false })))
        assert.are.same({ 'seat' }, kinds(g:step(foot(45000, { gov_on_foot = false }))))

        local again = on_foot()
        again:step(foot(4000, { gov_on_foot = false }))
        again:step(foot(5000, { gov_on_foot = false }))
        again:step(foot(6000))
        assert.are.same({}, again:step(foot(7000, { gov_dist_guard = 50.0 })))
        assert.are.same({ 'bodyguard' }, kinds(again:step(foot(8000))))
        assert.are.equal(G.ON_FOOT, again.state)
    end)

    it('voltando ao carro: o enter se repete a cada 10 s (a tarefa nativa desiste sozinha; R2 da revisão do #127)', function()
        local g = on_foot()
        g:step(foot(4000, { gov_on_foot = false }))
        assert.are.same({ 'enter' }, kinds(g:step(foot(5000, { gov_on_foot = false }))))
        local enters = {}
        for t = 6000, 24000, 1000 do
            local a = kinds(g:step(foot(t, { gov_on_foot = false })))
            if a[1] == 'enter' then enters[#enters + 1] = t end
        end
        assert.are.same({ 15000 }, enters)
        assert.are.same({ 'seat' }, kinds(g:step(foot(25000, { gov_on_foot = false }))))
        assert.are.same({ 'enter' }, kinds(g:step(foot(35000, { gov_on_foot = false }))))
    end)

    it('escolta renovada com o segurança a pé: começa ao lado do governador e republica o bodyguard uma vez', function()
        local g = Guard.new(0, true)
        assert.is_true(g:busy())
        assert.are.same({ 'bodyguard' }, kinds(g:step(foot(1000))))
        assert.are.same({}, g:step(foot(2000)))
    end)

    it('sentado no carro oficial (embarcou junto com o governador): desce dele, nunca senta pelo servidor (sumiria à vista)', function()
        local g = on_foot()
        -- o governador embarca; o segurança foi parar no banco da frente do carro oficial
        local inside = { gov_on_foot = false, guard_on_foot = false, guard_in_other_vehicle = true }
        g:step(foot(4000, inside))
        assert.are.same({ 'exit' }, kinds(g:step(foot(5000, inside))))
        assert.are.equal(G.ENTERING, g.state)
        -- continua lá dentro: repete o exit a cada 8 s e nunca o plano B (seat), nem depois de 20 s
        for t = 6000, 60000, 1000 do
            local a = kinds(g:step(foot(t, inside)))
            assert.is_nil(({ seat = true })[a[1]])
            if #a > 0 then assert.are.same({ 'exit' }, a) end
        end
        -- desceu: agora vai para o próprio carro, com o prazo do plano B recomeçando
        assert.are.same({ 'enter' }, kinds(g:step(foot(61000, { gov_on_foot = false }))))
        assert.are.same({ 'enter' }, kinds(g:step(foot(80000, { gov_on_foot = false })))) -- 10 s sem sentar
        assert.are.same({ 'seat' }, kinds(g:step(foot(81000, { gov_on_foot = false }))))
        assert.are.same({ 'escort' }, kinds(g:step(foot(82000, { gov_on_foot = false, guard_in_car = true, guard_on_foot = false }))))
        assert.are.equal(G.CAR, g.state)
    end)

    it('cliente: nunca o grupo do jogador (o jogo o embarcaria no carro oficial); lado pelo carro; parado com o governador sentado', function()
        assert.are.same({ mode = 'offset', x = 1.5, y = -1.2 }, Guard.follow_plan(true, 1))
        assert.are.same({ mode = 'offset', x = -1.5, y = -1.2 }, Guard.follow_plan(false, 2))
        assert.are.same({ mode = 'offset', x = 1.5, y = -1.2 }, Guard.follow_plan(false, 'x'))
        assert.is_true(Guard.should_ungroup(true, false))
        assert.is_true(Guard.should_ungroup(false, true))
        assert.is_false(Guard.should_ungroup(false, false))
    end)
end)

describe('Guard.Group: grupo do jogador e relationship group no cliente (natives falsas)', function()
    local LEADER_GROUP = 7
    local function fake()
        local N = { calls = {}, exists = {}, in_group = {}, members = 0, rel_created = false }
        local function log(name, ...) N.calls[#N.calls + 1] = { name, ... } end
        function N.AddRelationshipGroup(name)
            log('AddRelationshipGroup', name)
            if N.rel_created then return false, 0 end -- já existe (restart do recurso)
            N.rel_created = true
            return true, 0x1234
        end
        function N.GetHashKey(s) return 'h:' .. s end
        function N.SetRelationshipBetweenGroups(r, a, b) log('rel', r, a, b) end
        function N.SetPedRelationshipGroupHash(ped, h) log('ped_rel', ped, h) end
        function N.GetGroupSize(_) return 0, N.members end
        function N.SetGroupFormation(g, f) log('formation', g, f) end
        function N.ResetGroupFormationDefaultSpacing(g) log('reset_spacing', g) end
        function N.SetPedAsGroupMember(ped, _) N.in_group[ped] = true; N.members = N.members + 1 end
        function N.SetPedNeverLeavesGroup() end
        function N.SetPedCanTeleportToGroupLeader() end
        function N.DoesEntityExist(ped) return N.exists[ped] ~= false end
        function N.IsPedInGroup(ped) return N.in_group[ped] == true end
        function N.IsPedGroupMember(ped, _) return N.in_group[ped] == true end
        function N.RemovePedFromGroup(ped) log('remove', ped); N.in_group[ped] = nil; N.members = N.members - 1 end
        return N
    end
    local function named(N, name)
        local out = {}
        for _, c in ipairs(N.calls) do if c[1] == name then out[#out + 1] = c end end
        return out
    end

    it('LW_GUARDS: respeito a PLAYER e COP nos dois sentidos, criado uma vez; o hash vale também depois de restart', function()
        local N = fake()
        local g = Guard.Group.new(N)
        g:protect(10)
        g:protect(11)
        assert.are.same({
            { 'rel', 1, 0x1234, 'h:PLAYER' }, { 'rel', 1, 'h:PLAYER', 0x1234 },
            { 'rel', 1, 0x1234, 'h:COP' }, { 'rel', 2, 'h:COP', 0x1234 },
        }, named(N, 'rel'))
        assert.are.same({ { 'ped_rel', 10, 0x1234 }, { 'ped_rel', 11, 0x1234 } }, named(N, 'ped_rel'))
        assert.are.equal(1, #named(N, 'AddRelationshipGroup'))
        -- outro cliente (ou restart): o grupo já existe, o hash vem do nome
        local again = Guard.Group.new(N)
        again:protect(12)
        assert.are.same({ 'ped_rel', 12, 'h:LW_GUARDS' }, named(N, 'ped_rel')[3])
        for _, r in ipairs(Guard.RELATIONSHIPS) do
            assert.is_true(r.guards_to <= 2 and r.to_guards <= 2) -- nunca neutro ou hostil
        end
    end)

    it('formação: muda só com o grupo vazio e volta ao padrão quando o último segurança sai', function()
        local N = fake()
        local g = Guard.Group.new(N)
        g:join(10, LEADER_GROUP)
        g:join(11, LEADER_GROUP)
        assert.are.same({ { 'formation', LEADER_GROUP, Guard.GROUP_FORMATION } }, named(N, 'formation'))
        g:leave(10, LEADER_GROUP)
        assert.are.equal(1, #named(N, 'formation')) -- ainda há um segurança
        g:leave(11, LEADER_GROUP)
        assert.are.same({ 'formation', LEADER_GROUP, Guard.GROUP_DEFAULT_FORMATION }, named(N, 'formation')[2])
        assert.are.same({ { 'reset_spacing', LEADER_GROUP } }, named(N, 'reset_spacing'))
        assert.are.same({ { 'remove', 10 }, { 'remove', 11 } }, named(N, 'remove'))
        -- sair de novo não restaura de novo
        g:leave(11, LEADER_GROUP)
        assert.are.equal(2, #named(N, 'formation'))
    end)

    it('grupo com outro membro (de outro recurso): a formação não é tocada nem restaurada', function()
        local N = fake()
        N.members = 1
        local g = Guard.Group.new(N)
        g:join(10, LEADER_GROUP)
        g:leave(10, LEADER_GROUP)
        assert.are.same({}, named(N, 'formation'))
        assert.are.same({}, named(N, 'reset_spacing'))
    end)

    it('posse migrou: o dono novo tira do grupo sem lista local; o líder percebe na varredura e restaura', function()
        local N = fake()
        local leader = Guard.Group.new(N)
        leader:join(10, LEADER_GROUP)
        local new_owner = Guard.Group.new(N) -- outro cliente, lista vazia
        new_owner:leave(10, 99)
        assert.are.same({ { 'remove', 10 } }, named(N, 'remove'))
        assert.is_true(leader:any())
        leader:sweep(LEADER_GROUP)
        assert.is_false(leader:any())
        assert.are.same({ 'formation', LEADER_GROUP, Guard.GROUP_DEFAULT_FORMATION }, named(N, 'formation')[2])
        -- ped que não está em grupo: nada a remover
        new_owner:leave(20, 99)
        assert.are.equal(1, #named(N, 'remove'))
    end)

    it('segurança apagado: a varredura esquece e restaura', function()
        local N = fake()
        local g = Guard.Group.new(N)
        g:join(10, LEADER_GROUP)
        N.exists[10] = false
        g:sweep(LEADER_GROUP)
        assert.is_false(g:any())
        assert.are.equal(1, #named(N, 'reset_spacing'))
    end)
end)

describe('npc.escort_follow: protect_citizenid', function()
    local base = { citizen_id = ME, task_id = TASK, leader_citizen_id = LEADER, follow_citizen_id = LEADER }
    local function with(v)
        local p = {}
        for k, x in pairs(base) do p[k] = x end
        p.protect_citizenid = v
        return p
    end

    it('opcional; quando vem, é um citizenid do Qbox', function()
        assert.is_nil(assert(Payload.escort_follow(with(nil))).protect_citizenid)
        assert.are.equal(GOV, assert(Payload.escort_follow(with(GOV))).protect_citizenid)
        for _, bad in ipairs({ '', 'tem espaço', ('A'):rep(33), 12, {} }) do
            local out, err = Payload.escort_follow(with(bad))
            assert.is_nil(out)
            assert.are.equal('invalid_protect_citizenid', err)
        end
    end)
end)

---------------------------------------------------------------------------
-- Laço da escolta com o segurança a pé (natives falsas)
---------------------------------------------------------------------------
describe('segurança a pé: laço do servidor', function()
    local Escort, Guards, clock, world, state, saved, gov, expressed, captions
    local NAT = { 'Wait', 'GetGameTimer', 'NetworkGetNetworkIdFromEntity', 'GetVehiclePedIsIn', 'GetPedInVehicleSeat',
        'GetPlayerPed', 'DoesEntityExist', 'GetEntityCoords', 'GetAllPeds', 'GetEntityHealth', 'Entity', 'IsPedAPlayer',
        'NetworkGetEntityOwner', 'TriggerClientEvent' }
    local GOV_PED, GOV_SRC = 7000, 5

    setup(function()
        saved = { spawn = package.loaded['server.physical.spawn'], escort = package.loaded['server.physical.escort'],
            guards = package.loaded['server.physical.guards'], nat = {} }
        for _, n in ipairs(NAT) do saved.nat[n] = _G[n] end
        package.loaded['server.physical.spawn'] = {
            exists = function(e) return e ~= nil and world[e] ~= nil end,
            snapshot = function(_, veh)
                local c = world[veh]
                if not c then return nil end
                return { coords = { x = c.x, y = c.y, z = c.z }, heading = 90.0, speed = 0.0 }
            end,
        }
        package.loaded['server.physical.escort'] = nil
        package.loaded['server.physical.guards'] = nil
        Guards = require 'server.physical.guards'
        Escort = require 'server.physical.escort'
        Guards.express = function(net, spec)
            expressed[#expressed + 1] = { net = net, spec = spec }
            return true
        end
        _G.GetGameTimer = function() return clock.now end
        _G.NetworkGetNetworkIdFromEntity = function(e) return e + 500 end
        _G.GetVehiclePedIsIn = function(ped) return state.in_veh[ped] or 0 end
        _G.GetPedInVehicleSeat = function(veh, seat) return seat == -1 and state.driver[veh] or 0 end
        _G.GetPlayerPed = function(src) return src == GOV_SRC and gov.ped or 0 end
        _G.DoesEntityExist = function(e) return world[e] ~= nil end
        _G.GetEntityCoords = function(e) local c = world[e]; return { x = c.x, y = c.y, z = c.z } end
        _G.GetAllPeds = function() return state.peds end
        _G.GetEntityHealth = function() return 200 end
        _G.Entity = function(e)
            state.bags[e] = state.bags[e] or {}
            local bag = state.bags[e]
            return { state = setmetatable({ set = function(_, k, v) bag[k] = v end }, { __index = bag }) }
        end
        _G.IsPedAPlayer = function(p) return state.players[p] ~= nil end
        _G.NetworkGetEntityOwner = function(p) return state.players[p] end
        _G.TriggerClientEvent = function(name, src, data) captions[#captions + 1] = { name = name, src = src, data = data } end
    end)

    teardown(function()
        package.loaded['server.physical.spawn'] = saved.spawn
        package.loaded['server.physical.escort'] = saved.escort
        package.loaded['server.physical.guards'] = saved.guards
        for _, n in ipairs(NAT) do _G[n] = saved.nat[n] end
    end)

    local function car(cid, ent, st, x)
        world[ent] = { x = x, y = 0.0, z = 30.0 }
        world[ent + 1000] = { x = x, y = 0.0, z = 30.0 }
        state.in_veh[ent + 1000] = ent
        state.driver[ent] = ent + 1000
        return { citizen_id = cid, state = st, has_vehicle = true, ped = ent + 1000, veh = ent }
    end

    ---script(tick, drives) roda a cada Wait; drives = intenções publicadas até ali.
    local function harness(entries, script)
        local calls = { drives = {}, events = {}, finish = nil }
        local job = {}
        local C = {
            entry_of = function(cid) return entries[cid] end,
            set_drive = function(_, intent) calls.drives[#calls.drives + 1] = intent end,
            apply_event = function(entry, ev)
                calls.events[#calls.events + 1] = ev
                local r = Fsm.on_event(entry.state, ev)
                entry.state = r.next
                if r.fail and not job.done then job.done = true; calls.finish = { 'failed', r.fail } end
                return r
            end,
            finish = function(_, j, status, detail)
                if j.done then return end
                j.done = true
                calls.finish = { status, detail }
            end,
            stale = function(j) return j.done == true end,
            deadline_passed = function() return false end,
            emit_state = function() end,
            log = function() end,
            get_source = function(cid) return cid == GOV and gov.online and GOV_SRC or nil end,
            name_of = function(cid) return cid == ME and 'Diego Moura' or nil end,
            position_interval_ms = 5000,
        }
        local tick = 0
        _G.Wait = function(ms)
            clock.now = clock.now + ms
            tick = tick + 1
            script(tick, calls.drives)
            if tick > 400 then error('laço não terminou') end
        end
        return C, job, calls
    end

    local function ops(drives)
        local out = {}
        for _, d in ipairs(drives) do out[#out + 1] = d.op end
        return out
    end

    before_each(function()
        clock = { now = 0 }
        world, expressed, captions = {}, {}, {}
        state = { in_veh = {}, driver = {}, peds = {}, bags = {}, players = {} }
        gov = { ped = GOV_PED, online = true }
        world[GOV_PED] = { x = 0.0, y = 0.0, z = 30.0 }
        state.in_veh[GOV_PED] = 2 -- no carro do líder
    end)

    it('governador desce: o segurança desce, fica ao lado (lado 1), avisa a 30 m, alerta a 3 m, volta ao carro quando ele embarca', function()
        local me = car(ME, 1, S.ESCORTING, -12)
        local entries = { [LEADER] = car(LEADER, 2, S.CARRYING, 0), [ME] = me }
        local stranger = 8000
        local C, job, calls = harness(entries, function(tick, drives)
            local last = drives[#drives]
            -- o cliente dono aplica: desce / entra
            if last and last.op == 'exit' then state.in_veh[1001], state.driver[1] = nil, nil end
            if last and last.op == 'enter' then state.in_veh[1001], state.driver[1] = 1, 1001 end
            if tick == 3 then state.in_veh[GOV_PED] = nil; world[GOV_PED] = { x = 5.0, y = 5.0, z = 30.0 } end
            if tick == 10 then world[GOV_PED] = { x = 40.0, y = 0.0, z = 30.0 } end       -- 40 m do segurança
            if tick == 11 then world[GOV_PED] = { x = -10.0, y = 2.0, z = 30.0 } end      -- volta para perto
            if tick == 12 then
                world[stranger] = { x = -10.0, y = 4.0, z = 30.0 }                         -- 2 m do governador
                state.peds = { GOV_PED, 1001, stranger }
                state.players[stranger] = 9
                state.bags[1001] = { ['lw:drive'] = { op = 'bodyguard' } }               -- o próprio segurança não conta
            end
            if tick == 16 then state.in_veh[GOV_PED] = 2 end                                -- embarcou
            if tick == 25 then world[2] = nil end                                           -- líder some
        end)
        Escort.run_escort(C, me, job, assert(Payload.escort_follow({ citizen_id = ME, task_id = TASK,
            leader_citizen_id = LEADER, follow_citizen_id = LEADER, protect_citizenid = GOV })))
        assert.are.same({ 'escort', 'exit', 'bodyguard', 'enter', 'escort' }, ops(calls.drives))
        local bg = calls.drives[3]
        assert.are.same({ GOV_PED + 500, 1 }, { bg.target, bg.side })
        -- aviso: legenda para o governador com o nome do diretório e a boca pela camada de expressão
        assert.are.equal(1, #captions)
        assert.are.same({ 'lw_bridge:talk:say', GOV_SRC }, { captions[1].name, captions[1].src })
        assert.are.equal('Diego Moura: Governador, não se afaste.', captions[1].data.parts[1].text)
        assert.is_true(captions[1].data.expressed)
        local warn, alert = expressed[1], expressed[2]
        assert.are.same({ 1001 + 500, true, 'serio', 'guarda', GOV_SRC }, { warn.net, warn.spec.talking, warn.spec.mood, warn.spec.context, warn.spec.target_src })
        assert.are.same({ 'guard_alert', 9 }, { alert.spec.kind, alert.spec.target_src })
        assert.are.equal(2, #expressed)
        -- de volta ao volante, o fim é o de sempre
        assert.is_nil(me.on_foot)
        assert.are.same({ 'ok', 'leader_gone' }, { calls.finish[1], calls.finish[2] })
    end)

    it('a pé, o comboio não é observado: carro do líder longe por minutos não republica a escolta nem vira escort_lost', function()
        local me = car(ME, 1, S.ESCORTING, -12)
        local entries = { [LEADER] = car(LEADER, 2, S.CARRYING, 0), [ME] = me }
        local jobref
        local C, job, calls = harness(entries, function(tick, drives)
            local last = drives[#drives]
            if last and last.op == 'exit' then state.in_veh[1001], state.driver[1] = nil, nil end
            if tick == 2 then state.in_veh[GOV_PED] = nil; world[GOV_PED] = { x = -20.0, y = 0.0, z = 30.0 } end
            if tick == 8 then
                -- os dois andam juntos e o carro do líder manobra para longe (412 m do carro do segurança)
                world[GOV_PED] = { x = -398.0, y = 0.0, z = 30.0 }
                world[1001] = { x = -400.0, y = 0.0, z = 30.0 }
                world[2] = { x = 400.0, y = 0.0, z = 30.0 }
            end
            if tick == 200 then jobref.done = true end
        end)
        jobref = job
        Escort.run_escort(C, me, job, assert(Payload.escort_follow({ citizen_id = ME, task_id = TASK,
            leader_citizen_id = LEADER, follow_citizen_id = LEADER, protect_citizenid = GOV })))
        assert.is_nil(calls.finish)
        assert.is_true(me.on_foot)
        assert.are.same({ 'escort', 'exit', 'bodyguard' }, ops(calls.drives))
        assert.are.equal(1, calls.drives[3].side)
        assert.are.equal(502, calls.drives[3].door_veh) -- carro do líder (ent 2 + 500 no fake)
        assert.are.equal(GOV, calls.drives[3].gov_cid)
    end)

    it('2º carro: lado 2; sem protect_citizenid o segurança nunca desce', function()
        local front = car(FRONT, 3, S.ESCORTING, -12)
        local me = car(ME, 1, S.ESCORTING, -24)
        local entries = { [LEADER] = car(LEADER, 2, S.CARRYING, 0), [FRONT] = front, [ME] = me }
        local C, job, calls = harness(entries, function(tick, drives)
            local last = drives[#drives]
            if last and last.op == 'exit' then state.in_veh[1001], state.driver[1] = nil, nil end
            if tick == 2 then state.in_veh[GOV_PED] = nil; world[GOV_PED] = { x = -20.0, y = 0.0, z = 30.0 } end
            if tick == 10 then world[2] = nil end
        end)
        Escort.run_escort(C, me, job, assert(Payload.escort_follow({ citizen_id = ME, task_id = TASK,
            leader_citizen_id = LEADER, follow_citizen_id = FRONT, protect_citizenid = GOV })))
        assert.are.equal('bodyguard', calls.drives[3].op)
        assert.are.equal(2, calls.drives[3].side)
        assert.is_nil(calls.drives[3].door_veh) -- só o 1º carro abre a porta

        clock.now = 0
        state.in_veh[1001], state.driver[1] = 1, 1001
        world[2] = { x = 0.0, y = 0.0, z = 30.0 }
        me.state, me.on_foot = S.ESCORTING, nil
        local C2, job2, calls2 = harness(entries, function(tick) if tick == 10 then world[2] = nil end end)
        Escort.run_escort(C2, me, job2, assert(Payload.escort_follow({ citizen_id = ME, task_id = TASK,
            leader_citizen_id = LEADER, follow_citizen_id = FRONT })))
        for _, d in ipairs(calls2.drives) do assert.are.equal('escort', d.op) end
        assert.are.equal('leader_gone', calls2.finish[2])
    end)

    it('formação com 2 SUVs (B1): a de trás fica no lado 2 e não abre a porta; a da frente no lado 1 e abre', function()
        local function run_as(position, others)
            clock.now = 0
            local me = car(ME, 1, S.ESCORTING, -12)
            local entries = { [LEADER] = car(LEADER, 2, S.CARRYING, 0), [ME] = me }
            state.in_veh[GOV_PED] = 2
            local C, job, calls = harness(entries, function(tick, drives)
                local last = drives[#drives]
                if last and last.op == 'exit' then state.in_veh[1001], state.driver[1] = nil, nil end
                if tick == 2 then state.in_veh[GOV_PED] = nil; world[GOV_PED] = { x = -5.0, y = 0.0, z = 30.0 } end
                if tick == 10 then world[2] = nil end
            end)
            C.convoy_of = function() return others end
            Escort.run_escort(C, me, job, assert(Payload.escort_follow({ citizen_id = ME, task_id = TASK,
                leader_citizen_id = LEADER, follow_citizen_id = LEADER, protect_citizenid = GOV, position = position,
                distance_m = 12 })))
            for _, d in ipairs(calls.drives) do if d.op == 'bodyguard' then return d end end
        end
        local front_suv = { convoy = { leader = LEADER, position = 'ahead', protect = true } }
        local police = { convoy = { leader = LEADER, position = 'ahead', protect = false } }
        local rear = run_as('behind', { front_suv, police })
        assert.are.same({ 2 }, { rear.side })
        assert.is_nil(rear.door_veh)
        -- só a viatura à frente (sem segurança): a SUV de trás abre a porta
        local alone = run_as('behind', { police })
        assert.are.same({ 1, 502 }, { alone.side, alone.door_veh })
    end)

    it('a pé, o lado acompanha o comboio (R1 da revisão do #127): a SUV da frente volta e desce, a de trás passa ao lado 2 sem porta', function()
        clock.now = 0
        local me = car(ME, 1, S.ESCORTING, -12)
        local entries = { [LEADER] = car(LEADER, 2, S.CARRYING, 0), [ME] = me }
        state.in_veh[GOV_PED] = 2
        local others = {}
        local C, job, calls = harness(entries, function(tick, drives)
            local last = drives[#drives]
            if last and last.op == 'exit' then state.in_veh[1001], state.driver[1] = nil, nil end
            if tick == 2 then state.in_veh[GOV_PED] = nil; world[GOV_PED] = { x = -5.0, y = 0.0, z = 30.0 } end
            -- a SUV da frente renasce (reagrupamento) e o segurança dela desce na mesma parada
            if tick == 12 then others = { { convoy = { leader = LEADER, position = 'ahead', protect = true } } } end
            if tick == 20 then others = {} end -- e sai de novo: a de trás volta a abrir a porta
            if tick == 30 then world[2] = nil end
        end)
        C.convoy_of = function() return others end
        Escort.run_escort(C, me, job, assert(Payload.escort_follow({ citizen_id = ME, task_id = TASK,
            leader_citizen_id = LEADER, follow_citizen_id = LEADER, protect_citizenid = GOV, position = 'behind',
            distance_m = 12 })))
        local bg = {}
        for _, d in ipairs(calls.drives) do if d.op == 'bodyguard' then bg[#bg + 1] = { d.side, d.door_veh or false } end end
        assert.are.same({ { 1, 502 }, { 2, false }, { 1, 502 } }, bg)
    end)

    it('embarque (revisão do #129, R1): com o carro oficial esperando, o cerco passa para trás e volta depois', function()
        clock.now = 0
        local me = car(ME, 1, S.ESCORTING, -12)
        local entries = { [LEADER] = car(LEADER, 2, S.CARRYING, 0), [ME] = me }
        state.in_veh[GOV_PED] = 2
        local C, job, calls = harness(entries, function(tick, drives)
            local last = drives[#drives]
            if last and last.op == 'exit' then state.in_veh[1001], state.driver[1] = nil, nil end
            if tick == 2 then state.in_veh[GOV_PED] = nil; world[GOV_PED] = { x = -20.0, y = 0.0, z = 30.0 } end
            if tick == 12 then state.bags[2] = { ['lw:waiting'] = { citizenid = GOV } } end
            if tick == 20 then state.bags[2] = {} end
            if tick == 30 then world[2] = nil end
        end)
        C.convoy_of = function() return {} end
        Escort.run_escort(C, me, job, assert(Payload.escort_follow({ citizen_id = ME, task_id = TASK,
            leader_citizen_id = LEADER, follow_citizen_id = LEADER, protect_citizenid = GOV, position = 'behind',
            distance_m = 12 })))
        local bg = {}
        for _, d in ipairs(calls.drives) do if d.op == 'bodyguard' then bg[#bg + 1] = d.boarding == true end end
        assert.are.same({ false, true, false }, bg)
    end)

    it('ocupante que ficou para trás (revisão do #129, R2): sai andando já, sem lw:seat, e não segura a partida', function()
        local spawn = package.loaded['server.physical.spawn']
        local sent = {}
        spawn.set_drive = function(ped, _, intent) sent[ped] = intent end
        local me = car(ME, 1, S.ESCORTING, -12)
        world[1101] = { x = -12.0, y = 2.0, z = 30.0 }
        world[1102] = { x = -14.0, y = 2.0, z = 30.0 }
        state.in_veh[1101] = 1
        me.crew = { { ped = 1101, seat = 1 }, { ped = 1102, seat = 2 } }
        state.bags[1102] = { ['lw:seat'] = { veh = 501, seat = 2 } }
        assert.is_false(Guards.crew_seated(me))
        Guards.leave_behind(me)
        assert.is_nil(me.crew[1].left)
        assert.is_true(me.crew[2].left)
        assert.are.equal('wander_foot', sent[1102].op)
        assert.is_nil(sent[1101])
        assert.is_nil(state.bags[1102]['lw:seat'])
        assert.is_true(Guards.crew_seated(me)) -- não segura mais a partida
        -- e não recebe mais as intenções do cerco
        Guards.crew_drive(me, function() return { op = 'bodyguard' } end)
        assert.are.equal('wander_foot', sent[1102].op)
        assert.are.equal('bodyguard', sent[1101].op)
        spawn.set_drive = nil
    end)

    it('plano B só fora da vista e longe de todos (R3): com alguém perto, adia; livre, senta', function()
        local me = car(ME, 1, S.ESCORTING, -12)
        me.on_foot = true
        state.in_veh[1001], state.driver[1] = nil, nil
        world[1001] = { x = -14.0, y = 0.0, z = 30.0 }
        state.in_veh[GOV_PED] = 2 -- o governador embarcou: o segurança volta ao carro
        local entries = { [LEADER] = car(LEADER, 2, S.CARRYING, 0), [ME] = me }
        local near, seat_at = true, nil
        local jobref
        local C, job = harness(entries, function(tick)
            if not seat_at and state.bags[1001] and state.bags[1001]['lw:seat'] then seat_at = clock.now end
            if tick == 30 then near = false end
            if tick == 45 then jobref.done = true end
        end)
        jobref = job
        C.nobody_near = function() return not near end
        C.visible_to_someone = function() return false end
        Escort.run_escort(C, me, job, assert(Payload.escort_follow({ citizen_id = ME, task_id = TASK,
            leader_citizen_id = LEADER, follow_citizen_id = LEADER, protect_citizenid = GOV })))
        -- aos 20 s alguém estava perto: nada de lw:seat; liberado aos 30 s, senta em até SEAT_RETRY_MS
        assert.is_not_nil(seat_at)
        assert.is_true(seat_at >= 30000)
        assert.is_true(seat_at <= 30000 + Guard.SEAT_RETRY_MS + 1000)
    end)

    it('escolta renovada com o segurança a pé: não republica o comboio, volta ao lado do governador', function()
        local me = car(ME, 1, S.ESCORTING, -12)
        me.on_foot = true
        state.in_veh[GOV_PED] = nil
        world[GOV_PED] = { x = -14.0, y = 0.0, z = 30.0 }
        local entries = { [LEADER] = car(LEADER, 2, S.CARRYING, 0), [ME] = me }
        state.in_veh[1001], state.driver[1] = nil, nil
        local jobref
        local C, job, calls = harness(entries, function(tick) if tick == 4 then jobref.done = true end end)
        jobref = job
        Escort.run_escort(C, me, job, assert(Payload.escort_follow({ citizen_id = ME, task_id = TASK,
            leader_citizen_id = LEADER, follow_citizen_id = LEADER, protect_citizenid = GOV })))
        assert.are.same({ 'bodyguard' }, ops(calls.drives))
    end)
end)

describe('segurança a pé: governador sentado não volta ao grupo (porta do carro oficial)', function()
    it('follow_plan: jogador local sentado/entrando = hold; a pé = offset (nunca group); remoto = offset', function()
        assert.are.equal('hold', Guard.follow_plan(true, 1, true).mode)
        assert.are.equal('offset', Guard.follow_plan(true, 1, false).mode)
        assert.are.equal('offset', Guard.follow_plan(true, 1).mode)
        assert.are.equal('offset', Guard.follow_plan(false, 2, true).mode)
    end)
end)
