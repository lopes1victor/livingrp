-- Briga no mundo (capacidade confront; ADR 0013 §7 e §11, AGR-TB1 a AGR-TB8): contrato, FSM, payload,
-- juiz, cliente dono (lw:combat), laço do servidor com natives falsas e player.health_state.
local Fsm = require 'modules.physical.fsm'
local Confront = require 'modules.physical.confront'
local Combat = require 'modules.physical.combat'
local DownState = require 'modules.physical.downstate'
local validate = require 'modules.validate'
local S = Fsm.S

local NPC = 'aaaaaaaa-bbbb-4ccc-8ddd-000000000101'
local WIT = 'aaaaaaaa-bbbb-4ccc-8ddd-000000000202'
local TASK = 'cccccccc-bbbb-4ccc-8ddd-eeeeeeeeeeee'
local SCENE = 'dddddddd-bbbb-4ccc-8ddd-eeeeeeeeeeee'
local CODES = Confront.parse_speech_codes('')

local NONE = {}
local function payload(over)
    local p = {
        citizen_id = NPC, task_id = TASK, scene_id = SCENE, target = { citizenid = 'ABC123' },
        step = 'brawl', weapon = 'none', stop_hp = 130, max_distance_m = 30, timeout_s = 60,
    }
    for k, v in pairs(over or {}) do
        if v == NONE then p[k] = nil else p[k] = v end
    end
    return p
end

local function read(f)
    local fh = assert(io.open(f, 'r'))
    local s = fh:read('a')
    fh:close()
    return s
end

describe('confront: contrato e FSM', function()
    it('npc.confront é tipo de comando conhecido', function()
        assert.is_true(validate.COMMAND_TYPES['npc.confront'])
    end)

    it('aceito nos estados utilizáveis; sem entidade -> not_materialized; FAILED -> invalid_state', function()
        for _, st in ipairs({ S.STOPPED, S.DRIVING, S.WAITING, S.ESCORTING, S.STOPPING, S.CONFRONTING }) do
            local d = Fsm.on_command(st, 'npc.confront')
            assert.are.same({ true, true, S.CONFRONTING }, { d.accept, d.supersede, d.next_state }, st)
        end
        assert.are.equal('not_materialized', Fsm.on_command(S.IDLE, 'npc.confront').detail)
        for _, st in ipairs({ S.FAILED, S.SPAWNING, S.DESPAWNING }) do
            assert.are.equal('invalid_state', Fsm.on_command(st, 'npc.confront').detail, st)
        end
    end)

    it('a briga é a pé: tem entidade, não é direção; confront_done para; morte e apagar como sempre', function()
        assert.is_true(Fsm.has_entity(S.CONFRONTING))
        assert.is_false(Fsm.is_moving(S.CONFRONTING))
        assert.are.equal(S.STOPPED, Fsm.on_event(S.CONFRONTING, 'confront_done').next)
        assert.is_nil(Fsm.on_event(S.CONFRONTING, 'confront_done').emit)
        assert.are.equal(S.DRIVING, Fsm.on_event(S.DRIVING, 'confront_done').next)
        local k = Fsm.on_event(S.CONFRONTING, 'ped_dead', 'ped_dead')
        assert.are.same({ S.FAILED, 'ped_dead', 'ped_dead' }, { k.next, k.emit, k.fail })
        assert.are.equal(S.DESPAWNING, Fsm.on_command(S.CONFRONTING, 'npc.dematerialize').next_state)
        assert.are.equal(S.STOPPED, Fsm.on_event(S.CONFRONTING, 'deadline').next)
    end)
end)

describe('confront: payload (AGR-TB8)', function()
    it('normaliza; o freio só vale na briga', function()
        local p = assert(Confront.validate(payload({ citizen_id = NPC:upper(), bark = { text = 'Sai daqui!', speech = 'GENERIC_INSULT_HIGH' } }), { speech_codes = CODES }))
        assert.are.same({ NPC, 'ABC123', 'brawl', 130, 30.0, 60 }, { p.citizen_id, p.target_citizenid, p.step, p.stop_hp, p.max_distance_m, p.timeout_s })
        assert.are.same({ text = 'Sai daqui!', speech = 'GENERIC_INSULT_HIGH' }, p.bark)
        local v = assert(Confront.validate(payload({ step = 'verbal' }), { speech_codes = CODES }))
        assert.are.equal(0, v.stop_hp)
    end)

    it('bark com 200 caracteres, com marcação, com quebra de linha ou fala fora da lista -> invalid_payload', function()
        local bad = {
            { text = string.rep('a', 200), speech = 'GENERIC_INSULT_MED' },
            { text = '<b>sai</b>', speech = 'GENERIC_INSULT_MED' },
            { text = '~r~sai daqui', speech = 'GENERIC_INSULT_MED' },
            { text = 'sai\ndaqui', speech = 'GENERIC_INSULT_MED' },
            { text = 'sai', speech = 'GENERIC_SHOOT' },
            { text = '', speech = 'GENERIC_INSULT_MED' },
            'sai daqui',
        }
        for i, b in ipairs(bad) do
            local out, err = Confront.validate(payload({ bark = b }), { speech_codes = CODES })
            assert.is_nil(out, i)
            assert.are.equal('invalid_payload', err, i)
        end
        assert.truthy(Confront.validate(payload({ bark = { text = string.rep('a', 120), speech = 'GENERIC_INSULT_MED' } }), { speech_codes = CODES }))
    end)

    it('campos fora do formato', function()
        local cases = {
            { { citizen_id = 'nope' }, 'invalid_citizen_id' },
            { { task_id = 't' }, 'invalid_task_id' },
            { { scene_id = 'x' }, 'invalid_payload' },
            { { target = { citizenid = 'bad id' } }, 'invalid_payload' },
            { { target = NONE }, 'invalid_payload' },
            { { step = 'weapon' }, 'invalid_payload' },
            { { weapon = 'knife' }, 'invalid_payload' },
            { { stop_hp = -1 }, 'invalid_payload' },
            { { stop_hp = 130.5 }, 'invalid_payload' },
            { { max_distance_m = 0 }, 'invalid_payload' },
            { { max_distance_m = 0 / 0 }, 'invalid_payload' },
            { { timeout_s = 0 }, 'invalid_payload' },
            { { timeout_s = 3601 }, 'invalid_payload' },
        }
        for _, c in ipairs(cases) do
            local out, err = Confront.validate(payload(c[1]), { speech_codes = CODES })
            assert.is_nil(out)
            assert.are.equal(c[2], err)
        end
    end)

    it('lista de falas pela convar; vazia ou inválida volta ao padrão', function()
        assert.are.same({ GENERIC_CURSE_HIGH = true }, Confront.parse_speech_codes('GENERIC_CURSE_HIGH, lixo;'))
        assert.are.same({ GENERIC_INSULT_MED = true, GENERIC_INSULT_HIGH = true }, Confront.parse_speech_codes('a,b'))
    end)
end)

