-- Conversa com pedestre ambiente (capacidade ambient_talk): escolha do alvo (NPC materializado primeiro,
-- ambiente como reserva; fora jogador, missão, outro recurso, veículo, animal), resposta do motor e
-- andamento do diálogo por ped.
local Ambient = require 'modules.talk.ambient'
local Talk = require 'modules.talk.service'

local NPC = '7f9281d9-7592-4eb6-b7d1-01cd9b44c139'
local RANGE = 5.0
local ME = { x = 0, y = 0, z = 0 }

local function ped(over)
    local c = { net = 10, dist = 3.0, alive = true, human = true, ambient = true, script_free = true, in_vehicle = false, player = false }
    for k, v in pairs(over or {}) do c[k] = v end
    return c
end

describe('pedestre ambiente: quem serve', function()
    it('serve vivo, humano, ambiente, sem dono, a pé e dentro do alcance', function()
        assert.is_true(Ambient.eligible(ped(), RANGE))
        assert.is_true(Ambient.eligible(ped({ dist = 5.0 }), RANGE))
    end)

    it('exclui jogador, morto, animal, missão, de outro recurso, de veículo, NPC da ponte e longe', function()
        for _, over in ipairs({
            { player = true }, { alive = false }, { human = false }, { ambient = false }, { script_free = false },
            { in_vehicle = true }, { materialized = true }, { dist = 5.1 }, { dist = 'x' },
        }) do
            assert.is_false(Ambient.eligible(ped(over), RANGE))
        end
        assert.is_false(Ambient.eligible(nil, RANGE))
    end)

    it('pick: o mais perto; empate pelo menor net id; nenhum serve = nil', function()
        assert.are.equal(3, Ambient.pick({ ped({ net = 1, dist = 4 }), ped({ net = 3, dist = 2 }), ped({ net = 2, dist = 1, player = true }) }, RANGE).net)
        assert.are.equal(4, Ambient.pick({ ped({ net = 5, dist = 2 }), ped({ net = 4, dist = 2 }) }, RANGE).net)
        assert.is_nil(Ambient.pick({ ped({ mission = true, ambient = false }) }, RANGE))
        assert.is_nil(Ambient.pick(nil, RANGE))
    end)
end)

describe('alvo do /falar: materializado primeiro, ambiente como reserva', function()
    local function choose(npcs, cands)
        local t = Talk.pick_target(ME, npcs, function() return nil end, RANGE)
        if t then return 'npc', t end
        local a = Ambient.pick(cands, RANGE)
        if a then return 'ambient', a end
        return nil
    end

    it('NPC materializado no alcance vence o ambiente mais perto', function()
        local kind, t = choose({ { citizen_id = NPC, coords = { x = 4, y = 0, z = 0 } } }, { ped({ dist = 0.5 }) })
        assert.are.equal('npc', kind)
        assert.are.equal(NPC, t.citizen_id)
    end)

    it('sem NPC no alcance, cai no pedestre ambiente; sem nenhum, nada', function()
        local kind = choose({ { citizen_id = NPC, coords = { x = 30, y = 0, z = 0 } } }, { ped({ net = 7 }) })
        assert.are.equal('ambient', kind)
        assert.is_nil((choose({}, { ped({ player = true }), ped({ script_free = false }) })))
    end)

    it('chave de sessão do ambiente vai e volta; UUID não vira ambiente', function()
        assert.are.equal('ambient:42', Ambient.key(42))
        assert.are.equal(42, Ambient.net_of_key('ambient:42'))
        assert.is_nil(Ambient.net_of_key(NPC))
        assert.is_nil(Ambient.net_of_key('ambient:x'))
    end)
end)

