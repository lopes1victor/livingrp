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
local function install(w)
    local log, saved, clock = {}, {}, 0
    local handlers, exported = {}, {}
    local function rec(name, ...) log[#log + 1] = { name, ... } end
    local loaded = {}
    local natives = {
        GetConvarInt = function(_, d) return d end,
        GetGameTimer = function() return clock end,
        Wait = function(ms) clock = clock + math.max(ms, 1) end,
        CreateThread = function(fn) fn() end,
        SetTimeout = function(_, fn) fn() end,
        AddStateBagChangeHandler = function(key, _, fn) handlers[key] = fn end,
        exports = function(name, fn) exported[name] = fn end,
        RegisterCommand = function() end,
        print = function() end,
        DoesAnimDictExist = function() return true end,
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
        IsPedFleeing = function() return false end,
        NetworkGetEntityIsNetworked = function() return true end,
        NetworkGetEntityOwner = function() return w.owner == false and 9 or ME_ID end,
        NetworkRequestControlOfEntity = function() rec('RequestControl') end,
        NetworkHasControlOfEntity = function() return w.control ~= false end,
        PlayerId = function() return ME_ID end,
        PlayerPedId = function() return PLAYER_PED end,
        GetPlayerServerId = function() return ME_SRC end,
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
        DoesEntityExist = function(e) return e == NPC or e == PLAYER_PED end,
        IsEntityAPed = function() return true end,
        IsPedAPlayer = function(e) return e == PLAYER_PED end,
        GetEntityCoords = function(e) return e == NPC and vec(w.dist or 3, 0, 0) or vec(0, 0, 0) end,
        IsPedDeadOrDying = function() return false end,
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
    local env = { log = log, handlers = handlers, exported = exported }
    function env.restore()
        for k in pairs(natives) do _G[k] = saved[k] end
    end
    function env.calls(name)
        local out = {}
        for _, c in ipairs(log) do if c[1] == name then out[#out + 1] = c end end
        return out
    end
    function env.bag(value) handlers[Expression.BAG]('entity:100', Expression.BAG, value) end
    return env
end

describe('aplicador do cliente (client/expression.lua)', function()
    local env
    after_each(function() if env then env.restore() end end)

    local talk = { seq = 1, tone = 'saudacao', speech = { 'GENERIC_HI' }, target_src = ME_SRC, duration_ms = 4000, talking = true }

    it('a pé, dono e parado: fala, boca, rosto, olhar, virada e gesto; libera tudo no fim', function()
        env = install({})
        env.bag(talk)
        assert.are.same({ 'Speech', 'GENERIC_HI', Expression.SPEECH_PARAM }, env.calls('Speech')[1])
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

    it('no carro: só fala, boca, rosto e olhar (sem virada, gesto, postura nem ClearPedTasks)', function()
        env = install({ in_car = true })
        env.bag(talk)
        assert.are.equal(1, #env.calls('Speech'))
        assert.is_truthy(#env.calls('Mouth') >= 1)
        assert.are.equal(1, #env.calls('Face'))
        assert.are.equal(1, #env.calls('Look'))
        assert.are.equal(0, #env.calls('Turn'))
        assert.are.equal(0, #env.calls('Anim'))
        assert.are.equal(0, #env.calls('Walk'))
        assert.are.equal(0, #env.calls('ClearTasks'))
    end)

    it('sem ser o dono: rosto e boca sim, tarefas não; fala só no jogador alvo', function()
        env = install({ owner = false })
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
        env = install({ speed = 2.0, female = true, missing = { gesture_why = true } })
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
        assert.are.equal(1, #env.calls('Wander')) -- andava: volta a passear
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

    it('react sem controle do ped ambiente: só rosto e fala, sem tarefas', function()
        env = install({ owner = false, control = false })
        assert.is_true(env.exported.react(NPC, 'scowl', PLAYER_PED))
        assert.are.equal(1, #env.calls('Face'))
        assert.are.equal(0, #env.calls('ClearTasks'))
        assert.are.equal(0, #env.calls('Anim'))
        assert.is_truthy(#env.calls('RequestControl') >= 1)
    end)
end)