describe('confront: juiz, golpes e freio dos eventos', function()
    local brawl = assert(Confront.validate(payload(), { speech_codes = CODES }))
    local nobrake = assert(Confront.validate(payload({ stop_hp = 0 }), { speech_codes = CODES }))

    local function obs(t) t.now_ms = t.now_ms or 1000; t.dist = t.dist or 2.0; return t end

    it('AGR-TB2: a 140 nada; a 125 target_floor; armadura não conta; isDead target_down', function()
        assert.is_nil(Confront.judge(obs({ health = 200 }), brawl, 0))
        assert.is_nil(Confront.judge(obs({ health = 140 }), brawl, 0))
        assert.are.equal('target_floor', Confront.judge(obs({ health = 125 }), brawl, 0))
        assert.is_nil(Confront.judge(obs({ health = 190 }), brawl, 0)) -- 200 com armadura 50 levando 60
        assert.are.equal('target_down', Confront.judge(obs({ health = 190, dead = true }), brawl, 0))
    end)

    it('sem freio (stop_hp 0) só isDead para', function()
        assert.is_nil(Confront.judge(obs({ health = 50 }), nobrake, 0))
        assert.are.equal('target_down', Confront.judge(obs({ health = 50, dead = true }), nobrake, 0))
    end)

    it('NPC machucado, alvo longe ou sumido, fim do tempo', function()
        assert.are.equal('npc_hurt', Confront.judge(obs({ health = 200, npc_health = 110 }), brawl, 0))
        assert.are.equal('target_left', Confront.judge(obs({ health = 200, dist = 31 }), brawl, 0))
        assert.are.equal('target_left', Confront.judge({ now_ms = 1000 }, brawl, 0))
        assert.are.equal('done', Confront.judge(obs({ health = 200, now_ms = 60000 }), brawl, 0))
    end)

    it('golpes: somam por lado, no máximo 3 por relato, o primeiro fica', function()
        local t = Confront.tally()
        t:hit('target', 1)
        t:hit('npc', 10)
        t:hit('other', 1)
        assert.are.same({ 3, 1, 'target' }, { t.dealt, t.taken, t.first })
    end)

    it('npc.combat: no máximo um por tipo a cada 2 s', function()
        local g = Confront.combat_gate()
        assert.is_true(g:allow('hit_dealt', 0))
        assert.is_false(g:allow('hit_dealt', 1999))
        assert.is_true(g:allow('hit_taken', 1999))
        assert.is_true(g:allow('hit_dealt', 2000))
        assert.is_false(g:allow('weird', 5000))
    end)

    it('weapon_code: unarmed ou h<hash sem sinal>', function()
        assert.are.equal('unarmed', Confront.weapon_code(42, 42))
        assert.are.equal('unarmed', Confront.weapon_code(nil, 42))
        assert.are.equal('h453432689', Confront.weapon_code(453432689, 42))
        assert.are.equal('h4294967295', Confront.weapon_code(-1, 42))
    end)
end)