describe('resposta do motor', function()
    it('aceita fala com tom válido e saneia os códigos do GTA', function()
        local r = Ambient.parse_reply({ say = true, line = 'Oi ~r~mesmo', tone = 'neutro', dialogue_id = 'seed:3', step = 0, steps = 3, done = false, recognized = true, quirk = 'shy' })
        assert.are.equal('seed:3', r.dialogue_id)
        assert.is_nil(r.line:match('~'))
        assert.is_false(r.done)
        assert.are.equal('shy', r.quirk)
    end)

    it('recusa resposta inválida com motivo', function()
        assert.are.equal('invalid_response', select(2, Ambient.parse_reply('x')))
        assert.are.equal('rate_limited', select(2, Ambient.parse_reply({ say = false, reason = 'rate_limited' })))
        assert.are.equal('invalid_line', select(2, Ambient.parse_reply({ say = true, line = '', tone = 'neutro' })))
        assert.are.equal('invalid_tone', select(2, Ambient.parse_reply({ say = true, line = 'oi', tone = 'gritar' })))
    end)

    it('404/401 seguram por 5 min (motor sem a capacidade); 5xx por 30 s; 200 não segura', function()
        assert.are.equal(300000, Ambient.hold_for(404))
        assert.are.equal(300000, Ambient.hold_for(401))
        assert.are.equal(30000, Ambient.hold_for(0))
        assert.are.equal(0, Ambient.hold_for(200))
    end)
end)

describe('animais ficam de fora (grupo de relacionamento)', function()
    local function hash(name) -- joaat falso, determinístico (a lógica é pura: o hasher é injetado)
        local h = 5381
        for c in name:gmatch('.') do h = (h * 33 + c:byte()) & 0xFFFFFFFF end
        return h
    end
    local set = Ambient.animal_groups(hash)

    it('cachorro, pombo e afins (grupo de animal) nunca servem; com e sem sinal no hash', function()
        assert.is_true(Ambient.is_animal_group(hash('ANIMAL'), set))
        assert.is_true(Ambient.is_animal_group(hash('DOMESTIC_ANIMAL'), set))
        assert.is_true(Ambient.is_animal_group(hash('PIGEON') - (1 << 32), set)) -- hash com sinal
        assert.is_false(Ambient.is_animal_group(hash('CIVMALE'), set))
        assert.is_false(Ambient.is_animal_group(nil, set))
        assert.is_false(Ambient.is_animal_group('x', set))
    end)

    it('ped de animal marcado como não humano é excluído do alvo', function()
        local dog = ped({ net = 1, dist = 1, human = not Ambient.is_animal_group(hash('ANIMAL'), set) })
        local person = ped({ net = 2, dist = 4, human = not Ambient.is_animal_group(hash('CIVFEMALE'), set) })
        assert.are.equal(2, Ambient.pick({ dog, person }, RANGE).net)
        assert.is_nil(Ambient.pick({ dog }, RANGE))
    end)
end)

describe('legenda para quem está perto', function()
    it('o falante e todo jogador a até 60 m do ped, sem repetir', function()
        local players = {
            { src = 5, coords = { x = 0, y = 0, z = 0 } }, { src = 6, coords = { x = 59, y = 0, z = 0 } },
            { src = 7, coords = { x = 61, y = 0, z = 0 } }, { src = 8, coords = { x = 0, y = 0, z = 0 } },
        }
        assert.are.same({ 5, 6, 8 }, Ambient.neighbors({ x = 0, y = 0, z = 0 }, players, 60.0, 5))
        assert.are.same({ 9 }, Ambient.neighbors({ x = 0, y = 0, z = 0 }, {}, 60.0, 9))
    end)
end)

