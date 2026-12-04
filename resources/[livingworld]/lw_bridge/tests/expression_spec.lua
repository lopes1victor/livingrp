-- Expressividade do NPC: plano puro (tom/humor + contexto -> camadas) e o aplicador do cliente com
-- natives falsas (client/expression.lua: state bag lw:expr e export react).
local Expression = require 'modules.talk.expression'

local TONES = { 'saudacao', 'concordar', 'recusar', 'agradecer', 'reclamar', 'xingar', 'neutro' }

describe('humor, contexto e tipos', function()
    it('aceita os cinco humores, "sério" e nomes em inglês; desconhecido vira nil', function()
        for _, m in ipairs({ 'feliz', 'irritado', 'cansado', 'serio', 'neutro' }) do assert.are.equal(m, Expression.mood(m)) end
        assert.are.equal('serio', Expression.mood('sério'))
        assert.are.equal('feliz', Expression.mood('happy'))
        assert.are.equal('irritado', Expression.mood('angry'))
        assert.is_nil(Expression.mood('eufórico'))
        assert.is_nil(Expression.mood(3))
    end)

    it('contexto desconhecido cai em a_pe; aceita "a pé", car e guard', function()
        assert.are.equal('a_pe', Expression.context(nil))
        assert.are.equal('a_pe', Expression.context('voando'))
        assert.are.equal('a_pe', Expression.context('a pé'))
        assert.are.equal('carro', Expression.context('car'))
        assert.are.equal('guarda', Expression.context('guard'))
    end)

    it('todo tom do npc.say tem humor, rosto e gestos; todo humor tem rosto e fala', function()
        for _, tone in ipairs(TONES) do
            local mood = Expression.TONE_MOOD[tone]
            assert.is_not_nil(Expression.mood(mood), tone)
            assert.is_truthy(#Expression.TONE_GESTURE[tone] >= 1, tone)
            assert.is_truthy(#Expression.GUARD_GESTURE[tone] >= 1, tone)
        end
        for _, mood in ipairs(Expression.MOODS) do
            assert.is_truthy(Expression.FACE[mood]:match('^mood_[a-z]+_1$'), mood)
            assert.is_not_nil(Expression.speech_chain(Expression.MOOD_SPEECH[mood]), mood)
            assert.is_truthy(#Expression.MOOD_GESTURE[mood] >= 1, mood)
        end
    end)

    it('gestos só do dicionário casual; masculino e feminino', function()
        assert.are.equal('gestures@m@standing@casual', Expression.gesture_dict(true))
        assert.are.equal('gestures@f@standing@casual', Expression.gesture_dict(false))
        for _, t in ipairs({ Expression.TONE_GESTURE, Expression.MOOD_GESTURE, Expression.GUARD_GESTURE }) do
            for _, list in pairs(t) do
                for _, a in ipairs(list) do assert.is_truthy(a:match('^gesture_[a-z_]+$'), a) end
            end
        end
    end)
end)

describe('plano de uma fala (npc.say)', function()
    it('mapeia o tom para humor, rosto, gesto e fala', function()
        local cases = {
            saudacao = { 'feliz', 'mood_happy_1', 'gesture_hello' },
            agradecer = { 'feliz', 'mood_happy_1', 'gesture_pleased' },
            concordar = { 'neutro', 'mood_normal_1', 'gesture_nod_yes_soft' },
            recusar = { 'serio', 'mood_aiming_1', 'gesture_head_no' },
            reclamar = { 'irritado', 'mood_angry_1', 'gesture_why' },
            xingar = { 'irritado', 'mood_angry_1', 'gesture_no_way' },
            neutro = { 'neutro', 'mood_normal_1', 'gesture_easy_now' },
        }
        for tone, want in pairs(cases) do
            local p = Expression.plan({ tone = tone })
            assert.are.equal(want[1], p.mood, tone)
            assert.are.equal(want[2], p.face, tone)
            assert.are.equal(want[3], p.gesture.anims[1], tone)
            assert.are.equal(Expression.FLAG_GESTURE, p.gesture.flag, tone)
            assert.is_true(p.mouth, tone)
            assert.is_true(p.turn, tone)
            assert.is_truthy(p.look.ms >= Expression.MIN_MS, tone)
        end
    end)

    it('xingar grita; os outros tons falam normal', function()
        assert.are.equal(Expression.SPEECH_PARAM_SHOUT, Expression.plan({ tone = 'xingar' }).speech.param)
        assert.are.equal(Expression.SPEECH_PARAM, Expression.plan({ tone = 'saudacao' }).speech.param)
    end)

    it('usa a cadeia de fala do servidor quando vem; senão a do humor', function()
        assert.are.same({ 'GENERIC_YES', 'CHAT_STATE' }, Expression.plan({ tone = 'concordar', speech = { 'GENERIC_YES', 'CHAT_STATE' } }).speech.chain)
        assert.are.same({ 'GENERIC_HI', 'CHAT_STATE' }, Expression.plan({ mood = 'feliz' }).speech.chain)
        -- cadeia com nome inválido é descartada inteira
        assert.are.same({ 'CHAT_STATE' }, Expression.plan({ mood = 'cansado', speech = { 'GENERIC_HI', 'rm -rf' } }).speech.chain)
    end)

    it('o humor explícito vence o do tom', function()
        local p = Expression.plan({ tone = 'saudacao', mood = 'cansado' })
        assert.are.equal('cansado', p.mood)
        assert.are.equal('mood_stressed_1', p.face)
        assert.are.equal('gesture_hello', p.gesture.anims[1]) -- o gesto segue o tom
    end)

    it('no carro: só fala, boca, rosto e olhar (nada que troque a tarefa de direção)', function()
        for _, tone in ipairs(TONES) do
            local p = Expression.plan({ tone = tone, context = 'carro' })
            assert.are.equal('carro', p.context)
            assert.is_false(p.turn, tone)
            assert.is_nil(p.gesture, tone)
            assert.is_nil(p.posture, tone)
            assert.is_not_nil(p.face, tone)
            assert.is_not_nil(p.look, tone)
            assert.is_not_nil(p.speech, tone)
            assert.is_true(p.mouth, tone)
        end
    end)

    it('segurança (guarda): gestos contidos e braços cruzados', function()
        local p = Expression.plan({ tone = 'saudacao', context = 'guarda' })
        assert.are.equal('gesture_nod_yes_soft', p.gesture.anims[1])
        assert.are.same(Expression.ARMS, p.posture.arms)
        assert.are.equal(Expression.FLAG_POSTURE, p.posture.arms_flag)
    end)

    it('postura pelo humor: braços cruzados só sério/irritado; jeito de andar pelo humor; desligável', function()
        assert.is_not_nil(Expression.plan({ tone = 'reclamar' }).posture.arms)
        assert.is_nil(Expression.plan({ tone = 'saudacao' }).posture.arms)
        assert.are.equal('move_m@confident', Expression.plan({ tone = 'saudacao' }).posture.walk.male)
        assert.are.equal('move_m@depressed@a', Expression.plan({ mood = 'cansado' }).posture.walk.male)
        assert.is_nil(Expression.plan({ mood = 'neutro' }).posture)
        assert.is_nil(Expression.plan({ tone = 'reclamar', posture = false }).posture)
    end)

    it('duração presa entre o mínimo e o máximo; padrão sem duração', function()
        assert.are.equal(Expression.MIN_MS, Expression.plan({ duration_ms = 10 }).duration_ms)
        assert.are.equal(Expression.MAX_MS, Expression.plan({ duration_ms = 1e9 }).duration_ms)
        assert.are.equal(Expression.DEFAULT_MS, Expression.plan({}).duration_ms)
        assert.are.equal(Expression.DEFAULT_MS, Expression.plan({ duration_ms = 0 / 0 }).duration_ms)
        assert.are.equal(5200, Expression.plan({ duration_ms = 5200.7 }).duration_ms)
    end)

    it('entrada lixo não quebra: plano neutro a pé', function()
        local p = Expression.plan('lixo')
        assert.are.equal('neutro', p.mood)
        assert.are.equal('a_pe', p.context)
        p = Expression.plan({ tone = 'gritar', mood = 42 })
        assert.are.equal('neutro', p.mood)
    end)
end)

describe('reações (react_plan)', function()
    it('cada tipo tem humor, duração e camadas próprias', function()
        local greet = Expression.react_plan('greet')
        assert.are.equal('feliz', greet.mood)
        assert.are.equal('gesture_hello', greet.gesture.anims[1])
        assert.are.equal('GENERIC_HI', greet.speech.chain[1])
        assert.is_false(greet.mouth)
        assert.is_nil(greet.posture) -- reação curta não troca o jeito de andar

        local stare = Expression.react_plan('stare')
        assert.are.equal('serio', stare.mood)
        assert.is_nil(stare.speech)
        assert.is_nil(stare.gesture)
        assert.are.equal(6000, stare.duration_ms)

        local insult = Expression.react_plan('insult')
        assert.are.equal('irritado', insult.mood)
        assert.are.equal(Expression.SPEECH_PARAM_SHOUT, insult.speech.param)
        assert.are.equal('gesture_you_hard', insult.gesture.anims[1])

        local scowl = Expression.react_plan('scowl')
        assert.are.equal('mood_angry_1', scowl.face)
        assert.is_nil(scowl.speech)
    end)

    it('guard_alert é sempre de segurança (braços cruzados), menos no carro', function()
        local g = Expression.react_plan('guard_alert', 'a_pe')
        assert.are.equal('guarda', g.context)
        assert.are.same(Expression.ARMS, g.posture.arms)
        assert.are.equal('PROVOKE_TRESPASS', g.speech.chain[1])
        local c = Expression.react_plan('guard_alert', 'carro')
        assert.are.equal('carro', c.context)
        assert.is_nil(c.posture)
        assert.is_nil(c.gesture)
        assert.is_false(c.turn)
    end)

    it('greet de segurança acena com a cabeça, não com a mão', function()
        assert.are.equal('gesture_nod_yes_soft', Expression.react_plan('greet', 'guarda').gesture.anims[1])
    end)

    it('listen: só olhar e virar, sem fala nem gesto', function()
        local l = Expression.react_plan('listen')
        assert.is_nil(l.speech)
        assert.is_nil(l.gesture)
        assert.is_true(l.turn)
        assert.are.equal(15000, l.duration_ms)
    end)

    it('tipo desconhecido é recusado; o plano devolvido é cópia', function()
        local p, err = Expression.react_plan('dance')
        assert.is_nil(p)
        assert.are.equal('invalid_kind', err)
        local a = Expression.react_plan('greet')
        a.gesture.anims[1] = 'x'
        a.speech.chain[1] = 'X'
        assert.are.equal('gesture_hello', Expression.REACT.greet.gesture[1])
        assert.are.equal('GENERIC_HI', Expression.REACT.greet.speech[1])
    end)
end)

describe('sinal do state bag', function()
    it('valida o que o servidor grava', function()
        local s = assert(Expression.signal(1, { tone = 'saudacao', speech = { 'GENERIC_HI' }, target_src = 7, duration_ms = 3000, talking = true }))
        assert.are.same({ seq = 1, tone = 'saudacao', speech = { 'GENERIC_HI' }, target_src = 7, duration_ms = 3000, talking = true }, s)
        assert.are.equal(15000, assert(Expression.signal(2, { kind = 'listen' })).duration_ms)
        local bad = {
            { 0, {}, 'invalid_seq' }, { 1.5, {}, 'invalid_seq' }, { 1, 'x', 'invalid_spec' },
            { 1, { kind = 'dance' }, 'invalid_kind' }, { 1, { tone = 'gritar' }, 'invalid_tone' },
            { 1, { mood = 'eufórico' }, 'invalid_mood' }, { 1, { speech = { 'oi' } }, 'invalid_speech' },
            { 1, { target_src = -1 }, 'invalid_target' }, { 1, { target_src = 'a' }, 'invalid_target' },
        }
        for _, b in ipairs(bad) do
            local sig, err = Expression.signal(b[1], b[2])
            assert.is_nil(sig)
            assert.are.equal(b[3], err)
        end
    end)

    it('parse_signal aceita o que veio do servidor e recusa lixo replicado', function()
        local sig = Expression.parse_signal({ seq = 3, tone = 'xingar', target_src = 2.0, duration_ms = 2500, talking = true })
        assert.are.equal(3, sig.seq)
        assert.are.equal(2, sig.target_src)
        assert.is_nil(Expression.parse_signal(nil))
        assert.is_nil(Expression.parse_signal({ seq = 'a' }))
        assert.is_nil(Expression.parse_signal({ seq = 1, target_src = 2.5 }))
        assert.is_nil(Expression.parse_signal({ seq = 1, speech = { 'GENERIC_HI', {} } }))
    end)

    it('plan_for_signal: o cliente decide carro ou a pé; reação mantém a fala do servidor', function()
        local sig = Expression.parse_signal({ seq = 1, tone = 'saudacao', talking = true })
        assert.is_nil(Expression.plan_for_signal(sig, true).gesture)
        assert.are.equal('gesture_hello', Expression.plan_for_signal(sig, false).gesture.anims[1])
        local r = Expression.plan_for_signal(Expression.parse_signal({ seq = 2, kind = 'greet', speech = { 'GENERIC_THANKS' } }), false)
        assert.are.same({ 'GENERIC_THANKS' }, r.speech.chain)
        assert.are.equal('greet', r.kind)
    end)
end)

describe('contagem de dicionários e cooldown', function()
    it('carrega no primeiro uso e libera no último', function()
        local r = Expression.Refs.new()
        assert.is_true(r:acquire('d'))
        assert.is_false(r:acquire('d'))
        assert.is_false(r:release('d'))
        assert.is_true(r:release('d'))
        assert.is_false(r:release('d')) -- release a mais é ignorado
        assert.are.equal(0, r:count('d'))
    end)

    it('uma reação por ped no intervalo, nenhuma em curso repetida, teto de ativas', function()
        local c = Expression.Cooldown.new(1000, 2)
        assert.is_true(c:start('a', 0))
        local ok, why = c:start('a', 10)
        assert.is_false(ok)
        assert.are.equal('busy', why)
        c:finish('a')
        ok, why = c:start('a', 500)
        assert.are.equal('cooldown', why)
        assert.is_true(c:start('a', 1000))
        assert.is_true(c:start('b', 1000))
        ok, why = c:start('c', 1000)
        assert.are.equal('too_many', why)
        c:finish('a')
        c:finish('b')
        c:finish('b') -- finish a mais é ignorado
        assert.is_true(c:start('c', 1000))
        c:finish('c')
        c:prune(5000)
        assert.are.same({}, c.last)
    end)
end)

-- ---------------------------------------------------------------------------
-- Aplicador do cliente com natives falsas
-- ---------------------------------------------------------------------------
local function vec(x, y, z)
    return setmetatable({ x = x, y = y, z = z }, {
        __sub = function(a, b) return vec(a.x - b.x, a.y - b.y, a.z - b.z) end,
        __len = function(a) return math.sqrt(a.x ^ 2 + a.y ^ 2 + a.z ^ 2) end,
    })
end

local PLAYER_PED, NPC, ME_ID, ME_SRC = 1, 100, 0, 5

---Mundo falso + natives. `w` muda o comportamento (no carro, dono, missão...). Devolve o log de chamadas.
---Com w.async, CreateThread/SetTimeout viram corrotinas e o tempo só anda com env.run(ms) (duas expressões
---no mesmo ped ao mesmo tempo); sem ele, tudo roda na hora, em sequência.
local function install(w)
    local log, saved, clock = {}, {}, 0
    local handlers, exported = {}, {}
    local threads, current = {}, nil
    local function spawn(fn, wake) threads[#threads + 1] = { co = coroutine.create(fn), wake = wake } end
    local stamps = {}
    local function rec(name, ...)
        local c = { name, ... }
        log[#log + 1] = c
        stamps[c] = clock
    end
    local loaded = {}
    local natives = {
        GetConvarInt = function(name, d) if w.convars and w.convars[name] ~= nil then return w.convars[name] end return d end,
        GetCurrentResourceName = function() return "lw_bridge" end,
        AddEventHandler = function(name, fn) handlers[name] = fn end,
        GetGameTimer = function() return clock end,
        Wait = function(ms)
            if current then coroutine.yield(clock + math.max(ms, 1)) else clock = clock + math.max(ms, 1) end
        end,
        CreateThread = function(fn) if w.async then spawn(fn, clock) else fn() end end,
        SetTimeout = function(ms, fn) if w.async then spawn(fn, clock + ms) else fn() end end,
        AddStateBagChangeHandler = function(key, _, fn) handlers[key] = fn end,
        exports = function(name, fn) exported[name] = fn end,
        RegisterCommand = function() end,
        print = function() w.printed = (w.printed or 0) + 1 end,
        DoesAnimDictExist = function(d) return not (w.no_dict and w.no_dict[d]) end,
        RequestAnimDict = function(d) rec('RequestAnimDict', d); loaded[d] = true end,
        HasAnimDictLoaded = function(d) return loaded[d] == true end,
        RemoveAnimDict = function(d) rec('RemoveAnimDict', d); loaded[d] = nil end,
        RequestClipSet = function(s) rec('RequestClipSet', s); loaded[s] = true end,
        HasClipSetLoaded = function(s) return loaded[s] == true end,
        RemoveClipSet = function(s) rec('RemoveClipSet', s); loaded[s] = nil end,
        GetAnimDuration = function(dict, anim) return (w.missing and w.missing[anim]) and 0.0 or 1.5 end,
        PlayPedAmbientSpeechNative = function(_, name, param) rec('Speech', name, param) end,
        IsAmbientSpeechPlaying = function() return true end,
        IsPedInAnyVehicle = function() return w.in_car == true end,
        GetEntitySpeed = function() return w.speed or 0.0 end,
        IsPedRagdoll = function() return false end,
        IsPedInMeleeCombat = function() return false end,
        IsPedFleeing = function() return w.fleeing == true end,
        IsPedUsingAnyScenario = function() return w.scenario == true end,
        IsPedInCombat = function() return w.combat == true end,
        NetworkDoesNetworkIdExist = function() return w.net_missing ~= true end,
        Entity = function() return { state = w.state or {} } end,
        NetworkGetEntityIsNetworked = function() return true end,
        NetworkGetEntityOwner = function() return w.owner == false and 9 or ME_ID end,
        NetworkRequestControlOfEntity = function() rec('RequestControl') end,
        NetworkHasControlOfEntity = function()
            if w.lose_at and clock >= w.lose_at then return false end -- a posse migra no meio
            return w.control ~= false
        end,
        PlayerId = function() return ME_ID end,
        PlayerPedId = function() return PLAYER_PED end,
        GetPlayerServerId = function() return w.other_client and 99 or ME_SRC end,
        GetPlayerFromServerId = function(src) return src == ME_SRC and ME_ID or -1 end,
        GetPlayerPed = function() return PLAYER_PED end,
        SetFacialIdleAnimOverride = function(_, anim) rec('Face', anim) end,
        ClearFacialIdleAnimOverride = function() rec('ClearFace') end,
        PlayFacialAnim = function(_, anim, dict) rec('Mouth', anim, dict) end,
        TaskLookAtEntity = function(_, target, ms) rec('Look', target, ms) end,
        TaskClearLookAt = function() rec('ClearLook') end,
        TaskTurnPedToFaceEntity = function(_, target) rec('Turn', target) end,
        IsPedMale = function() return w.female ~= true end,
        TaskPlayAnim = function(_, dict, anim, _bi, _bo, _d, flag) rec('Anim', dict, anim, flag) end,
        StopAnimTask = function(_, dict, anim) rec('StopAnim', dict, anim) end,
        SetPedMovementClipset = function(_, s) rec('Walk', s) end,
        ResetPedMovementClipset = function() rec('ResetWalk') end,
        GetEntityFromStateBagName = function() return NPC end,
        DoesEntityExist = function(e) return (e == NPC and not w.gone) or e == PLAYER_PED end,
        RegisterKeyMapping = function() end,
        RegisterNetEvent = function(name, fn) if fn then handlers[name] = fn end end,
        TriggerEvent = function(name, ...) if handlers[name] then handlers[name](...) end end,
        BeginTextCommandPrint = function() end,
        AddTextComponentSubstringPlayerName = function(t) w.pending_text = t end,
        EndTextCommandPrint = function(ms) rec('Caption', w.pending_text, ms) end,
        NetworkDoesEntityExistWithNetworkId = function() return true end,
        NetworkGetEntityFromNetworkId = function() return NPC end,
        IsEntityAPed = function() return true end,
        IsPedAPlayer = function(e) return e == PLAYER_PED end,
        GetEntityCoords = function(e) return e == NPC and vec(w.dist or 3, 0, 0) or vec(0, 0, 0) end,
        IsPedDeadOrDying = function() return w.dead == true end,
        IsEntityAMissionEntity = function() return w.mission == true end,
        IsPedWalking = function() return w.walking == true end,
        IsPedRunning = function() return false end,
        SetBlockingOfNonTemporaryEvents = function(_, on) rec('BlockEvents', on) end,
        SetPedKeepTask = function(_, on) rec('KeepTask', on) end,
        ClearPedTasks = function() rec('ClearTasks') end,
        TaskWanderStandard = function() rec('Wander') end,
        GetGamePool = function() return {} end,
    }
    for k, v in pairs(natives) do
        saved[k] = rawget(_G, k)
        _G[k] = v
    end
    dofile('client/expression.lua')
    local env = { log = log, handlers = handlers, world = w, exported = exported }
    function env.restore()
        for k in pairs(natives) do _G[k] = saved[k] end
    end
    function env.calls(name)
        local out = {}
        for _, c in ipairs(log) do if c[1] == name then out[#out + 1] = c end end
        return out
    end
    function env.at(call) return stamps[call] end
    function env.bag(value) handlers[Expression.BAG]('entity:100', Expression.BAG, value) end
    ---Roda as corrotinas por `ms` de jogo, na ordem do relógio.
    function env.run(ms)
        local stop = clock + ms
        while true do
            local best
            for i, t in ipairs(threads) do
                if t.wake <= stop and (not best or t.wake < threads[best].wake) then best = i end
            end
            if not best then break end
            local t = threads[best]
            if t.wake > clock then clock = t.wake end
            current = t.co
            local ok, res = coroutine.resume(t.co)
            current = nil
            if not ok then error(res) end
            if coroutine.status(t.co) == 'dead' then table.remove(threads, best) else t.wake = res end
        end
        if stop > clock then clock = stop end
    end
    function env.count(name, dict)
        local n = 0
        for _, c in ipairs(log) do if c[1] == name and c[2] == dict then n = n + 1 end end
        return n
    end
    return env
end

describe('aplicador do cliente (client/expression.lua)', function()
    local env
    after_each(function() if env then env.restore() end end)

    local talk = { seq = 1, tone = 'saudacao', speech = { 'GENERIC_HI' }, target_src = ME_SRC, duration_ms = 4000, talking = true }

    it('a pé, dono e parado, vizinho (não é o alvo): boca, rosto, olhar, virada e gesto; libera tudo no fim', function()
        env = install({ other_client = true })
        env.bag(talk)
        assert.are.equal(0, #env.calls('Speech')) -- a fala ambiente só toca no jogador alvo
        assert.are.equal('mood_happy_1', env.calls('Face')[1][2])
        assert.is_truthy(#env.calls('Mouth') >= 2) -- a boca é repetida durante a legenda
        assert.are.equal(PLAYER_PED, env.calls('Look')[1][2])
        assert.are.equal(1, #env.calls('Turn'))
        local anim = env.calls('Anim')[1]
        assert.are.same({ 'Anim', 'gestures@m@standing@casual', 'gesture_hello', Expression.FLAG_GESTURE }, anim)
        assert.are.equal(1, #env.calls('ClearFace'))
        assert.are.equal(1, #env.calls('ClearLook'))
        assert.are.equal(1, #env.calls('StopAnim'))
        -- cada dicionário pedido foi liberado
        assert.are.equal(#env.calls('RequestAnimDict'), #env.calls('RemoveAnimDict'))
        assert.are.equal(1, #env.calls('Walk'))
        assert.are.equal(1, #env.calls('ResetWalk'))
        assert.are.equal(#env.calls('RequestClipSet'), #env.calls('RemoveClipSet'))
        assert.are.equal(0, #env.calls('ClearTasks')) -- ped do mundo nunca é limpo
    end)

    it('no carro: só boca, rosto e olhar (sem virada, gesto, postura nem ClearPedTasks)', function()
        env = install({ in_car = true, other_client = true })
        env.bag(talk)
        assert.is_truthy(#env.calls('Mouth') >= 1)
        assert.are.equal(1, #env.calls('Face'))
        assert.are.equal(1, #env.calls('Look'))
        assert.are.equal(0, #env.calls('Turn'))
        assert.are.equal(0, #env.calls('Anim'))
        assert.are.equal(0, #env.calls('Walk'))
        assert.are.equal(0, #env.calls('ClearTasks'))
    end)

    it('sem ser o dono: rosto e boca sim, tarefas não; fala só no jogador alvo', function()
        env = install({ owner = false, other_client = true })
        env.bag(talk)
        assert.are.equal(1, #env.calls('Face'))
        assert.is_truthy(#env.calls('Mouth') >= 1)
        assert.are.equal(0, #env.calls('Look'))
        assert.are.equal(0, #env.calls('Turn'))
        assert.are.equal(0, #env.calls('Anim'))
        env.restore()
        env = install({})
        env.bag({ seq = 2, tone = 'saudacao', speech = { 'GENERIC_HI' }, target_src = 77, duration_ms = 2000 })
        assert.are.equal(0, #env.calls('Speech'))
    end)

    it('ped andando não vira; gesto usa o primeiro que existir; feminino usa gestures@f', function()
        env = install({ speed = 2.0, female = true, missing = { gesture_why = true }, other_client = true })
        env.bag({ seq = 3, tone = 'reclamar', target_src = ME_SRC, duration_ms = 2000, talking = true })
        assert.are.equal(0, #env.calls('Turn'))
        assert.are.same({ 'Anim', 'gestures@f@standing@casual', 'gesture_what_hard', Expression.FLAG_GESTURE }, env.calls('Anim')[1])
        assert.are.equal(0, #env.calls('Walk')) -- jeito de andar só masculino
    end)

    it('segurança em alerta, parado: braços cruzados depois do gesto, em laço na parte de cima', function()
        env = install({})
        env.bag({ seq = 4, kind = 'guard_alert', target_src = ME_SRC })
        local anims = env.calls('Anim')
        assert.are.equal('gesture_hand_down', anims[1][3])
        assert.are.same({ 'Anim', Expression.ARMS[1].dict, Expression.ARMS[1].anim, Expression.FLAG_POSTURE }, anims[2])
        assert.are.equal(2, #env.calls('StopAnim'))
        assert.are.equal(Expression.SPEECH_PARAM, env.calls('Speech')[1][3])
    end)

    it('sinal inválido ou longe demais é ignorado', function()
        env = install({})
        env.bag({ seq = 'x' })
        env.bag(nil)
        assert.are.equal(0, #env.log)
        env.restore()
        env = install({ dist = 500 })
        env.bag(talk)
        assert.are.equal(0, #env.calls('Face'))
        env.restore()
        -- net id que este cliente não conhece: sai na hora, sem esperar a entidade
        env = install({ net_missing = true })
        env.bag(talk)
        assert.are.equal(0, #env.log)
    end)

    it('o mesmo sinal de novo (o servidor restaurando o bag) não repete a expressão', function()
        env = install({})
        env.bag(talk)
        env.bag({ seq = 77, kind = 'insult', target_src = ME_SRC }) -- escrita forjada por um cliente
        env.bag(talk) -- restauração do servidor
        assert.are.equal(2, #env.calls('Face'))
        assert.are.equal('mood_happy_1', env.calls('Face')[1][2])
        assert.are.equal('mood_angry_1', env.calls('Face')[2][2])
        env.bag({ seq = 2, tone = 'recusar', target_src = ME_SRC, duration_ms = 2000 })
        assert.are.equal(3, #env.calls('Face'))
    end)

    it('expressão nova no mesmo ped solta os braços cruzados da anterior (nada fica em laço)', function()
        env = install({ async = true })
        local arms = Expression.ARMS[1].dict
        env.bag({ seq = 1, tone = 'reclamar', target_src = ME_SRC, duration_ms = 8000, talking = true })
        env.run(3000)
        assert.are.equal(1, env.count('Anim', arms)) -- cruzou os braços depois do gesto
        assert.are.equal(0, env.count('StopAnim', arms))
        env.bag({ seq = 2, kind = 'listen', target_src = ME_SRC })
        env.run(200)
        assert.are.equal(1, env.count('StopAnim', arms)) -- a escuta assumiu: braços soltos na hora
        env.run(30000)
        assert.are.equal(1, env.count('StopAnim', arms))
        assert.are.equal(1, env.count('Anim', arms))
        assert.are.equal(1, #env.calls('ClearFace')) -- só a escuta (a dona do ped) limpa o rosto
        assert.are.equal(#env.calls('RequestAnimDict'), #env.calls('RemoveAnimDict'))
        assert.are.equal(#env.calls('RequestClipSet'), #env.calls('RemoveClipSet'))
    end)

    it('ped do mundo (missão) só olha; vira só quando a ponte o deixou parado (lw:drive hold)', function()
        local cases = { { nil, 0 }, { { op = 'walk_to' }, 0 }, { { op = 'face' }, 0 }, { 'lixo', 0 }, { { op = 'hold' }, 1 } }
        for i, case in ipairs(cases) do
            env = install({ mission = true, state = { ['lw:drive'] = case[1] } })
            env.bag(talk)
            assert.are.equal(1, #env.calls('Look'), i)
            assert.are.equal(case[2], #env.calls('Turn'), i)
            assert.are.equal(0, #env.calls('ClearTasks'), i)
            env.restore()
            env = nil
        end
    end)

    it('react em ped ambiente: toma (trava eventos, limpa), expressa e devolve ao jogo', function()
        env = install({ walking = true })
        local react = env.exported.react
        assert.is_true(react(NPC, 'greet', PLAYER_PED))
        assert.are.same({ 'BlockEvents', true }, env.calls('BlockEvents')[1])
        assert.are.same({ 'KeepTask', true }, env.calls('KeepTask')[1])
        assert.are.equal(2, #env.calls('ClearTasks')) -- ao tomar e ao devolver
        assert.are.same({ 'KeepTask', false }, env.calls('KeepTask')[2])
        assert.are.same({ 'BlockEvents', false }, env.calls('BlockEvents')[2])
        assert.are.equal(1, #env.calls('Wander')) -- volta a passear
        assert.are.equal('GENERIC_HI', env.calls('Speech')[1][2])
        assert.are.equal('gesture_hello', env.calls('Anim')[1][3])
        -- cooldown por ped
        local ok, why = react(NPC, 'greet', PLAYER_PED)
        assert.is_false(ok)
        assert.are.equal('cooldown', why)
    end)

    it('react em ped do mundo (missão) não toma nem limpa; tipo e ped inválidos são recusados', function()
        env = install({ mission = true })
        local react = env.exported.react
        assert.is_true(react(NPC, 'stare'))
        assert.are.equal(0, #env.calls('ClearTasks'))
        assert.are.equal(0, #env.calls('KeepTask'))
        assert.are.equal(PLAYER_PED, env.calls('Look')[1][2]) -- alvo padrão: o jogador
        local ok, why = react(NPC, 'dance')
        assert.is_false(ok)
        assert.are.equal('invalid_kind', why)
        ok, why = react(NPC, 'listen')
        assert.are.equal('invalid_kind', why)
        ok, why = react(PLAYER_PED, 'greet')
        assert.are.equal('invalid_ped', why)
        ok, why = react(999, 'greet')
        assert.are.equal('invalid_ped', why)
    end)

    it('react recusa ped em cenário (banco), brigando ou fugindo', function()
        for _, flag in ipairs({ 'scenario', 'combat', 'fleeing' }) do
            env = install({ [flag] = true })
            local ok, why = env.exported.react(NPC, 'greet', PLAYER_PED)
            assert.is_false(ok, flag)
            assert.are.equal('ped_busy', why, flag)
            assert.are.equal(0, #env.log, flag)
            env.restore()
            env = nil
        end
    end)

    it('react devolve o ped pedindo a posse de novo e sempre passeando; sem posse na volta, não mexe', function()
        env = install({ owner = false })
        assert.is_true(env.exported.react(NPC, 'stare', PLAYER_PED))
        assert.is_truthy(#env.calls('RequestControl') >= 2) -- ao tomar e ao devolver
        assert.are.equal(2, #env.calls('ClearTasks'))
        assert.are.equal(1, #env.calls('Wander'))
        assert.are.same({ 'KeepTask', false }, env.calls('KeepTask')[2])
        env.restore()
        env = install({ owner = false, lose_at = 1000 })
        assert.is_true(env.exported.react(NPC, 'stare', PLAYER_PED))
        assert.are.equal(1, #env.calls('ClearTasks')) -- só ao tomar
        assert.are.equal(0, #env.calls('Wander'))
        assert.are.equal(1, #env.calls('KeepTask'))
    end)

    it('react substituído no meio: volta a passear sem ClearPedTasks por cima da expressão nova', function()
        env = install({ async = true })
        assert.is_true(env.exported.react(NPC, 'greet', PLAYER_PED))
        env.run(1000)
        env.bag({ seq = 9, kind = 'listen', target_src = ME_SRC })
        env.run(30000)
        assert.are.equal(1, #env.calls('ClearTasks')) -- só ao tomar
        assert.are.equal(1, #env.calls('Wander'))
        assert.are.same({ 'KeepTask', false }, env.calls('KeepTask')[2])
        assert.are.same({ 'BlockEvents', false }, env.calls('BlockEvents')[2])
    end)

    it('react sem controle do ped ambiente: só rosto e fala, sem tarefas', function()
        env = install({ owner = false, control = false })
        assert.is_true(env.exported.react(NPC, 'scowl', PLAYER_PED))
        assert.are.equal(1, #env.calls('Face'))
        assert.are.equal(0, #env.calls('ClearTasks'))
        assert.are.equal(0, #env.calls('Anim'))
        assert.is_truthy(#env.calls('RequestControl') >= 1)
    end)
end)

-- ---------------------------------------------------------------------------
-- Servidor: server/expression.lua (grava, limpa e guarda o bag) e o caminho expressed do server/talk.lua
-- ---------------------------------------------------------------------------
describe('same_signal', function()
    it('compara chaves e a fala item a item', function()
        local a = { seq = 1, tone = 'saudacao', speech = { 'GENERIC_HI', 'CHAT_STATE' }, target_src = 5 }
        assert.is_true(Expression.same_signal(a, { seq = 1, tone = 'saudacao', speech = { 'GENERIC_HI', 'CHAT_STATE' }, target_src = 5 }))
        assert.is_false(Expression.same_signal(a, { seq = 1, tone = 'xingar', speech = { 'GENERIC_HI', 'CHAT_STATE' }, target_src = 5 }))
        assert.is_false(Expression.same_signal(a, { seq = 1, tone = 'saudacao', speech = { 'GENERIC_HI' }, target_src = 5 }))
        assert.is_false(Expression.same_signal(a, { seq = 1, tone = 'saudacao', speech = { 'GENERIC_HI', 'CHAT_STATE' }, target_src = 5, kind = 'insult' }))
        assert.is_false(Expression.same_signal(a, { seq = 1, tone = 'saudacao', speech = { 'GENERIC_HI', 'CHAT_STATE', x = 1 }, target_src = 5 }))
        assert.is_false(Expression.same_signal(a, nil))
        assert.is_false(Expression.same_signal(nil, nil))
    end)
end)

local SRV_NPC, SRV_NET, CAR_NET = 400, 7, 8

---w.handler_first: o handler roda ANTES de o valor ser gravado (o FiveM pode fazer assim); senão, depois.
local function install_server(w)
    w = w or {}
    local saved, handlers, events, timeouts, store, sets = {}, {}, {}, {}, {}, 0
    local clock = 0
    local function write(ent, key, value)
        store[ent] = store[ent] or {}
        if w.handler_first then
            if handlers[key] then handlers[key]('entity:' .. ent, key, value) end
            store[ent][key] = value
        else
            store[ent][key] = value
            if handlers[key] then handlers[key]('entity:' .. ent, key, value) end
        end
    end
    local function set(ent, key, value)
        sets = sets + 1
        write(ent, key, value)
    end
    local natives = {
        GetConvarInt = function(name, d) if name == 'lw_expression_enabled' and w.disabled then return 0 end return d end,
        GetGameTimer = function() return clock end,
        NetworkGetEntityFromNetworkId = function(net) return net == SRV_NET and SRV_NPC or (net == CAR_NET and 500 or 0) end,
        DoesEntityExist = function(e) return (e == SRV_NPC or e == 500) and not w.gone end,
        GetEntityType = function(e) return e == SRV_NPC and 1 or 2 end,
        GetEntityFromStateBagName = function(bag) return tonumber(bag:match('^entity:(%d+)$')) or 0 end,
        AddStateBagChangeHandler = function(key, _, fn) handlers[key] = fn end,
        AddEventHandler = function(name, fn) events[name] = fn end,
        SetTimeout = function(ms, fn) timeouts[#timeouts + 1] = { at = clock + ms, fn = fn } end,
        Entity = function(ent)
            return { state = setmetatable({ set = function(_, k, v) set(ent, k, v) end },
                { __index = function(_, k) return store[ent] and store[ent][k] end }) }
        end,
    }
    for k, v in pairs(natives) do
        saved[k] = rawget(_G, k)
        _G[k] = v
    end
    local env = { M = dofile('server/expression.lua'), events = events }
    function env.restore() for k in pairs(natives) do _G[k] = saved[k] end end
    function env.value(ent) return store[ent] and store[ent][Expression.BAG] end
    function env.sets() return sets end
    ---Um cliente dono da entidade grava no bag (chega ao servidor replicado).
    function env.client_set(ent, value) write(ent, Expression.BAG, value) end
    function env.advance(ms)
        clock = clock + ms
        local i = 1
        while i <= #timeouts do
            if timeouts[i].at <= clock then table.remove(timeouts, i).fn() else i = i + 1 end
        end
    end
    return env
end

describe('servidor (server/expression.lua)', function()
    local env
    after_each(function() if env then env.restore() end end)

    it('grava o sinal no bag e limpa depois da duração (mais a folga)', function()
        env = install_server()
        assert.is_true(env.M.express(SRV_NET, { tone = 'saudacao', target_src = 5, duration_ms = 2000, talking = true }))
        local v = env.value(SRV_NPC)
        assert.are.equal(1, v.seq)
        assert.are.equal('saudacao', v.tone)
        assert.are.equal(5, v.target_src)
        env.advance(2999)
        assert.is_not_nil(env.value(SRV_NPC))
        env.advance(1)
        assert.is_nil(env.value(SRV_NPC))
    end)

    it('o prazo de um sinal velho não apaga o novo', function()
        env = install_server()
        env.M.express(SRV_NET, { tone = 'saudacao', duration_ms = 2000 })
        env.advance(1000)
        env.M.express(SRV_NET, { tone = 'recusar', duration_ms = 4000 })
        env.advance(2500) -- o prazo do primeiro passou
        assert.are.equal('recusar', env.value(SRV_NPC).tone)
        assert.are.equal(2, env.value(SRV_NPC).seq)
        env.advance(5000)
        assert.is_nil(env.value(SRV_NPC))
    end)

    it('recusa desligado, ped inválido e sinal inválido, sem gravar nada', function()
        env = install_server({ disabled = true })
        assert.are.equal('disabled', select(2, env.M.express(SRV_NET, { tone = 'neutro' })))
        env.restore()
        env = install_server()
        for _, net in ipairs({ 7.5, '7', 99, CAR_NET }) do
            local ok, why = env.M.express(net, { tone = 'neutro' })
            assert.is_false(ok)
            assert.are.equal('invalid_ped', why)
        end
        assert.are.equal('invalid_tone', select(2, env.M.express(SRV_NET, { tone = 'gritar' })))
        assert.are.equal('invalid_kind', select(2, env.M.express(SRV_NET, { kind = 'dance' })))
        assert.are.equal(0, env.sets())
        env.restore()
        env = install_server({ gone = true })
        assert.are.equal('invalid_ped', select(2, env.M.express(SRV_NET, { tone = 'neutro' })))
    end)

    it('reações respeitam o cooldown por ped; fala e escuta não', function()
        env = install_server()
        assert.is_true(env.M.express(SRV_NET, { kind = 'greet', target_src = 5 }))
        local ok, why = env.M.express(SRV_NET, { kind = 'stare', target_src = 5 })
        assert.is_false(ok)
        assert.are.equal('cooldown', why)
        assert.is_true(env.M.express(SRV_NET, { kind = 'listen', target_src = 5 }))
        assert.is_true(env.M.express(SRV_NET, { tone = 'neutro', target_src = 5 }))
        env.advance(Expression.REACT_COOLDOWN_MS)
        assert.is_true(env.M.express(SRV_NET, { kind = 'stare', target_src = 5 }))
    end)

    for _, first in ipairs({ false, true }) do
        it(('guarda: desfaz no tick seguinte o que um cliente grava no bag (handler %s da gravação)'):format(first and 'antes' or 'depois'), function()
            env = install_server({ handler_first = first })
            env.M.express(SRV_NET, { tone = 'saudacao', target_src = 5, duration_ms = 3000 })
            local mine = env.value(SRV_NPC)
            local sets = env.sets()
            local function forge(value)
                env.client_set(SRV_NPC, value)
                env.advance(0)
            end
            forge({ seq = 99, kind = 'insult', target_src = 5 })
            assert.is_true(Expression.same_signal(mine, env.value(SRV_NPC)))
            forge({ seq = mine.seq, tone = 'xingar', target_src = 5, duration_ms = 3000 })
            assert.is_true(Expression.same_signal(mine, env.value(SRV_NPC)))
            forge(nil)
            assert.is_true(Expression.same_signal(mine, env.value(SRV_NPC)))
            assert.are.equal(sets + 3, env.sets()) -- uma regravação por escrita forjada
            -- uma cópia idêntica (como chega replicada) fica e não gera regravação
            local copy = {}
            for k, v in pairs(mine) do copy[k] = v end
            forge(copy)
            assert.are.equal(copy, env.value(SRV_NPC))
            assert.are.equal(sets + 3, env.sets())
            -- duas escritas no mesmo tick: uma correção só, com o valor que ficou
            env.client_set(SRV_NPC, { seq = 98, kind = 'stare' })
            env.client_set(SRV_NPC, { seq = 97, kind = 'scowl' })
            env.advance(0)
            assert.is_true(Expression.same_signal(mine, env.value(SRV_NPC)))
            assert.are.equal(sets + 4, env.sets())
            env.advance(5000)
            assert.is_nil(env.value(SRV_NPC))
            forge({ seq = 100, kind = 'insult', target_src = 5 })
            assert.is_nil(env.value(SRV_NPC))
            -- entidade removida: o servidor esquece o sinal dela
            env.M.express(SRV_NET, { tone = 'neutro', duration_ms = 3000 })
            env.events.entityRemoved(SRV_NPC)
            forge({ seq = 101, kind = 'insult' })
            assert.is_nil(env.value(SRV_NPC))
        end)
    end
end)

describe('conversa: caminho expressed (server/talk.lua)', function()
    local NPC_ID = '7f9281d9-7592-4eb6-b7d1-01cd9b44c139'
    local env
    after_each(function() if env then env.restore() end end)

    local function install_talk(w)
        local saved, net, log, handlers = {}, {}, {}, {}
        local prev = package.loaded['server.expression']
        package.loaded['server.expression'] = {
            express = function(ped_net, spec)
                log[#log + 1] = { 'express', ped_net, spec }
                if w.express_fails then return false, 'invalid_ped' end
                return true
            end,
        }
        local natives = {
            GetConvarInt = function(name, d) if name == 'lw_talk_enabled' then return 1 end return d end,
            GetConvar = function(_, d) return d end,
            GetGameTimer = function() return 0 end,
            RegisterNetEvent = function(name, fn) net[name] = fn end,
            AddEventHandler = function() end,
            TriggerClientEvent = function(name, src, ...) log[#log + 1] = { name, src, ... } end,
            GetPlayerPed = function() return 1 end,
            DoesEntityExist = function() return true end,
            GetEntityCoords = function() return { x = 0.0, y = 0.0, z = 30.0 } end,
            GetEntityHeading = function() return 0.0 end,
            GetVehiclePedIsIn = function() return 0 end,
            lib = { notify = function(_, n) log[#log + 1] = { 'notify', n.description } end },
            source = 5,
        }
        for k, v in pairs(natives) do
            saved[k] = rawget(_G, k)
            _G[k] = v
        end
        local Talk = dofile('server/talk.lua')
        local entry = { citizen_id = NPC_ID, number = '5550000001', display_name = 'Carlos' }
        Talk.start({
            emit = function() end,
            dispatcher = { register = function(_, t, fn) handlers[t] = fn end },
            log = function() end,
            directory = { by_citizen = function(_, cid) return cid == NPC_ID and entry or nil end },
            get_citizenid = function() return 'ABC123' end,
            get_source = function(cid) return cid == 'ABC123' and 5 or nil end,
            npcs = function() return { { citizen_id = NPC_ID, coords = { x = 2.0, y = 0.0, z = 30.0 } } } end,
            ped_net_of = function() return w.ped_net end,
        })
        local env = { log = log, net = net, handlers = handlers }
        function env.restore()
            for k in pairs(natives) do _G[k] = saved[k] end
            package.loaded['server.expression'] = prev
        end
        function env.of(name)
            local out = {}
            for _, c in ipairs(log) do if c[1] == name then out[#out + 1] = c end end
            return out
        end
        function env.say()
            return handlers['npc.say']({ payload = { npc_citizen_id = NPC_ID, to_citizenid = 'ABC123', text = 'Oi! Tudo bem?', tone = 'saudacao' } })
        end
        return env
    end

    it('npc.say com o ped em rede: expressa pelo tom durante a legenda e avisa o cliente (expressed)', function()
        env = install_talk({ ped_net = 77 })
        local status, _, data = env.say()
        assert.are.equal('ok', status)
        assert.is_true(data.spoke)
        local call = env.of('express')[1]
        assert.are.equal(77, call[2])
        assert.are.equal('saudacao', call[3].tone)
        assert.are.equal(5, call[3].target_src)
        assert.is_true(call[3].talking)
        assert.is_truthy(call[3].duration_ms > Expression.TAIL_MS)
        local say = env.of('lw_bridge:talk:say')[1]
        assert.are.equal(5, say[2])
        assert.is_true(say[3].expressed)
        assert.are.same(call[3].speech, say[3].speech)
    end)

    it('npc.say: se a expressão falhar, o cliente fala sozinho (expressed false); sem ped, nem tenta', function()
        env = install_talk({ ped_net = 77, express_fails = true })
        env.say()
        assert.is_false(env.of('lw_bridge:talk:say')[1][3].expressed)
        env.restore()
        env = install_talk({})
        local _, _, data = env.say()
        assert.are.equal(0, #env.of('express'))
        assert.is_false(env.of('lw_bridge:talk:say')[1][3].expressed)
        assert.is_false(data.spoke)
    end)

    it('npc.say de NPC fora do diretório: a legenda usa o speaker_name do motor; no diretório, vale o nome de lá', function()
        env = install_talk({})
        local ghost = '22222222-2222-4222-8222-222222222222'
        env.handlers['npc.say']({ payload = { npc_citizen_id = ghost, to_citizenid = 'ABC123', text = 'Oi!', tone = 'saudacao', speaker_name = 'Marta' } })
        local say = env.of('lw_bridge:talk:say')[1][3]
        assert.are.equal('Marta', say.name)
        assert.are.equal('Marta: Oi!', say.parts[1].text)
        env.handlers['npc.say']({ payload = { npc_citizen_id = NPC_ID, to_citizenid = 'ABC123', text = 'Oi!', tone = 'saudacao', speaker_name = 'Outro' } })
        assert.are.equal('Carlos', env.of('lw_bridge:talk:say')[2][3].name)
        -- sem nenhum dos dois: sem prefixo
        env.handlers['npc.say']({ payload = { npc_citizen_id = ghost, to_citizenid = 'ABC123', text = 'Oi!', tone = 'saudacao' } })
        local bare = env.of('lw_bridge:talk:say')[3][3]
        assert.is_nil(bare.name)
        assert.are.equal('Oi!', bare.parts[1].text)
    end)

    it('abrir a conversa: o NPC escuta (listen no jogador) antes da caixa de texto', function()
        env = install_talk({ ped_net = 77 })
        env.net['lw_bridge:talk:open']()
        assert.are.equal('express', env.log[1][1])
        assert.are.same({ kind = 'listen', target_src = 5 }, env.log[1][3])
        assert.are.equal('lw_bridge:talk:prompt', env.log[2][1])
        assert.are.equal('Carlos', env.log[2][4])
        env.restore()
        env = install_talk({})
        env.net['lw_bridge:talk:open']()
        assert.are.equal(0, #env.of('express'))
        assert.are.equal(1, #env.of('lw_bridge:talk:prompt'))
    end)
end)

-- ---------------------------------------------------------------------------
-- Fala sincronizada com a legenda: duração, fila sem sobreposição, convar da fala ambiente, carro
-- ---------------------------------------------------------------------------
describe('fala sincronizada: lógica pura', function()
    local Speech = require 'modules.talk.speech'

    it('a duração da boca é a soma das partes da legenda (a mesma conta do plano), presa entre o piso e o teto por parte', function()
        local long = Speech.plan({ text = ('palavra '):rep(40), tone = 'neutro' }, 'Carlos')
        assert.is_true(#long.parts > 1)
        assert.are.equal(long.total_ms, Expression.parts_ms(long.parts))
        local short = Speech.plan({ text = 'oi', tone = 'neutro' })
        assert.are.equal(Speech.MIN_MS, Expression.parts_ms(short.parts))
        for _, p in ipairs(long.parts) do
            assert.is_true(p.ms >= Speech.MIN_MS and p.ms <= Speech.MAX_MS)
        end
        assert.are.equal(0, Expression.parts_ms(nil))
        assert.are.equal(3000, Expression.parts_ms({ { text = 'x' } }))
    end)

    it('linha do tempo: ordem preservada, sem sobreposição e com pausa entre as falas', function()
        local tl = Expression.timeline({ 2000, 5000, 3000 })
        assert.are.equal(3, #tl)
        for i = 1, #tl do
            assert.is_true(tl[i].stop > tl[i].start)
            if i > 1 then assert.are.equal(tl[i - 1].stop + Expression.LINE_GAP_MS, tl[i].start) end
        end
    end)

    it('fila FIFO: devolve na ordem e, cheia, descarta a fala NOVA (não a linha 1 do diálogo)', function()
        local q = Expression.Lines.new(3)
        local accepted = {}
        for i = 1, 5 do accepted[i] = q:push(i, 0) end
        assert.are.same({ true, true, true, false, false }, accepted)
        assert.are.equal(3, q:size())
        assert.are.same({ 1, 2, 3 }, { q:pop(0), q:pop(0), q:pop(0) })
        assert.is_nil(q:pop(0))
    end)

    it('fila FIFO: o tempo das falas à frente não conta para o TTL; só o atraso sobre o início projetado', function()
        local q = Expression.Lines.new(6, 30000)
        q:push('longa', 0, 38000)
        q:push('curta', 0, 2000) -- poderia começar em 38 s
        assert.are.equal('longa', q:pop(0))
        assert.are.equal('curta', q:pop(38000)) -- na hora projetada: toca
        q:push('x', 100000, 2000)
        q:push('y', 100000, 2000) -- projetada p/ 102000
        q:pop(100000)
        assert.is_nil(q:pop(140000)) -- 38 s depois do início projetado: pulada
    end)

    it('fila FIFO: pula a fala parada além do TTL', function()
        local q = Expression.Lines.new(6, 30000)
        q:push('velha', 0)
        q:push('nova', 20000)
        assert.are.equal('nova', q:pop(31000))
        assert.is_nil(q:pop(31000))
    end)

    it('gestos seguem o tom: xingar começa pelo do tom e nunca usa pleased/aceno; guarda só os contidos', function()
        local g = Expression.talk_gestures('xingar')
        assert.are.equal(Expression.TONE_GESTURE.xingar[1], g[1])
        for _, name in ipairs(g) do
            assert.is_falsy(name == 'gesture_pleased' or name:find('nod_yes'))
        end
        assert.are.equal('gesture_hello', Expression.talk_gestures('saudacao')[1])
        for _, name in ipairs(Expression.talk_gestures('saudacao', nil, 'guarda')) do
            assert.is_falsy(name == 'gesture_hello' or name == 'gesture_pleased')
        end
        assert.is_true(#Expression.talk_gestures(nil) > 0) -- sem tom: neutro
    end)

    it('captioned: só target ou all entra no sinal', function()
        assert.are.equal('all', assert(Expression.signal(1, { tone = 'neutro', captioned = 'all' })).captioned)
        assert.is_nil(Expression.signal(1, { tone = 'neutro', captioned = 'sim' }))
        assert.is_nil(assert(Expression.signal(1, { tone = 'neutro' })).captioned)
    end)

    it('rosto parado: o dicionário do sexo do ped vem primeiro', function()
        assert.are.equal('facials@gen_male@base', Expression.facial_idle_candidates(true)[1].dict)
        assert.are.equal('facials@gen_female@base', Expression.facial_idle_candidates(false)[1].dict)
    end)

    it('plano da fala: a pé tem gestos; no carro só o rosto; ambiente desligada por padrão', function()
        local foot = Expression.talk_plan({ ms = 4000 })
        assert.is_true(foot.mouth)
        assert.is_true(foot.gestures)
        assert.is_true(#foot.gesture_anims > 0)
        assert.is_false(foot.ambient)
        local car = Expression.talk_plan({ ms = 4000, in_vehicle = true })
        assert.is_true(car.mouth)
        assert.is_false(car.gestures)
        assert.are.same({}, car.gesture_anims)
        assert.is_true(Expression.talk_plan({ ms = 4000, ambient = true }).ambient)
        assert.is_false(Expression.talk_plan({ ms = 0, ambient = true }).mouth)
    end)
end)

describe('fala sincronizada: aplicador (speak_line)', function()
    local env
    after_each(function() if env then env.restore() end end)

    local function speak(ms, opts) env.handlers['lw_bridge:expr:speak'](NPC, ms, opts) end
    local function idle_calls() -- volta ao rosto parado
        local n = 0
        for _, c in ipairs(env.calls('Mouth')) do if c[2] == 'mood_normal_1' then n = n + 1 end end
        return n
    end

    it('boca e gesto durante todo o tempo da legenda; no fim solta o clipe, para o gesto e libera os dicionários', function()
        env = install({ async = true })
        speak(5000, { speech = { 'GENERIC_HI' } })
        env.run(4500)
        assert.is_true(#env.calls('Mouth') >= 3) -- reaplicada enquanto a legenda corre
        assert.are.equal('mic_chatter', env.calls('Mouth')[1][2])
        assert.are.equal(0, idle_calls())
        assert.is_true(#env.calls('Anim') >= 1)
        assert.are.equal(Expression.FLAG_GESTURE, env.calls('Anim')[1][4])
        env.run(1000)
        assert.are.equal(1, idle_calls())
        assert.are.equal(#env.calls('Anim'), #env.calls('StopAnim'))
        assert.are.equal(#env.calls('RequestAnimDict'), #env.calls('RemoveAnimDict'))
        -- o rosto parado volta no fim da legenda, não antes
        local idle
        for _, c in ipairs(env.calls('Mouth')) do if c[2] == 'mood_normal_1' then idle = c end end
        assert.is_true(env.at(idle) >= 5000 and env.at(idle) <= 5200)
    end)

    it('convar lw_talk_ambient_speech desligada (padrão): nenhuma fala ambiente em inglês', function()
        env = install({ async = true })
        speak(3000, { speech = { 'GENERIC_HI', 'CHAT_STATE' } })
        env.run(4000)
        assert.are.equal(0, #env.calls('Speech'))
        assert.is_true(#env.calls('Mouth') >= 1) -- a boca fala do mesmo jeito
    end)

    it('convar ligada: a fala ambiente toca uma só vez, no início, como dica vocal', function()
        env = install({ async = true, convars = { lw_talk_ambient_speech = 1 } })
        speak(6000, { speech = { 'GENERIC_HI' } })
        env.run(7000)
        assert.are.equal(1, #env.calls('Speech'))
        assert.are.equal('GENERIC_HI', env.calls('Speech')[1][2])
        assert.is_true(env.at(env.calls('Speech')[1]) <= 300)
        assert.is_true(#env.calls('Mouth') >= 3)
    end)

    it('no carro: só o rosto (boca), nenhum gesto', function()
        env = install({ async = true, in_car = true })
        speak(4000)
        env.run(5000)
        assert.is_true(#env.calls('Mouth') >= 2)
        assert.are.equal(0, #env.calls('Anim'))
    end)

    it('sem ser o dono do ped: boca sim, gesto não (tarefa é do dono)', function()
        env = install({ async = true, owner = false })
        speak(4000)
        env.run(5000)
        assert.is_true(#env.calls('Mouth') >= 2)
        assert.are.equal(0, #env.calls('Anim'))
    end)

    it('ped some no meio (despawn): para na hora, sem laço preso, e libera os dicionários', function()
        env = install({ async = true })
        speak(8000)
        env.run(2000)
        local before = #env.calls('Mouth')
        env.world.gone = true
        env.run(10000)
        assert.is_true(#env.calls('Mouth') <= before + 1)
        assert.are.equal(#env.calls('RequestAnimDict'), #env.calls('RemoveAnimDict'))
    end)

    it('fala interrompida pelo evento stop: gesto parado, sem boca depois', function()
        env = install({ async = true })
        speak(8000)
        env.run(2000)
        env.handlers['lw_bridge:expr:stop'](NPC)
        local n = #env.calls('Mouth')
        env.run(9000)
        assert.are.equal(n, #env.calls('Mouth'))
        assert.are.equal(#env.calls('Anim'), #env.calls('StopAnim'))
        assert.are.equal(#env.calls('RequestAnimDict'), #env.calls('RemoveAnimDict'))
    end)

    it('fala captioned no alvo: a boca e o gesto saem do state bag (a fila de legendas manda); rosto e olhar ficam', function()
        env = install({ async = true })
        env.bag({ seq = 1, tone = 'saudacao', speech = { 'GENERIC_HI' }, target_src = ME_SRC, duration_ms = 4000, talking = true, captioned = 'target' })
        env.run(5000)
        assert.are.equal(0, #env.calls('Mouth'))
        assert.are.equal(0, #env.calls('Speech'))
        assert.are.equal(1, #env.calls('Face'))
        assert.are.equal(1, #env.calls('Look'))
    end)
end)

describe('fala sincronizada: fila de falas (client/talk.lua)', function()
    local env
    after_each(function() if env then env.restore() end end)

    it('duas falas em sequência: legenda e boca de uma terminam antes da outra, com pausa, na ordem', function()
        env = install({ async = true })
        dofile('client/talk.lua')
        local say = env.handlers['lw_bridge:talk:say']
        say({ ped_net_id = 1, speech = { 'GENERIC_HI' }, parts = { { text = 'A: oi', ms = 2000 } } })
        say({ ped_net_id = 1, speech = { 'GENERIC_HI' }, parts = { { text = 'B: tudo bem?', ms = 3000 }, { text = 'B: e voce', ms = 2000 } } })
        env.run(15000)
        local caps = env.calls('Caption')
        assert.are.same({ 'A: oi', 'B: tudo bem?', 'B: e voce' }, { caps[1][2], caps[2][2], caps[3][2] })
        assert.is_true(env.at(caps[2]) >= env.at(caps[1]) + 2000 + Expression.LINE_GAP_MS)
        -- a boca da segunda fala só começa depois do rosto parado da primeira (sem sobreposição)
        local mouth, first_idle, second_start = env.calls('Mouth'), nil, nil
        for _, c in ipairs(mouth) do
            if c[2] == 'mood_normal_1' then
                if not first_idle then first_idle = c end
            elseif first_idle and not second_start then
                second_start = c
            end
        end
        assert.is_truthy(first_idle and second_start)
        assert.is_true(env.at(first_idle) <= env.at(second_start) - Expression.LINE_GAP_MS + 1)
        -- cada fala dura o tempo da sua legenda (A: 2 s; B: 5 s)
        local idles = {}
        for _, c in ipairs(mouth) do if c[2] == 'mood_normal_1' then idles[#idles + 1] = env.at(c) end end
        assert.are.equal(2, #idles)
        assert.is_true(idles[1] >= 2000 and idles[1] <= 2200)
        assert.is_true(idles[2] - env.at(second_start) >= 5000 and idles[2] - env.at(second_start) <= 5200)
    end)
end)

describe('fala sincronizada: corpo sem sobreposição e casos de borda', function()
    local env
    after_each(function() if env then env.restore() end end)

    local function speak(ms, opts) env.handlers['lw_bridge:expr:speak'](NPC, ms, opts) end
    local function flags()
        local f = {}
        for _, c in ipairs(env.calls('Anim')) do f[c[4]] = (f[c[4]] or 0) + 1 end
        return f
    end

    it('alvo e dono, tom reclamar: nenhum braço cruzado (flag 49) junto dos gestos da fala (flag 48)', function()
        env = install({ async = true })
        env.bag({ seq = 1, tone = 'reclamar', target_src = ME_SRC, duration_ms = 6000, talking = true, captioned = 'target' })
        speak(5400, { tone = 'reclamar' })
        env.run(7000)
        local f = flags()
        assert.is_nil(f[Expression.FLAG_POSTURE])
        assert.is_true((f[Expression.FLAG_GESTURE] or 0) >= 1)
        assert.are.equal(#env.calls('Anim'), #env.calls('StopAnim'))
        assert.are.equal(Expression.TONE_GESTURE.reclamar[1], env.calls('Anim')[1][3])
    end)

    it('aviso do segurança (guarda) de ponta a ponta: bag + talk:say, sem braço cruzado, gesto contido, legenda e boca', function()
        env = install({ async = true })
        dofile('client/talk.lua')
        env.bag({ seq = 1, tone = 'neutro', mood = 'serio', context = 'guarda', target_src = ME_SRC, duration_ms = 5000, talking = true, captioned = 'target' })
        env.handlers['lw_bridge:talk:say']({
            ped_net_id = 1, tone = 'neutro', context = 'guarda', mood = 'serio',
            parts = { { text = 'Segurança: Governador, não se afaste.', ms = 4000 } },
        })
        env.run(8000)
        assert.are.equal(1, #env.calls('Caption'))
        assert.is_true(#env.calls('Mouth') >= 2)
        assert.is_nil(flags()[Expression.FLAG_POSTURE])
        for _, c in ipairs(env.calls('Anim')) do assert.are.equal('gesture_hand_down', c[3]) end
        assert.are.equal(#env.calls('Anim'), #env.calls('StopAnim'))
    end)

    it('captioned all: todo cliente deixa a boca para a fila (não só o alvo)', function()
        env = install({ async = true, other_client = true })
        env.bag({ seq = 1, tone = 'saudacao', duration_ms = 4000, talking = true, captioned = 'all' })
        env.run(5000)
        assert.are.equal(0, #env.calls('Mouth'))
        assert.are.equal(0, #env.calls('Anim'))
    end)

    it('gesto do xingar: o do tom, nunca pleased', function()
        env = install({ async = true })
        speak(9000, { tone = 'xingar' })
        env.run(10000)
        assert.is_true(#env.calls('Anim') >= 2)
        for _, c in ipairs(env.calls('Anim')) do assert.are_not.equal('gesture_pleased', c[3]) end
        assert.are.equal('gesture_no_way', env.calls('Anim')[1][3])
    end)

    it('fala substituída no meio: dicionários e gestos equilibrados e o fim da antiga não fecha a boca da nova', function()
        env = install({ async = true })
        speak(5000)
        env.run(1000)
        speak(4000)
        env.run(7000)
        assert.are.equal(#env.calls('RequestAnimDict'), #env.calls('RemoveAnimDict'))
        assert.are.equal(#env.calls('Anim'), #env.calls('StopAnim'))
        local idle
        for _, c in ipairs(env.calls('Mouth')) do if c[2] == 'mood_normal_1' then idle = (idle or 0) + 1 end end
        assert.are.equal(1, idle)
    end)

    it('ped entra no carro no meio da fala: o gesto para e não volta', function()
        env = install({ async = true })
        speak(9000)
        env.run(1000)
        assert.is_true(#env.calls('Anim') >= 1)
        env.world.in_car = true
        env.run(300)
        assert.are.equal(#env.calls('Anim'), #env.calls('StopAnim'))
        local n = #env.calls('Anim')
        env.run(9000)
        assert.are.equal(n, #env.calls('Anim'))
        assert.is_true(#env.calls('Mouth') >= 4) -- a boca segue
    end)

    it('perde a posse do ped no meio: o gesto para, a boca segue', function()
        env = install({ async = true })
        speak(9000)
        env.run(1000)
        env.world.owner = false
        env.run(300)
        assert.are.equal(#env.calls('Anim'), #env.calls('StopAnim'))
        local n = #env.calls('Anim')
        env.run(9000)
        assert.are.equal(n, #env.calls('Anim'))
    end)

    it('ped morre no meio: para tudo, sem rosto parado forçado', function()
        env = install({ async = true })
        speak(9000)
        env.run(1000)
        env.world.dead = true
        env.run(9000)
        assert.are.equal(#env.calls('Anim'), #env.calls('StopAnim'))
        assert.are.equal(#env.calls('RequestAnimDict'), #env.calls('RemoveAnimDict'))
        for _, c in ipairs(env.calls('Mouth')) do assert.are_not.equal('mood_normal_1', c[2]) end
    end)

    it('onResourceStop com fala ativa: gesto parado e a boca não continua', function()
        env = install({ async = true })
        speak(9000)
        env.run(1000)
        env.handlers['onResourceStop']('lw_bridge')
        local n = #env.calls('Mouth')
        env.run(9000)
        assert.are.equal(#env.calls('Anim'), #env.calls('StopAnim'))
        assert.are.equal(n, #env.calls('Mouth'))
        assert.are.equal(#env.calls('RequestAnimDict'), #env.calls('RemoveAnimDict'))
        env.handlers['onResourceStop']('outro_recurso') -- recurso alheio: ignorado
    end)

    it('clipe de boca: sem mp_facial usa o segundo candidato (facials@gen_male@variations / speaking)', function()
        env = install({ async = true, no_dict = { mp_facial = true } })
        speak(3000)
        env.run(4000)
        assert.are.equal('speaking', env.calls('Mouth')[1][2])
        assert.are.equal('facials@gen_male@variations', env.calls('Mouth')[1][3])
    end)

    it('rosto parado: sem o primeiro dicionário usa o próximo; sem nenhum, avisa uma vez e não quebra', function()
        env = install({ async = true, no_dict = { ['facials@gen_male@base'] = true } })
        speak(3000)
        env.run(4000)
        local last = env.calls('Mouth')[#env.calls('Mouth')]
        assert.are.same({ 'Mouth', 'mood_normal_1', 'facials@gen_male@variations' }, last)
        env.restore()
        env = install({ async = true, no_dict = {
            ['facials@gen_male@base'] = true, ['facials@gen_male@variations'] = true, ['facials@gen_female@base'] = true,
        } })
        speak(3000)
        env.run(4000)
        speak(3000)
        env.run(4000)
        assert.are.equal(1, env.world.printed)
        for _, c in ipairs(env.calls('Mouth')) do assert.are_not.equal('mood_normal_1', c[2]) end
        assert.are.equal(#env.calls('RequestAnimDict'), #env.calls('RemoveAnimDict'))
    end)

    it('talk.lua: 8 falas de uma vez, a fila cheia descarta as NOVAS (toca 1 a 6, na ordem)', function()
        env = install({ async = true })
        dofile('client/talk.lua')
        for i = 1, 8 do
            env.handlers['lw_bridge:talk:say']({ ped_net_id = 1, parts = { { text = 'L' .. i, ms = 2000 } } })
        end
        env.run(40000)
        local texts = {}
        for _, c in ipairs(env.calls('Caption')) do texts[#texts + 1] = c[2] end
        -- as 8 chegam antes de a fila rodar: cabem 6, L7 e L8 caem
        assert.are.same({ 'L1', 'L2', 'L3', 'L4', 'L5', 'L6' }, texts)
    end)

    it('talk.lua: resposta longa (~38 s) seguida de fala curta: a curta toca (o tempo da anterior não conta)', function()
        env = install({ async = true })
        dofile('client/talk.lua')
        local long = {}
        for i = 1, 5 do long[i] = { text = 'parte ' .. i, ms = 7600 } end
        env.handlers['lw_bridge:talk:say']({ ped_net_id = 1, parts = long })
        env.handlers['lw_bridge:talk:say']({ ped_net_id = 1, parts = { { text = 'curta', ms = 2000 } } })
        env.run(60000)
        local caps = env.calls('Caption')
        assert.are.equal(6, #caps)
        assert.are.equal('curta', caps[6][2])
    end)

    it('talk.lua: diálogo de 4 falas de ~11 s em lote: todas tocam, em ordem', function()
        env = install({ async = true })
        dofile('client/talk.lua')
        for i = 1, 4 do
            env.handlers['lw_bridge:talk:say']({ ped_net_id = 1, parts = { { text = 'L' .. i .. 'a', ms = 5500 }, { text = 'L' .. i .. 'b', ms = 5500 } } })
        end
        env.run(80000)
        local texts = {}
        for _, c in ipairs(env.calls('Caption')) do texts[#texts + 1] = c[2] end
        assert.are.same({ 'L1a', 'L1b', 'L2a', 'L2b', 'L3a', 'L3b', 'L4a', 'L4b' }, texts)
    end)

    it('gesto de abertura (hello) não repete no meio da mesma fala', function()
        env = install({ async = true })
        env.handlers['lw_bridge:expr:speak'](NPC, 14000, { tone = 'saudacao' })
        env.run(15000)
        local hello = 0
        for _, c in ipairs(env.calls('Anim')) do if c[3] == 'gesture_hello' then hello = hello + 1 end end
        assert.are.equal(1, hello)
        assert.is_true(#env.calls('Anim') >= 3)
    end)

    it('talk.lua: sem ped (net id nulo), fora do alcance ou com a expressão desligada: só legenda', function()
        local function run_case(w, data)
            env = install(w)
            dofile('client/talk.lua')
            env.handlers['lw_bridge:talk:say'](data)
            env.run(5000)
            local caps, mouths = #env.calls('Caption'), #env.calls('Mouth')
            env.restore()
            return caps, mouths
        end
        local parts = { { text = 'oi', ms = 2000 } }
        local caps, mouths = run_case({ async = true }, { parts = parts })
        assert.are.same({ 1, 0 }, { caps, mouths })
        caps, mouths = run_case({ async = true, dist = 100 }, { ped_net_id = 1, parts = parts })
        assert.are.same({ 1, 0 }, { caps, mouths })
        caps, mouths = run_case({ async = true, convars = { lw_expression_enabled = 0 } }, { ped_net_id = 1, parts = parts })
        assert.are.same({ 1, 0 }, { caps, mouths })
        caps, mouths = run_case({ async = true, dist = 55 }, { ped_net_id = 1, parts = parts }) -- 60 m, como o state bag
        assert.are.same({ 1, 1 }, { caps, mouths >= 1 and 1 or 0 })
        env = nil
    end)
end)