---------------------------------------------------------------------------
-- Cliente dono do ped (modules/physical/combat.lua) com natives falsas
---------------------------------------------------------------------------
local function fake_natives(world)
    local calls = {}
    local N = setmetatable({}, {
        __index = function(_, name)
            return function(...)
                calls[#calls + 1] = { name, ... }
                if name == 'AddRelationshipGroup' then return true, 777 end
                if name == 'GetHashKey' then return #(...) * 1000 end
                if name == 'GetPedRelationshipGroupHash' then return world.group[(...)] end
                if name == 'SetPedRelationshipGroupHash' then
                    local ped, g = ...
                    world.group[ped] = g
                end
                if name == 'DoesEntityExist' then return world.pos[(...)] ~= nil end
                if name == 'GetEntityCoords' then return world.pos[(...)] end
                if name == 'HasAnimDictLoaded' then return true end
                if name == 'IsPedMale' then return true end
                if name == 'GetBestPedWeapon' then return world.weapon end
                if name == 'GetAmmoInPedWeapon' then return world.ammo end
                return nil
            end
        end,
    })
    local function count(name, ...)
        local want = { ... }
        local n = 0
        for _, c in ipairs(calls) do
            if c[1] == name then
                local ok = true
                for i, w in ipairs(want) do
                    if c[i + 1] ~= w then ok = false end
                end
                if ok then n = n + 1 end
            end
        end
        return n
    end
    return N, calls, count
end

describe('confront: cliente dono (lw:combat)', function()
    local NPED, TPED, NET = 11, 22, 511
    local world
    local bag = { scene_id = SCENE, step = 'brawl', target_net = 522, stop_hp = 130, rev = 1 }

    before_each(function()
        world = { pos = { [NPED] = { x = 0, y = 0, z = 30 }, [TPED] = { x = 1, y = 0, z = 30 } }, group = { [NPED] = 4242 } }
    end)

    it('AGR-TB1: a briga sai uma vez por revisão (armas só do NPC, atributos 5/46/58, TaskCombatPed 0/16)', function()
        local N, _, count = fake_natives(world)
        local a = Combat.applier(N)
        for _ = 1, 3 do a:tick(NET, NPED, TPED, bag) end
        assert.are.equal(1, count('RemoveAllPedWeapons', NPED))
        assert.are.equal(0, count('RemoveAllPedWeapons', TPED))
        for _, attr in ipairs({ 5, 46, 58 }) do assert.are.equal(1, count('SetPedCombatAttributes', NPED, attr, true)) end
        assert.are.equal(1, count('TaskCombatPed', NPED, TPED, 0, 16))
        assert.are.equal(777, world.group[NPED])
        -- degrau novo (rev 2): aplica de novo
        a:tick(NET, NPED, TPED, { scene_id = SCENE, step = 'brawl', target_net = 522, stop_hp = 130, rev = 2 })
        assert.are.equal(2, count('TaskCombatPed', NPED, TPED, 0, 16))
    end)

    it('AGR-TB2: no fim, ClearPedTasks e o grupo de antes', function()
        local N, _, count = fake_natives(world)
        local a = Combat.applier(N)
        a:tick(NET, NPED, TPED, bag)
        a:release(NET, NPED, true)
        assert.are.equal(1, count('ClearPedTasks', NPED))
        assert.are.equal(4242, world.group[NPED])
        assert.are.equal(1, count('SetPedCombatAttributes', NPED, 5, false))
    end)

    it('AGR-TB3: a posse migra no meio da briga; o novo dono reaplica e restaura sem o grupo guardado', function()
        local N1, _, count1 = fake_natives(world)
        local N2, _, count2 = fake_natives(world)
        local old, new = Combat.applier(N1), Combat.applier(N2)
        old:tick(NET, NPED, TPED, bag)
        old:lost(NET) -- o cliente antigo perdeu a posse
        new:tick(NET, NPED, TPED, bag)
        new:tick(NET, NPED, TPED, bag)
        assert.are.equal(1, count1('TaskCombatPed', NPED, TPED, 0, 16))
        assert.are.equal(1, count2('TaskCombatPed', NPED, TPED, 0, 16))
        new:release(NET, NPED, true)
        assert.are.equal(1, count2('ClearPedTasks', NPED))
        assert.are.equal(#'CIVMALE' * 1000, world.group[NPED]) -- civil padrão
        -- quem não é dono não mexe no ped
        old:release(NET, NPED, false)
        assert.are.equal(0, count1('ClearPedTasks', NPED))
    end)

    it('R1 (#133): com o lw:drive de outro comando já gravado, a limpeza não apaga a tarefa nova', function()
        local N, _, count = fake_natives(world)
        local a = Combat.applier(N)
        a:tick(NET, NPED, TPED, bag)
        a:release(NET, NPED, true, 'dematerialize')
        assert.are.equal(0, count('ClearPedTasks', NPED))
        assert.are.equal(4242, world.group[NPED]) -- o grupo e os atributos voltam mesmo assim
        assert.are.equal(1, count('SetPedCombatAttributes', NPED, 5, false))
        a:tick(NET, NPED, TPED, { scene_id = SCENE, step = 'brawl', target_net = 522, stop_hp = 130, rev = 2 })
        a:release(NET, NPED, true, 'confront')
        assert.are.equal(1, count('ClearPedTasks', NPED))
    end)

    it('R7 (#133): no fim da briga, a fuga volta e a arma principal do ped é devolvida', function()
        world.weapon, world.ammo = 453432689, 48
        local N, _, count = fake_natives(world)
        local a = Combat.applier(N)
        a:tick(NET, NPED, TPED, bag)
        world.weapon = #'WEAPON_UNARMED' * 1000 -- o start tirou a arma
        a:tick(NET, NPED, TPED, { scene_id = SCENE, step = 'brawl', target_net = 522, stop_hp = 130, rev = 2 })
        assert.is_true(count('SetPedFleeAttributes', NPED, 0, false) >= 1)
        a:release(NET, NPED, true)
        assert.are.equal(1, count('SetPedFleeAttributes', NPED, 0, true))
        assert.are.equal(1, count('GiveWeaponToPed', NPED, 453432689, 48, false, false))
        -- ped sem arma: nada é dado
        world.weapon = #'WEAPON_UNARMED' * 1000
        local N2, _, count2 = fake_natives(world)
        local b = Combat.applier(N2)
        b:tick(NET, NPED, TPED, bag)
        b:release(NET, NPED, true)
        assert.are.equal(0, count2('GiveWeaponToPed'))
    end)

    it('AGR-TB3: valor de state bag que não é do formato do servidor é ignorado', function()
        assert.is_false(Combat.valid_bag({ scene_id = SCENE, step = 'kill', target_net = 1, stop_hp = 0, rev = 1 }))
        assert.is_false(Combat.valid_bag({ scene_id = SCENE, step = 'brawl', target_net = 'x', stop_hp = 0, rev = 1 }))
        assert.is_false(Combat.valid_bag('brawl'))
        assert.is_true(Combat.valid_bag(bag))
    end)

    it('empurrão: aproxima, empurra uma vez quando chega perto', function()
        local N, _, count = fake_natives(world)
        local a = Combat.applier(N)
        local st = { scene_id = SCENE, step = 'shove', target_net = 522, stop_hp = 0, rev = 1, speech = 'GENERIC_INSULT_MED' }
        world.pos[TPED] = { x = 5, y = 0, z = 30 }
        assert.is_nil(a:tick(NET, NPED, TPED, st))
        assert.are.equal(1, count('TaskGoToEntity', NPED, TPED))
        assert.is_nil(a:tick(NET, NPED, TPED, st)) -- longe
        world.pos[TPED] = { x = 1, y = 0, z = 30 }
        assert.are.equal('shoved', a:tick(NET, NPED, TPED, st))
        assert.is_nil(a:tick(NET, NPED, TPED, st))
        assert.are.equal(0, count('RemoveAllPedWeapons'))
    end)

    it('fala: vira, fala e gesticula', function()
        local N, _, count = fake_natives(world)
        local a = Combat.applier(N)
        local st = { scene_id = SCENE, step = 'verbal', target_net = 522, stop_hp = 0, rev = 1, speech = 'GENERIC_INSULT_HIGH' }
        a:tick(NET, NPED, TPED, st)
        a:tick(NET, NPED, TPED, st)
        assert.are.equal(1, count('TaskTurnPedToFaceEntity', NPED, TPED))
        assert.are.equal(1, count('PlayPedAmbientSpeechNative', NPED, 'GENERIC_INSULT_HIGH'))
        assert.are.equal(1, count('TaskPlayAnim', NPED))
        assert.are.equal(0, count('TaskCombatPed'))
    end)
end)

---------------------------------------------------------------------------
-- Servidor (server/physical/confront.lua) com natives e Spawn falsos
---------------------------------------------------------------------------
describe('confront: servidor', function()
    local Server, saved, clock, world, health, owner, states, in_veh, dead, convars, resources
    local emitted, timeouts, client_events, handlers, los, entries, intents, kvp
    local threads, in_thread, buckets, players, dstate, hold
    local NPED, TPED, WPED, OTHER_PED = 1001, 2001, 3001, 4001
    local NET = NPED + 500
    local GLOBALS = {
        'GetConvar', 'GetEntityCoords', 'NetworkGetNetworkIdFromEntity', 'NetworkGetEntityFromNetworkId', 'Entity',
        'GetPlayerPed', 'DoesEntityExist', 'GetEntityHealth', 'Player', 'GetVehiclePedIsIn', 'GetPlayerRoutingBucket',
        'NetworkGetEntityOwner', 'SetTimeout', 'TriggerClientEvent', 'GetSelectedPedWeapon', 'GetGameTimer', 'Wait',
        'GetHashKey', 'GetResourceState', 'AddStateBagChangeHandler', 'RegisterNetEvent', 'AddEventHandler',
        'CreateThread', 'GetPlayerFromStateBagName', 'GetPlayers',
    }

    setup(function()
        saved = { spawn = package.loaded['server.physical.spawn'], mod = package.loaded['server.physical.confront'], g = {} }
        for _, k in ipairs(GLOBALS) do saved.g[k] = _G[k] end
        package.loaded['server.physical.spawn'] = { exists = function(e) return e ~= nil and world[e] ~= nil end }
        package.loaded['server.physical.confront'] = nil
        Server = require 'server.physical.confront'
        _G.GetConvar = function(k, d) return convars[k] or d end
        _G.GetEntityCoords = function(e) return world[e] end
        _G.NetworkGetNetworkIdFromEntity = function(e) return e + 500 end
        _G.NetworkGetEntityFromNetworkId = function(n) return n - 500 end
        _G.Entity = function(e)
            local st = setmetatable({}, { __index = function(_, k)
                if k == 'set' then
                    return function(_, key, v) states[e] = states[e] or {}; states[e][key] = v end
                end
                return states[e] and states[e][k]
            end })
            return { state = st }
        end
        _G.GetPlayerPed = function(src) return src == 7 and TPED or 0 end
        _G.DoesEntityExist = function(e) return world[e] ~= nil end
        _G.GetEntityHealth = function(e) return health[e] or 200 end
        _G.Player = function(src) return { state = { isDead = dead[src] == true, ['qbx_medical:deathState'] = dstate[src] } } end
        _G.GetVehiclePedIsIn = function(ped) return in_veh[ped] or 0 end
        _G.GetPlayerRoutingBucket = function(src) return buckets[src] or 0 end
        _G.NetworkGetEntityOwner = function(e) return owner[e] or 7 end
        _G.SetTimeout = function(_, fn) timeouts[#timeouts + 1] = fn end
        _G.TriggerClientEvent = function(...) client_events[#client_events + 1] = { ... } end
        _G.GetSelectedPedWeapon = function() return #'WEAPON_UNARMED' * 1000 end
        _G.GetGameTimer = function() return clock.now end
        _G.GetHashKey = function(s) return #s * 1000 end
        _G.GetResourceState = function(r) return resources[r] or 'missing' end
        _G.AddStateBagChangeHandler = function(key, _, fn) handlers[key] = fn end
        _G.RegisterNetEvent = function(name, fn) handlers[name] = fn end
        _G.AddEventHandler = function(name, fn) handlers[name] = fn end
        _G.CreateThread = function(fn) threads[#threads + 1] = fn end
        _G.GetPlayers = function() return players end
        _G.GetPlayerFromStateBagName = function(b) return tonumber(b:match('^player:(%d+)$')) or 0 end
    end)

    teardown(function()
        package.loaded['server.physical.spawn'] = saved.spawn
        package.loaded['server.physical.confront'] = saved.mod
        for _, k in ipairs(GLOBALS) do _G[k] = saved.g[k] end
    end)

    local entry
    before_each(function()
        clock = { now = 100000 }
        world = { [NPED] = { x = 0, y = 0, z = 30 }, [TPED] = { x = 1.5, y = 0, z = 30 } }
        health, owner, states, in_veh, dead = {}, { [NPED] = 7 }, {}, {}, {}
        convars, resources = {}, { qbx_ambulancejob = 'started' }
        emitted, timeouts, client_events, handlers, los, intents = {}, {}, {}, {}, {}, {}
        kvp = {}
        threads, in_thread, buckets, players, dstate, hold = {}, false, {}, {}, {}, false
        entry = { citizen_id = NPC, state = S.CONFRONTING, ped = NPED, bucket = 0 }
        entries = { [NPC] = entry }
        Server.start({
            emit = function(t, p) emitted[#emitted + 1] = { type = t, payload = p } end,
            log = function() end,
            store = { get = function(k) return kvp[k] end, set = function(k, v) kvp[k] = v end },
            get_citizenid = function(src) return src == 7 and 'ABC123' or nil end,
        })
        threads = {} -- o laço do flush de start não roda nos testes
    end)

    ---As threads criadas (testemunhas) rodam no próximo Wait, fora do laço do juiz.
    local function drain_threads()
        if hold then return end -- a thread ainda roda (procura lenta)
        local q = threads
        threads = {}
        in_thread = true
        for _, fn in ipairs(q) do fn() end
        in_thread = false
    end

    local function of_type(t)
        local out = {}
        for _, e in ipairs(emitted) do
            if e.type == t then out[#out + 1] = e.payload end
        end
        return out
    end

    local function harness(script)
        local calls = { events = {} }
        local job = { cmd = {} }
        local C = {
            get_source = function(cid) return cid == 'ABC123' and GetPlayerPed(7) ~= 0 and 7 or nil end,
            entries = function() return entries end,
            client_call = function(_, _, _, obs_net) return los[obs_net] end,
            set_drive = function(_, intent) intents[#intents + 1] = intent end,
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
            log = function() end,
        }
        local tick = 0
        _G.Wait = function(ms)
            clock.now = clock.now + ms
            drain_threads()
            tick = tick + 1
            script(tick, job)
            if tick > 20000 then error('laço não terminou') end
        end
        return C, job, calls
    end

    local function run(over, script)
        local p = assert(Server.validate(payload(over)))
        local C, job, calls = harness(script or function() end)
        local src = assert(Server.precheck(C, entry, p))
        p.target_src = src
        local t0 = clock.now
        Server.run(C, entry, job, p)
        calls.elapsed = clock.now - t0
        return calls, p, C
    end

    it('AGR-TB1: NPC num veículo -> in_vehicle; alvo offline -> target_not_found; longe -> too_far', function()
        local C = harness(function() end)
        local p = assert(Server.validate(payload()))
        in_veh[NPED] = 55
        assert.are.same({ nil, 'in_vehicle' }, { Server.precheck(C, entry, p) })
        in_veh[NPED] = nil
        world[TPED] = { x = 100, y = 0, z = 30 }
        assert.are.same({ nil, 'too_far' }, { Server.precheck(C, entry, p) })
        world[TPED] = nil
        assert.are.same({ nil, 'target_not_found' }, { Server.precheck(C, entry, p) })
        world[TPED] = { x = 1, y = 0, z = 30 }
        assert.are.equal(7, Server.precheck(C, entry, p))
    end)

    it('AGR-TB1: brawl válido grava lw:combat (servidor) e o lw:drive confront', function()
        local seen
        local calls = run({ timeout_s = 2 }, function(tick)
            if tick == 1 then seen = states[NPED]['lw:combat'] end
        end)
        assert.are.same({ scene_id = SCENE, step = 'brawl', target_net = TPED + 500, stop_hp = 130, rev = 1 }, seen)
        assert.are.equal('confront', intents[1].op)
        assert.are.same({ 'ok', 'done' }, { calls.finish[1], calls.finish[3].outcome })
        assert.is_nil(states[NPED]['lw:combat']) -- limpo no fim
        assert.are.equal(S.STOPPED, entry.state)
    end)

    it('AGR-TB2: a vida cai para 140 (segue) e para 125 -> ok target_floor e lw:combat limpo', function()
        local calls = run({}, function(tick)
            if tick == 2 then health[TPED] = 140 end
            if tick == 8 then health[TPED] = 125 end
        end)
        assert.are.same({ 'ok', nil }, { calls.finish[1], calls.finish[2] })
        local d = calls.finish[3]
        assert.are.same({ 'target_floor', 0, 0 }, { d.outcome, d.hits_dealt, d.hits_taken })
        assert.is_nil(d.first_hit_by)
        assert.are.equal(200, d.npc_health)
        assert.are.equal(2000, calls.elapsed) -- não parou a 140
        assert.is_nil(states[NPED]['lw:combat'])
        assert.are.same({ 'confront_done' }, calls.events)
        assert.are.equal('disengaged', of_type('npc.combat')[1].kind)
    end)

    it('AGR-TB2: armadura (vida em 190) não para; isDead -> target_down; sem freio só isDead', function()
        health[TPED] = 190
        local calls = run({ timeout_s = 10 }, function() end)
        assert.are.equal('done', calls.finish[3].outcome)
        assert.are.equal(10000, calls.elapsed)

        calls = run({}, function(tick) if tick == 3 then dead[7] = true end end)
        assert.are.equal('target_down', calls.finish[3].outcome)
        local ev = of_type('npc.combat')
        assert.are.same({ 'target_down', 'other' }, { ev[#ev].kind, ev[#ev].by })

        dead[7] = nil
        health[TPED] = 50
        calls = run({ stop_hp = 0 }, function(tick) if tick == 12 then dead[7] = true end end)
        assert.are.equal('target_down', calls.finish[3].outcome)
        assert.are.equal(3000, calls.elapsed)
    end)

    it('golpes relatados: o lado certo conta, o ritmo e o remetente são conferidos', function()
        local calls = run({}, function(tick)
            if tick == 2 then
                Server.on_hit(7, NET, 'npc')    -- o jogador levou um soco do NPC
                Server.on_hit(7, NET, 'npc')    -- mesmo relato em seguida: ignorado (750 ms)
                Server.on_hit(9, NET, 'npc')    -- outro jogador: ignorado
                Server.on_hit(7, NET, 'kick')   -- lado inválido
            end
            if tick == 6 then Server.on_hit(7, NET, 'target') end -- o jogador revidou
            if tick == 9 then dead[7] = true end
        end)
        local d = calls.finish[3]
        assert.are.same({ 'target_down', 1, 1, 'npc' }, { d.outcome, d.hits_dealt, d.hits_taken, d.first_hit_by })
        local kinds = {}
        for _, e in ipairs(of_type('npc.combat')) do kinds[#kinds + 1] = e.kind .. ':' .. e.by .. ':' .. e.weapon_code end
        assert.are.same({ 'hit_dealt:npc:unarmed', 'hit_taken:target:unarmed', 'target_down:npc:unarmed' }, kinds)
        for _, e in ipairs(of_type('npc.combat')) do
            assert.are.same({ NPC, TASK, SCENE }, { e.citizen_id, e.task_id, e.scene_id })
            assert.truthy(e.at:match('^%d%d%d%d%-%d%d%-%d%dT%d%d:%d%d:%d%dZ$'))
        end
    end)

    it('empurrão: só o dono do ped e colado no alvo; conta como golpe e o jogador cai no cliente dele', function()
        local calls = run({ step = 'shove', timeout_s = 20 }, function(tick)
            if tick == 2 then Server.on_shoved(9, NET) end -- não é o dono
            if tick == 3 then
                world[TPED] = { x = 10, y = 0, z = 30 }
                Server.on_shoved(7, NET) -- longe
                world[TPED] = { x = 1, y = 0, z = 30 }
            end
            if tick == 4 then Server.on_shoved(7, NET) end
            if tick == 5 then Server.on_hit(7, NET, 'npc') end -- golpe do NPC só conta na briga
        end)
        local d = calls.finish[3]
        assert.are.same({ 'done', 1, 0, 'npc' }, { d.outcome, d.hits_dealt, d.hits_taken, d.first_hit_by })
        assert.are.same({ 'lw_bridge:confront:ragdoll', 7, NET }, client_events[1])
        assert.are.equal(1, #client_events)
        assert.are.equal(2500, calls.elapsed) -- 1 s até o empurrão + 1,5 s para cair
    end)

    it('fala: ~4 s, com o bark no lw:combat; sem golpe', function()
        local seen
        local calls = run({ step = 'verbal', bark = { text = 'Tá olhando o quê?', speech = 'GENERIC_INSULT_MED' } }, function(tick)
            if tick == 1 then seen = states[NPED]['lw:combat'] end
        end)
        assert.are.same({ 'Tá olhando o quê?', 'GENERIC_INSULT_MED', 0 }, { seen.bark, seen.speech, seen.stop_hp })
        assert.are.same({ 'done', 0, 0 }, { calls.finish[3].outcome, calls.finish[3].hits_dealt, calls.finish[3].hits_taken })
        assert.are.equal(4000, calls.elapsed)
        assert.are.equal(0, #of_type('npc.combat'))
    end)

    it('lw_agr_enabled desligada: rejected aggression_disabled antes; no meio, failed aggression_disabled', function()
        local calls = run({}, function(tick) if tick == 3 then convars.lw_agr_enabled = 'false' end end)
        assert.are.same({ 'failed', 'aggression_disabled' }, { calls.finish[1], calls.finish[2] })
        assert.are.equal(S.STOPPED, entry.state)
        assert.is_nil(states[NPED]['lw:combat'])
        assert.are.same({ nil, 'aggression_disabled' }, { Server.validate(payload()) })
    end)

    it('AGR-TB3: lw:combat escrito por cliente volta ao valor do servidor', function()
        local after
        run({ timeout_s = 3 }, function(tick)
            if tick == 2 then
                local mine = states[NPED]['lw:combat']
                local junk = { scene_id = SCENE, step = 'brawl', target_net = 999, stop_hp = 0, rev = 1 }
                states[NPED]['lw:combat'] = junk
                handlers['lw:combat']('entity:' .. NET, nil, junk)
                for _, fn in ipairs(timeouts) do fn() end
                after = states[NPED]['lw:combat']
                assert.is_true(Confront.same_bag(mine, after))
            end
            if tick == 5 then states[NPED]['lw:combat'] = { step = 'kill' } end -- reafirmado a cada 1 s
            if tick == 9 then after = states[NPED]['lw:combat'] end
        end)
        assert.are.equal(TPED + 500, after.target_net)
        assert.are.equal('brawl', after.step)
    end)

    it('superseded: o laço sai sem resultado e limpa lw:combat', function()
        local calls = run({}, function(tick, job) if tick == 3 then job.done = true end end)
        assert.is_nil(calls.finish)
        assert.is_nil(states[NPED]['lw:combat'])
    end)

    it('testemunha com linha de visão: um npc.perceived witnessed_act por cena', function()
        world[WPED] = { x = 10, y = 0, z = 30 }
        world[OTHER_PED] = { x = 300, y = 0, z = 30 }
        entries[WIT] = { citizen_id = WIT, ped = WPED }
        entries['eeeeeeee-bbbb-4ccc-8ddd-000000000303'] = { ped = OTHER_PED }
        los[WPED + 500] = true
        run({}, function(tick)
            if tick == 6 then Server.on_hit(7, NET, 'npc') end -- contato: segunda varredura
            if tick == 10 then dead[7] = true end
        end)
        run({ timeout_s = 2 }) -- outro degrau da mesma cena
        local seen = of_type('npc.perceived')
        assert.are.equal(1, #seen)
        assert.are.same({ WIT, NPC, 'witnessed_act', SCENE }, { seen[1].observer_citizen_id, seen[1].subject_citizen_id, seen[1].kind, seen[1].scene_id })
        assert.are.same({ x = 0, y = 0, z = 30 }, seen[1].coords)
    end)

    it('R2 (#133): a procura de testemunhas roda numa thread; o freio do stop_hp sai na hora', function()
        world[WPED] = { x = 10, y = 0, z = 30 }
        entries[WIT] = { citizen_id = WIT, ped = WPED }
        local outside, asked = 0, 0
        los = setmetatable({}, { __index = function()
            asked = asked + 1
            if not in_thread then outside = outside + 1 end
            return true
        end })
        local calls = run({}, function(tick)
            if tick == 6 then health[TPED] = 125 end
        end)
        assert.are.equal('target_floor', calls.finish[3].outcome)
        assert.are.equal(1500, calls.elapsed) -- 6 voltas de 250 ms: o freio não esperou a procura
        assert.is_true(asked > 0)
        assert.are.equal(0, outside) -- nenhum client_call na thread do juiz
    end)

    it('R8 (#133): procura pulada porque a anterior ainda roda não gasta a vez do contato', function()
        world[WPED] = { x = 10, y = 0, z = 30 }
        entries[WIT] = { citizen_id = WIT, ped = WPED }
        local asked = 0
        los = setmetatable({}, { __index = function() asked = asked + 1 return false end })
        run({}, function(tick)
            if tick == 3 then hold = true end   -- a primeira procura (1 s) fica presa
            if tick == 6 then Server.on_hit(7, NET, 'npc') end -- contato com a primeira ainda rodando
            if tick == 9 then hold = false end  -- a primeira termina
            if tick == 14 then dead[7] = true end
        end)
        assert.are.equal(2, asked) -- a segunda procura (do contato) saiu depois
    end)

    it('R3 (#133): o alvo trocou de routing bucket no meio -> target_left; testemunha noutro bucket não conta', function()
        world[WPED] = { x = 10, y = 0, z = 30 }
        entries[WIT] = { citizen_id = WIT, ped = WPED, bucket = 3 }
        los[WPED + 500] = true
        local calls = run({}, function(tick) if tick == 6 then buckets[7] = 9 end end)
        assert.are.equal('target_left', calls.finish[3].outcome)
        assert.are.equal(0, #of_type('npc.perceived'))
    end)

    -----------------------------------------------------------------------
    -- player.health_state (AGR-TB5, AGR-TB6)
    -----------------------------------------------------------------------
    local function health_events()
        local out = {}
        for _, e in ipairs(of_type('player.health_state')) do out[#out + 1] = e end
        return out
    end

    it('AGR-TB5: last_stand com o NPC da cena -> atacante; dead sem atacante; respawned; repetido não gera', function()
        Server.on_death_state(7, 1) -- base do login: sem evento
        run({}, function(tick)
            if tick == 2 then Server.on_hit(7, NET, 'npc') end -- o NPC bateu
            if tick == 3 then
                Server.on_downed(7, 'last_stand', NET, 0) -- o cliente chegou antes do state bag
                Server.on_death_state(7, 2)
                dead[7] = true
            end
        end)
        clock.now = clock.now + 360000
        Server.on_death_state(7, 3)
        Server.on_downed(7, 'dead', nil, nil)
        Server.on_death_state(7, 3) -- repetido
        Server.on_respawned(7)
        Server.on_death_state(7, 1) -- o revive do hospital: absorvido
        clock.now = clock.now + 5000
        Server.flush()
        local ev = health_events()
        assert.are.equal(3, #ev)
        assert.are.same({ 'last_stand', NPC, 'unarmed' }, { ev[1].state, ev[1].attacker_citizen_id, ev[1].weapon_code })
        assert.are.same({ 'dead', nil, nil }, { ev[2].state, ev[2].attacker_citizen_id, ev[2].weapon_code })
        assert.are.same({ 'respawned', 'qbx_ambulancejob' }, { ev[3].state, ev[3].fee_source })
        assert.is_nil(ev[1].fee_source)
        assert.is_true(ev[1].transition_seq < ev[2].transition_seq and ev[2].transition_seq < ev[3].transition_seq)
        for _, e in ipairs(ev) do
            assert.are.equal('ABC123', e.citizenid)
            assert.are.equal(math.type(e.transition_seq), 'integer')
        end
    end)

    ---Uma queda com relato do atacante (net) e o levantar; o relógio anda entre os relatos (ritmo).
    local function fall(net)
        clock.now = clock.now + 600
        Server.on_death_state(7, 2)
        Server.on_downed(7, 'last_stand', net, 0)
        clock.now = clock.now + 600
        Server.on_death_state(7, 1)
    end

    it('AGR-TB5: atacante ped do GTA, ped da ponte fora de cena ou cena antiga (> 10 s) -> sem atacante', function()
        Server.on_death_state(7, 1) -- base
        fall(99999) -- ped do GTA
        fall(NET)   -- NPC da ponte sem cena contra este jogador
        -- cena que acabou há 11 s (com golpe do NPC)
        run({ timeout_s = 1 }, function(tick) if tick == 1 then Server.on_hit(7, NET, 'npc') end end)
        clock.now = clock.now + 11000
        fall(NET)
        clock.now = clock.now + 3000
        Server.flush()
        local ev = health_events()
        assert.are.equal(6, #ev)
        for _, e in ipairs(ev) do assert.is_nil(e.attacker_citizen_id) end
    end)

    it('B1 (#133): cena só de fala, briga sem golpe do NPC ou NPC a 10 m no relato -> sem atacante', function()
        Server.on_death_state(7, 1)
        -- fala (verbal): a queda nos 10 s seguintes não é do NPC
        run({ step = 'verbal' })
        fall(NET)
        -- briga em que o NPC não bateu
        run({ timeout_s = 1 })
        fall(NET)
        -- briga com golpe do NPC, mas o NPC está a 10 m no relato
        run({ timeout_s = 1 }, function(tick) if tick == 1 then Server.on_hit(7, NET, 'npc') end end)
        world[NPED] = { x = 11.5, y = 0, z = 30 }
        fall(NET)
        -- de volta a 1,5 m: agora é dele
        world[NPED] = { x = 0, y = 0, z = 30 }
        fall(NET)
        clock.now = clock.now + 3000
        Server.flush()
        local ev = health_events()
        assert.are.equal(8, #ev)
        for i = 1, 6 do assert.is_nil(ev[i].attacker_citizen_id, i) end
        assert.are.same({ 'last_stand', NPC, 'unarmed' }, { ev[7].state, ev[7].attacker_citizen_id, ev[7].weapon_code })
    end)

    it('R6 (#133): o weapon_code do atacante é sempre unarmed; um downed por jogador a cada 500 ms', function()
        Server.on_death_state(7, 1)
        run({ timeout_s = 1 }, function(tick) if tick == 1 then Server.on_hit(7, NET, 'npc') end end)
        Server.on_downed(7, 'last_stand', 99999, 0) -- relato (sem atacante) aceito
        Server.on_downed(7, 'last_stand', NET, 453432689) -- 0 ms depois: ignorado
        Server.on_death_state(7, 2)
        clock.now = clock.now + 3000
        Server.flush()
        assert.is_nil(health_events()[1].attacker_citizen_id)
        clock.now = clock.now + 600
        Server.on_death_state(7, 1)
        clock.now = clock.now + 600
        run({ timeout_s = 1 }, function(tick) if tick == 1 then Server.on_hit(7, NET, 'npc') end end)
        Server.on_downed(7, 'last_stand', NET, 453432689) -- arma do cliente ignorada
        Server.on_death_state(7, 2)
        local ev = health_events()
        assert.are.same({ NPC, 'unarmed' }, { ev[#ev].attacker_citizen_id, ev[#ev].weapon_code })
    end)

    it('R5 (#133): lw_agr_enabled desligada não emite; religada, a próxima mudança é a transição real', function()
        Server.on_death_state(7, 1)
        convars.lw_agr_enabled = 'false'
        Server.on_death_state(7, 3)
        Server.on_respawned(7)
        Server.on_death_state(7, 1)
        Server.on_death_state(7, 2)
        clock.now = clock.now + 3000
        Server.flush()
        assert.are.equal(0, #health_events())
        convars.lw_agr_enabled = 'true'
        Server.on_death_state(7, 1)
        clock.now = clock.now + 3000
        Server.flush()
        assert.are.same({ 'alive' }, { health_events()[1].state })
    end)

    ---A ponte acabou de subir: o mapa source -> citizenid ainda está vazio (a ressincronização vem
    ---depois do Wait(1000) do server/main.lua).
    local function restart(known)
        Server.start({
            emit = function(t, p) emitted[#emitted + 1] = { type = t, payload = p } end,
            log = function() end,
            store = { get = function(k) return kvp[k] end, set = function(k, v) kvp[k] = v end },
            get_citizenid = function(src) return known[src] end,
        })
        threads = {}
    end

    it('B3 (#133): restart da ponte com o jogador em last stand: a base sai na ressincronização e a queda seguinte é real', function()
        local known = {}
        players, dstate[7] = { '7' }, 2
        restart(known) -- get_citizenid vazio no start
        known[7] = 'ABC123'
        Server.on_player_known(7) -- ressincronização (player.loaded de quem já estava dentro)
        Server.on_death_state(7, 3) -- de last stand para morto: transição real, não base
        clock.now = clock.now + 3000
        Server.flush()
        assert.are.same({ 'dead' }, { health_events()[1] and health_events()[1].state })
    end)

    it('B3 (#133): login novo já morto não gera dead; a base não apaga um estado já visto', function()
        local known = {}
        restart(known)
        dstate[7] = 3
        known[7] = 'ABC123'
        Server.on_player_known(7) -- login: o qbx_medical restaurou deathState = 3
        Server.on_death_state(7, 3)
        clock.now = clock.now + 3000
        Server.flush()
        assert.are.equal(0, #health_events())
        -- o jogador já tem estado: uma segunda carga (troca de personagem, ressincronização) não refaz a base
        Server.on_death_state(7, 1)
        dstate[7] = 3
        Server.on_player_known(7)
        Server.on_death_state(7, 3)
        clock.now = clock.now + 3000
        Server.flush()
        local ev = health_events()
        assert.are.same({ 'alive', 'dead' }, { ev[1].state, ev[2].state })
    end)

    it('AGR-TB5: a cena acabou há menos de 10 s: o NPC ainda é o atacante; state bag antes do cliente', function()
        Server.on_death_state(7, 1)
        run({ timeout_s = 1 }, function(tick) if tick == 1 then Server.on_hit(7, NET, 'npc') end end)
        clock.now = clock.now + 5000
        Server.on_death_state(7, 2) -- o state bag chegou antes: espera o cliente até 2 s
        assert.are.equal(0, #health_events())
        Server.on_downed(7, 'last_stand', NET, 0)
        local ev = health_events()
        assert.are.equal(1, #ev)
        assert.are.equal(NPC, ev[1].attacker_citizen_id)
    end)

    it('AGR-TB5: sem relato do cliente, a transição sai sozinha depois de 2 s', function()
        Server.on_death_state(7, 1)
        Server.on_death_state(7, 2)
        clock.now = clock.now + 1999
        Server.flush()
        assert.are.equal(0, #health_events())
        clock.now = clock.now + 1
        Server.flush()
        assert.are.equal(1, #health_events())
        assert.is_nil(health_events()[1].attacker_citizen_id)
    end)

    it('AGR-TB6: playerRespawned com o qbx_ambulancejob parado -> sem fee_source', function()
        resources.qbx_ambulancejob = 'stopped'
        Server.on_death_state(7, 1)
        Server.on_death_state(7, 3)
        handlers['qbx_medical:server:playerRespawned'](7)
        clock.now = clock.now + 3000
        Server.flush()
        local ev = health_events()
        assert.are.same({ 'dead', 'respawned' }, { ev[1].state, ev[2].state })
        assert.is_nil(ev[2].fee_source)
    end)

    it('escuta o qbx_medical por state bag e eventos (sem editar o recurso)', function()
        assert.is_function(handlers['qbx_medical:deathState'])
        assert.is_function(handlers['qbx_medical:server:playerRespawned'])
        handlers['qbx_medical:deathState']('player:7', nil, 1) -- base
        handlers['qbx_medical:deathState']('player:7', nil, 3)
        clock.now = clock.now + 3000
        Server.flush()
        assert.are.equal('dead', health_events()[1].state)
    end)
end)

describe('confront: estado de vida (downstate)', function()
    it('transition_seq cresce depois de reiniciar (KVP + relógio em ms)', function()
        local kvp = {}
        local store = { get = function(k) return kvp[k] end, set = function(k, v) kvp[k] = v end }
        local a = DownState.new({ store = store })
        a:base('ABC', 'alive')
        a:on_state('ABC', 'dead', 0, 5000000, { x = 0, y = 0, z = 0 })
        a:on_state('ABC', 'alive', 0, 5000000, { x = 0, y = 0, z = 0 })
        local b = DownState.new({ store = store }) -- a ponte reiniciou; o relógio voltou um pouco
        b:base('ABC', 'alive') -- semeada pelo state bag atual
        b:on_state('ABC', 'dead', 0, 4000000, { x = 0, y = 0, z = 0 })
        local seqs = {}
        for _, t in ipairs(a:flush(5000)) do seqs[#seqs + 1] = t.seq end
        for _, t in ipairs(b:flush(5000)) do seqs[#seqs + 1] = t.seq end
        assert.are.same({ 5000000, 5000001 }, { seqs[1], seqs[2] })
        assert.are.equal(5000002, seqs[3])
        assert.are.same({ seq = 5000002 }, kvp[DownState.SEQ_PREFIX .. 'ABC'])
    end)

    it('uma transição presa segura as seguintes do mesmo jogador (ordem)', function()
        local t = DownState.new()
        t:on_state('A', 'alive', 0, 999, {}) -- base
        t:on_state('A', 'last_stand', 0, 1000, {})
        t:on_state('A', 'alive', 100, 1001, {})
        assert.are.equal(0, #t:flush(500))
        local out = t:flush(2000)
        assert.are.same({ 'last_stand', 'alive' }, { out[1].state, out[2].state })
    end)

    it('R5: o primeiro estado é só a base (quem entra morto não gera dead); a base semeada vale', function()
        local t = DownState.new()
        assert.is_false(t:on_state('A', 'dead', 0, 1000, {}))     -- entrou morto (login)
        assert.is_false(t:on_state('A', 'dead', 10, 1001, {}))    -- repetido
        assert.is_true(t:on_state('A', 'alive', 20, 1002, {}))    -- revivido: transição real
        t:base('B', 'last_stand')                                 -- ponte reiniciada com B caído
        assert.is_false(t:on_state('B', 'last_stand', 0, 1000, {}))
        assert.is_true(t:on_state('B', 'dead', 30, 1003, {}))
        local out = t:flush(5000)
        assert.are.same({ 'alive', 'dead' }, { out[1].state, out[2].state })
    end)

    it('state_of: 1, 2, 3 e o resto ignorado', function()
        assert.are.same({ 'alive', 'last_stand', 'dead' }, { DownState.state_of(1), DownState.state_of('2'), DownState.state_of(3) })
        assert.is_nil(DownState.state_of(4))
        assert.is_nil(DownState.state_of(nil))
    end)
end)

---------------------------------------------------------------------------
-- AGR-TB4 e AGR-TB7: varredura do código da briga
---------------------------------------------------------------------------
local FILES = {
    'modules/physical/confront.lua', 'modules/physical/combat.lua', 'modules/physical/downstate.lua',
    'server/physical/confront.lua', 'client/physical/confront.lua',
}

describe('confront: código (AGR-TB4)', function()
    local WEAPON = { 'GiveWeaponToPed', 'GiveDelayedWeaponToPed', 'RemoveAllPedWeapons', 'RemoveWeaponFromPed',
        'SetCurrentPedWeapon', 'SetPedAmmo', 'AddAmmoToPed', 'SetPedInfiniteAmmo', 'GiveWeaponComponentToPed' }

    for _, f in ipairs(FILES) do
        it('sem arma no jogador, sem inventário, sem load/ExecuteCommand: ' .. f, function()
            local src = read(f)
            for _, w in ipairs(WEAPON) do
                for args in src:gmatch(w .. '%(([^%)]*)%)') do
                    assert.truthy(args:match('^npc[,%s]') or args == 'npc', ('%s: %s(%s) fora do ped do NPC'):format(f, w, args))
                end
            end
            assert.is_nil(src:find('ox_inventory', 1, true), f)
            assert.is_nil(src:find('ExecuteCommand', 1, true), f)
            assert.is_nil(src:find('%f[%w_]load%s*%('), f)
            assert.is_nil(src:find('loadstring', 1, true), f)
            assert.is_nil(src:find('qbx_medical:server:respawn', 1, true), f) -- só escuta, nunca chama o qbx
        end)
    end

    it('a varredura acha as natives de arma (o padrão não quebrou)', function()
        assert.truthy(read('modules/physical/combat.lua'):find('RemoveAllPedWeapons%(npc'))
    end)
end)

describe('confront: códigos de detail (AGR-TB7)', function()
    it('códigos novos e desfechos estão no código e no padrão do contrato', function()
        local src = read('server/physical/confront.lua')
        for _, code in ipairs({ 'in_vehicle', 'target_not_found', 'too_far', 'aggression_disabled' }) do
            assert.truthy(src:find("'" .. code .. "'", 1, true), code)
            assert.truthy(code:match('^[a-z][a-z0-9_]*$'))
        end
        for _, o in ipairs(Confront.OUTCOMES) do assert.truthy(o:match('^[a-z][a-z0-9_]*$'), o) end
        assert.truthy(read('modules/physical/confront.lua'):find("'invalid_payload'", 1, true))
    end)
end)