describe('andamento do diálogo por jogador + ped', function()
    local function reply(step, done)
        return { dialogue_id = 'seed:1', step = step, steps = 3, done = done, recognized = true, quirk = 'funny' }
    end

    it('a fala seguinte continua o MESMO diálogo, no passo seguinte, até o fim', function()
        local c = Ambient.Convos.new()
        assert.is_nil(c:next_ref(1, 9, 0))
        c:record(1, 9, reply(0, false), 1000)
        assert.are.same({ id = 'seed:1', step = 1, recognized = true, quirk = 'funny' }, c:next_ref(1, 9, 2000))
        c:record(1, 9, reply(1, false), 2000)
        assert.are.equal(2, c:next_ref(1, 9, 3000).step)
        c:record(1, 9, reply(2, true), 3000)
        assert.is_nil(c:next_ref(1, 9, 4000))
    end)

    it('dois jogadores no mesmo ped têm diálogos separados; quem sai é podado', function()
        local c = Ambient.Convos.new()
        c:record(1, 9, reply(0, false), 0)
        assert.is_nil(c:next_ref(2, 9, 0))
        c:record(2, 9, reply(1, false), 0)
        assert.are.equal(1, c:next_ref(1, 9, 0).step)
        assert.are.equal(2, c:next_ref(2, 9, 0).step)
        c:forget_player(1)
        assert.is_nil(c:next_ref(1, 9, 0))
        assert.are.equal(2, c:next_ref(2, 9, 0).step)
    end)

    it('expira; o encadeamento só vale se ninguém falou depois', function()
        local c = Ambient.Convos.new(1000)
        local v1 = c:record(1, 1, reply(0, false), 0)
        c:record(1, 2, reply(0, false), 0)
        assert.is_true(c:chain_valid(1, 1, v1))
        c:record(1, 1, reply(1, false), 10) -- o jogador falou: nova versão
        assert.is_false(c:chain_valid(1, 1, v1))
        assert.is_nil(c:next_ref(1, 2, 5000)) -- vencido
    end)
end)

describe('server/talk.lua com pedestre ambiente (natives falsas)', function()
    local saved, restore = {}, nil
    after_each(function() if restore then restore() restore = nil end end)

    local function hash(name)
        local h = 5381
        for c in name:gmatch('.') do h = (h * 33 + c:byte()) & 0xFFFFFFFF end
        return h
    end
    local V = {}
    V.__index = V
    V.__sub = function(a, b) return setmetatable({ x = a.x - b.x, y = a.y - b.y, z = a.z - b.z }, V) end
    V.__len = function(a) return math.sqrt(a.x * a.x + a.y * a.y + a.z * a.z) end
    local function vec(x, y, z) return setmetatable({ x = x, y = y, z = z }, V) end

    local function install(opts)
        opts = opts or {}
        local log, net, timers = {}, {}, {}
        local clock = { t = 0 }
        local peds = { [100] = vec(0, 0, 0), [101] = vec(30, 0, 0), [102] = vec(100, 0, 0), [10] = vec(1, 0, 0), [11] = vec(2, 0, 0) }
        local players = { ['5'] = 100, ['6'] = 101, ['7'] = 102 }
        local groups = { [10] = hash('ANIMAL'), [11] = hash('CIVMALE') }
        local requests = {}
        local natives = {
            GetConvarInt = function(name, d) if name == 'lw_talk_enabled' or name == 'lw_talk_ambient_enabled' then return 1 end return d end,
            GetConvar = function(_, d) return d end,
            GetGameTimer = function() return clock.t end,
            RegisterNetEvent = function(name, fn) net[name] = fn end,
            AddEventHandler = function() end,
            TriggerClientEvent = function(name, src, ...) log[#log + 1] = { name, src, ... } end,
            GetPlayerPed = function(id) return players[tostring(id)] end,
            GetEntityHeading = function() return 0.0 end,
            GetPlayers = function() return { '5', '6', '7' } end,
            GetPlayerRoutingBucket = function(id) return (opts.buckets or {})[tostring(id)] or 0 end,
            GetEntityRoutingBucket = function(e) return (opts.buckets or {})[e] or 0 end,
            DoesEntityExist = function(e) return peds[e] ~= nil end,
            GetEntityCoords = function(e) return peds[e] end,
            GetAllPeds = function() return { 100, 101, 102, 10, 11 } end,
            GetEntityPopulationType = function() return 1 end,
            GetPedRelationshipGroupHash = function(e) return groups[e] or hash('PLAYER') end,
            GetEntityHealth = function() return 200 end,
            GetEntityScript = function() return nil end,
            GetVehiclePedIsIn = function() return 0 end,
            IsPedAPlayer = function(e) return e == 100 or e == 101 or e == 102 end,
            NetworkGetNetworkIdFromEntity = function(e) return e + 1000 end,
            NetworkGetEntityFromNetworkId = function(n) return n - 1000 end,
            joaat = hash,
            vector3 = vec,
            CreateThread = function(fn) fn() end,
            SetTimeout = function(ms, fn) timers[#timers + 1] = { ms = ms, fn = fn } end,
            lib = { notify = function(_, n) log[#log + 1] = { 'notify', n.description } end },
            source = 5,
        }
        for k, v in pairs(natives) do saved[k] = rawget(_G, k); _G[k] = v end
        local prev = package.loaded['server.expression']
        package.loaded['server.expression'] = { express = function(ped_net, spec) log[#log + 1] = { 'express', ped_net, spec }; return true end }
        local Talk = dofile('server/talk.lua')
        Talk.start({
            http = { request = function(_, method, path, body)
                requests[#requests + 1] = { path = path, body = body }
                if opts.on_request then local st, rs = opts.on_request(#requests) if st then return st, rs end end
                return 200, opts.reply or { say = true, line = 'Tá calor, né?', tone = 'neutro', dialogue_id = 'seed:x', step = 0, steps = 3, done = false, recognized = false, quirk = 'shy' }
            end },
            emit = function() end,
            dispatcher = { register = function() end }, log = function() end,
            directory = { by_citizen = function() return nil end },
            get_citizenid = function() return 'ABC123' end, get_source = function() return 5 end,
            npcs = function() return {} end, ped_net_of = function() return nil end,
        })
        restore = function()
            for k in pairs(natives) do _G[k] = saved[k] end
            package.loaded['server.expression'] = prev
        end
        return { log = log, net = net, clock = clock, timers = timers, requests = requests, peds = peds,
            of = function(name) local o = {} for _, c in ipairs(log) do if c[1] == name then o[#o + 1] = c end end return o end }
    end

    it('sem NPC materializado, abre com o PESSOA mais perto (o cachorro mais perto fica de fora) e fala por todos a até 60 m', function()
        local env = install()
        env.net['lw_bridge:talk:open']()
        local prompt = env.of('lw_bridge:talk:prompt')[1]
        assert.is_truthy(prompt)
        env.net['lw_bridge:talk:say'](prompt[3], 'oi')
        assert.are.equal('/v1/bridge/ambient-talk', env.requests[1].path)
        assert.is_nil(env.requests[1].body.dialogue)
        local says = env.of('lw_bridge:talk:say')
        local to = {}
        for _, c in ipairs(says) do to[#to + 1] = c[2]; assert.are.equal(1011, c[3].ped_net_id); assert.are.equal('neutro', c[3].tone) end
        table.sort(to)
        assert.are.same({ 5, 6 }, to) -- o jogador 7 está a 100 m
        local sig
        for _, c in ipairs(env.of('express')) do if c[3].talking then sig = c[3] end end
        assert.are.equal('all', sig.captioned)
        assert.are.equal(1011, env.of('express')[#env.of('express')][2])
    end)

    it('animal por perto e mais ninguém: avisa que não tem ninguém para conversar', function()
        local env = install()
        env.peds[11] = nil
        env.net['lw_bridge:talk:open']()
        assert.are.equal(0, #env.of('lw_bridge:talk:prompt'))
        assert.is_truthy(env.of('notify')[1])
    end)

    it('R1: dialogue_unknown esquece o par; a próxima fala abre um diálogo novo (sem ficar mudo)', function()
        local env = install({ on_request = function(n) if n == 2 then return 200, { say = false, reason = 'dialogue_unknown' } end end })
        env.net['lw_bridge:talk:open']()
        env.net['lw_bridge:talk:say'](env.of('lw_bridge:talk:prompt')[1][3], 'oi')
        env.timers[1].fn() -- encadeamento: o motor responde dialogue_unknown
        assert.are.equal(2, #env.requests)
        env.clock.t = env.clock.t + 5000
        env.net['lw_bridge:talk:open']()
        env.net['lw_bridge:talk:say'](env.of('lw_bridge:talk:prompt')[2][3], 'oi de novo')
        assert.is_nil(env.requests[3].body.dialogue)
    end)

    it('R2: encadeamento e resposta do jogador em voo não geram duas requisições com o mesmo passo', function()
        local env
        env = install({ on_request = function(n)
            if n == 2 then env.timers[1].fn() end -- durante o pedido do passo 1, o timer dispara de novo
        end })
        env.net['lw_bridge:talk:open']()
        env.net['lw_bridge:talk:say'](env.of('lw_bridge:talk:prompt')[1][3], 'oi')
        env.timers[1].fn()
        assert.are.equal(2, #env.requests) -- o segundo disparo foi descartado
        local steps = 0
        for _, c in ipairs(env.of('lw_bridge:talk:say')) do if c[2] == 5 then steps = steps + 1 end end
        assert.are.equal(2, steps) -- uma legenda por fala, sem duplicar
    end)

    it('R3: trava 404 e rate_limited não abrem a caixa muda: o ped dispensa na hora', function()
        local env = install({ on_request = function() return 404, nil end })
        env.net['lw_bridge:talk:open']()
        env.net['lw_bridge:talk:say'](env.of('lw_bridge:talk:prompt')[1][3], 'oi')
        env.clock.t = env.clock.t + 5000
        env.net['lw_bridge:talk:open']()
        assert.are.equal(1, #env.of('lw_bridge:talk:prompt')) -- a segunda abertura não abriu caixa
        assert.is_truthy(env.of('notify')[2])
        local env2 = install({ on_request = function() return 200, { say = false, reason = 'rate_limited', retry_after_s = 30 } end })
        env2.net['lw_bridge:talk:open']()
        env2.net['lw_bridge:talk:say'](env2.of('lw_bridge:talk:prompt')[1][3], 'oi')
        env2.clock.t = env2.clock.t + 5000
        env2.net['lw_bridge:talk:open']()
        assert.are.equal(1, #env2.of('lw_bridge:talk:prompt'))
    end)

    it('R4: a legenda só vai a quem está no mesmo routing bucket do ped; ped de outro bucket nem é candidato', function()
        local env = install({ buckets = { ['6'] = 7, [11] = 0 } }) -- jogador 6 está em outro bucket
        env.net['lw_bridge:talk:open']()
        env.net['lw_bridge:talk:say'](env.of('lw_bridge:talk:prompt')[1][3], 'oi')
        local to = {}
        for _, c in ipairs(env.of('lw_bridge:talk:say')) do to[#to + 1] = c[2] end
        assert.are.same({ 5 }, to)
        local env2 = install({ buckets = { [11] = 3 } }) -- o único ped humano está em outro bucket
        env2.net['lw_bridge:talk:open']()
        assert.are.equal(0, #env2.of('lw_bridge:talk:prompt'))
    end)

    it('a fala seguinte (jogador ou silêncio) continua o mesmo diálogo com o estado devolvido pelo motor', function()
        local env = install()
        env.net['lw_bridge:talk:open']()
        env.net['lw_bridge:talk:say'](env.of('lw_bridge:talk:prompt')[1][3], 'oi')
        assert.are.equal(1, #env.timers) -- janela de silêncio
        env.timers[1].fn()
        assert.are.same({ id = 'seed:x', step = 1, recognized = false, quirk = 'shy' }, env.requests[2].body.dialogue)
        assert.are.equal('', env.requests[2].body.text)
    end)
end)
