-- lw_bridge (cliente): expressividade do NPC. Executa o plano de modules/talk/expression.lua com natives
-- do GTA: boca, rosto, olhar, virada, gesto e postura.
--  * State bag `lw:expr` (server/expression.lua grava; o servidor desfaz o que um cliente dono escrever):
--    cada cliente perto do ped aplica o sinal validado.
--    Rosto e boca aparecem para todos; olhar, virada, gesto e postura só no dono da entidade (tarefa de
--    ped é do dono). Sinal com `captioned` (fala do npc.say): a boca, o gesto e a fala ambiente opcional
--    NÃO saem do sinal, e sim do evento local lw_bridge:expr:speak que o client/talk.lua dispara a cada
--    legenda (speak_line), pelo tempo exato dela; o braço cruzado também fica de fora (o corpo é da fala).
--  * evento local lw_bridge:expr:speak (ped, ms, { speech?, tone?, mood?, context? }) e lw_bridge:expr:stop (ped).
--    (stop ainda sem chamador: API para o diálogo de rua interromper uma fala.)
--  * export react(ped, kind, target): reação curta num ped (ambiente do GTA ou do mundo), com cooldown.
--    Um ped ambiente é tomado por alguns segundos e devolvido ao jogo (ClearPedTasks, SetPedKeepTask false).
-- Nunca atrapalha a direção nem a tarefa a pé da ponte: no carro só boca, rosto e olhar (TaskLookAtEntity
-- é tarefa secundária); ped do mundo (entidade de missão, como os da ponte) nunca leva ClearPedTasks e só
-- vira de frente quando a ponte o deixou parado sem tarefa (lw:drive op 'hold'); fora isso, só olha.
-- Convars (replicadas, `setr`): lw_expression_enabled (1), lw_expression_debug (0: comando /lw_expr).

local Expression = require 'modules.talk.expression'

local RANGE_M = 60.0
local LOAD_TIMEOUT_MS = 1000
local CONTROL_TIMEOUT_MS = 500
local STEP_MS = 100
local MOUTH_STEP_MS = 1400
local STILL_SPEED = 0.6
local TURN_MS = 1200

local refs = Expression.Refs.new()
local cooldown = Expression.Cooldown.new(Expression.REACT_COOLDOWN_MS, Expression.REACT_MAX_ACTIVE)
local active = {} -- [ped] = geração da expressão em curso (a mais nova vence)
-- [ped] = { dict, anim, gen }: animação em laço (braços cruzados) tocando no ped. A expressão que assume
-- o ped para o laço da anterior; a dona para o seu no fim, mesmo substituída.
local loops = {}
local generation = 0
-- [bag] = últimos seq aplicados: o mesmo sinal de novo (o servidor restaurando o bag depois de uma
-- escrita de cliente) não repete a expressão.
local seen = {}
local SEEN_MAX = 4

local function already_seen(bag, seq)
    local list = seen[bag]
    if not list then
        list = {}
        seen[bag] = list
    end
    for _, s in ipairs(list) do if s == seq then return true end end
    list[#list + 1] = seq
    if #list > SEEN_MAX then table.remove(list, 1) end
    return false
end

local function enabled()
    return GetConvarInt('lw_expression_enabled', 1) == 1
end

-- ---------------------------------------------------------------------------
-- Recursos de animação (contagem de uso: carrega no primeiro, libera no último)
-- ---------------------------------------------------------------------------
local function wait_loaded(check)
    local t0 = GetGameTimer()
    while not check() do
        if GetGameTimer() - t0 > LOAD_TIMEOUT_MS then return false end
        Wait(0)
    end
    return true
end

local function acquire_dict(dict)
    if not DoesAnimDictExist(dict) then return false end
    if refs:acquire(dict) then RequestAnimDict(dict) end
    if wait_loaded(function() return HasAnimDictLoaded(dict) end) then return true end
    if refs:release(dict) then RemoveAnimDict(dict) end
    return false
end

local function release_dict(dict)
    if refs:release(dict) then RemoveAnimDict(dict) end
end

local function acquire_clipset(set)
    if refs:acquire('clip:' .. set) then RequestClipSet(set) end
    if wait_loaded(function() return HasClipSetLoaded(set) end) then return true end
    if refs:release('clip:' .. set) then RemoveClipSet(set) end
    return false
end

local function release_clipset(set)
    if refs:release('clip:' .. set) then RemoveClipSet(set) end
end

---Primeira animação da cadeia que existe no dicionário (já carregado). Devolve nome e duração (ms).
local function pick_anim(dict, anims)
    for _, anim in ipairs(anims) do
        local d = GetAnimDuration(dict, anim)
        if d and d > 0 then return anim, math.floor(d * 1000) end
    end
    return nil
end

-- ---------------------------------------------------------------------------
-- Camadas
-- ---------------------------------------------------------------------------
local function speak(ped, speech)
    for _, name in ipairs(speech.chain) do
        PlayPedAmbientSpeechNative(ped, name, speech.param)
        Wait(200)
        if IsAmbientSpeechPlaying(ped) then return true end
    end
    return false
end

local function is_still(ped)
    return not IsPedInAnyVehicle(ped, false) and GetEntitySpeed(ped) < STILL_SPEED and not IsPedRagdoll(ped)
        and not IsPedInMeleeCombat(ped) and not IsPedFleeing(ped)
end

local function stop_loop(ped, gen)
    local l = loops[ped]
    if not l or (gen and l.gen ~= gen) then return end
    loops[ped] = nil
    if DoesEntityExist(ped) then StopAnimTask(ped, l.dict, l.anim, 2.0) end
end

---Virar de frente troca a tarefa principal. Ped ambiente pode; ped do mundo (missão) só se for da ponte e
---ela o deixou parado sem tarefa (lw:drive op 'hold'): andar até o alvo, encarar, entrar ou descer não.
local function may_turn(ped)
    if not IsEntityAMissionEntity(ped) then return true end
    local st = Entity(ped).state['lw:drive']
    return type(st) == 'table' and st.op == 'hold'
end

local function can_drive_body(ped)
    if not NetworkGetEntityIsNetworked(ped) then return true end
    return NetworkGetEntityOwner(ped) == PlayerId()
end

---Executa o plano no ped. opts: { target?: entidade, speak?: bool, body?: bool, ambient?: bool }.
---Devolve a geração (para a reação saber quando terminou).
local function play(ped, plan, opts)
    generation = generation + 1
    local gen = generation
    active[ped] = gen
    stop_loop(ped)
    local function mine() return active[ped] == gen and DoesEntityExist(ped) end

    local t0 = GetGameTimer()
    local body = opts.body == true
    local target = opts.target
    local loaded = {}
    local gesture_anim, gesture_dict, gesture_end
    local arms_dict, arms_anim, arms_on = nil, nil, false
    local walk_set

    if plan.face then SetFacialIdleAnimOverride(ped, plan.face, 0) end
    if opts.speak and plan.speech then CreateThread(function() pcall(speak, ped, plan.speech) end) end
    local mouth = plan.mouth and acquire_dict(Expression.MOUTH.dict)
    if mouth then loaded[#loaded + 1] = Expression.MOUTH.dict end

    if body and target and DoesEntityExist(target) then
        if plan.look then TaskLookAtEntity(ped, target, plan.look.ms, 2048, 3) end
        if plan.turn and is_still(ped) and may_turn(ped) then
            TaskTurnPedToFaceEntity(ped, target, TURN_MS)
            Wait(TURN_MS // 2)
        end
    end

    if body and plan.gesture and not IsPedInAnyVehicle(ped, false) then
        local dict = Expression.gesture_dict(IsPedMale(ped))
        if acquire_dict(dict) then
            loaded[#loaded + 1] = dict
            local anim, ms = pick_anim(dict, plan.gesture.anims)
            if anim then
                TaskPlayAnim(ped, dict, anim, 4.0, -4.0, -1, plan.gesture.flag, 0.0, false, false, false)
                gesture_anim, gesture_dict, gesture_end = anim, dict, GetGameTimer() + ms
            end
        end
    end

    local posture = body and plan.posture or nil
    if posture and posture.walk and IsPedMale(ped) and acquire_clipset(posture.walk.male) then
        walk_set = posture.walk.male
        SetPedMovementClipset(ped, walk_set, 0.25)
    end

    local next_mouth = 0
    while mine() do
        local now = GetGameTimer()
        if now - t0 >= plan.duration_ms then break end
        if mouth and now >= next_mouth then
            PlayFacialAnim(ped, Expression.MOUTH.anim, Expression.MOUTH.dict)
            next_mouth = now + MOUTH_STEP_MS
        end
        -- Braços cruzados depois do gesto (ou logo, sem gesto), só a pé e parado.
        if posture and posture.arms and not arms_on and (not gesture_end or now >= gesture_end)
            and is_still(ped) then
            arms_on = true
            for _, a in ipairs(posture.arms) do
                if acquire_dict(a.dict) then
                    if GetAnimDuration(a.dict, a.anim) > 0 then
                        loaded[#loaded + 1] = a.dict
                        TaskPlayAnim(ped, a.dict, a.anim, 2.0, -2.0, -1, posture.arms_flag, 0.0, false, false, false)
                        arms_dict, arms_anim = a.dict, a.anim
                        loops[ped] = { dict = a.dict, anim = a.anim, gen = gen }
                        break
                    end
                    release_dict(a.dict)
                end
            end
        end
        Wait(STEP_MS)
    end

    -- Desfaz só o que é desta expressão: uma mais nova no mesmo ped já assumiu as camadas.
    if mine() then
        ClearFacialIdleAnimOverride(ped)
        if gesture_anim then StopAnimTask(ped, gesture_dict, gesture_anim, 2.0) end
        if body then TaskClearLookAt(ped) end
    end
    -- O laço dos braços para sempre no fim desta expressão, mesmo substituída (se ainda for o dela).
    if arms_anim then stop_loop(ped, gen) end
    for _, d in ipairs(loaded) do release_dict(d) end
    if walk_set then
        -- O jeito de andar segura mais um pouco e volta ao padrão do ped (se ninguém trocou de novo).
        local hold = posture.walk_hold_ms or 0
        SetTimeout(hold, function()
            if DoesEntityExist(ped) and (active[ped] == nil or active[ped] == gen) then ResetPedMovementClipset(ped, 0.25) end
            release_clipset(walk_set)
        end)
    end
    if active[ped] == gen then active[ped] = nil end
    return gen
end

-- ---------------------------------------------------------------------------
-- Fala sincronizada com a legenda (disparada por client/talk.lua, uma fala por vez)
-- ---------------------------------------------------------------------------
-- [ped] = { gen, dict?, anim? }: a fala em curso e o gesto que ela está tocando. Uma fala nova (ou o
-- stop) encerra a anterior na hora; o laço da anterior só limpa o que ainda é dela.
local speaking = {}
local warned_idle = false

local function stop_gesture(rec, ped)
    if rec.anim and DoesEntityExist(ped) then StopAnimTask(ped, rec.dict, rec.anim, 2.0) end
    rec.dict, rec.anim = nil, nil
end

local function stop_speaking(ped)
    local rec = speaking[ped]
    if not rec then return end
    speaking[ped] = nil
    stop_gesture(rec, ped)
end

---Boca (e, a pé, gestos leves) pelo tempo `ms`, do começo ao fim da legenda; depois solta o clipe e volta
---ao rosto parado. Fala ambiente em inglês só como dica no início e só com lw_talk_ambient_speech 1.
local function speak_line(ped, ms, opts)
    if not enabled() or type(ped) ~= 'number' or not DoesEntityExist(ped) or not IsEntityAPed(ped) then return end
    opts = type(opts) == 'table' and opts or {}
    stop_speaking(ped)
    local rec = {}
    speaking[ped] = rec
    local plan = Expression.talk_plan({
        ms = ms,
        in_vehicle = IsPedInAnyVehicle(ped, false),
        ambient = GetConvarInt('lw_talk_ambient_speech', 0) == 1,
        tone = opts.tone, mood = opts.mood, context = opts.context,
    })
    if plan.ms <= 0 then
        speaking[ped] = nil
        return
    end
    CreateThread(function()
        local t0 = GetGameTimer()
        local loaded = {}
        local function alive()
            return speaking[ped] == rec and DoesEntityExist(ped) and not IsPedDeadOrDying(ped, true)
        end
        if plan.ambient and type(opts.speech) == 'table' then
            local chain = Expression.speech_chain(opts.speech)
            if chain then CreateThread(function() pcall(speak, ped, { chain = chain, param = Expression.SPEECH_PARAM }) end) end
        end
        -- Boca: primeiro clipe de fala que existir; o passo de reaplicação é a duração do clipe.
        local mouth, step
        for _, f in ipairs(Expression.TALK_FACIAL) do
            if alive() and acquire_dict(f.dict) then
                loaded[#loaded + 1] = f.dict
                mouth = f
                local d = GetAnimDuration(f.dict, f.anim)
                step = (d and d > 0) and math.floor(d * 1000) or MOUTH_STEP_MS
                step = math.max(Expression.MOUTH_STEP_MIN_MS, math.min(Expression.MOUTH_STEP_MAX_MS, step))
                break
            end
        end
        -- Rosto parado do fim: primeiro candidato (do sexo do ped) cujo dicionário existir.
        local idle
        for _, c in ipairs(Expression.facial_idle_candidates(IsPedMale(ped))) do
            if alive() and acquire_dict(c.dict) then
                loaded[#loaded + 1] = c.dict
                idle = c
                break
            end
        end
        if mouth and not idle and not warned_idle then
            warned_idle = true
            print('lw_bridge: nenhum clipe de rosto parado existe; a boca para só quando o último clipe acabar')
        end

        local next_mouth, next_gesture, n = 0, 0, 0
        local once = {} -- gestos de abertura já feitos nesta fala
        local gesture_dict, gesture_end, gesture_anims
        while alive() do
            local now = GetGameTimer()
            local left = plan.ms - (now - t0)
            if left <= 0 then break end
            if mouth and now >= next_mouth then
                PlayFacialAnim(ped, mouth.anim, mouth.dict)
                next_mouth = now + step
            end
            -- Gesto leve: só a pé (o ped pode ter entrado no carro no meio), só o dono do ped, sem sobrepor.
            if plan.gestures and not IsPedInAnyVehicle(ped, false) and can_drive_body(ped) then
                if rec.anim and now >= gesture_end then
                    stop_gesture(rec, ped)
                    next_gesture = now + Expression.GESTURE_GAP_MS
                end
                if not rec.anim and now >= next_gesture and left >= Expression.GESTURE_MIN_LEFT_MS then
                    if not gesture_dict then
                        local dict = Expression.gesture_dict(IsPedMale(ped))
                        if acquire_dict(dict) then
                            loaded[#loaded + 1] = dict
                            gesture_dict, gesture_anims = dict, plan.gesture_anims
                        else
                            gesture_dict = false
                        end
                    end
                    if gesture_dict then
                        n = n + 1
                        -- Gesto da vez; se o dicionário não o tiver, o próximo da lista.
                        local order = {}
                        for k = 0, #gesture_anims - 1 do
                            local g = gesture_anims[(n - 1 + k) % #gesture_anims + 1]
                            if not (Expression.GESTURE_ONCE[g] and once[g]) then order[#order + 1] = g end
                        end
                        local anim, clip_ms = pick_anim(gesture_dict, order)
                        if anim then
                            if Expression.GESTURE_ONCE[anim] then once[anim] = true end
                            TaskPlayAnim(ped, gesture_dict, anim, 4.0, -4.0, -1, Expression.FLAG_GESTURE, 0.0, false, false, false)
                            rec.dict, rec.anim = gesture_dict, anim
                            gesture_end = now + math.min(clip_ms, left)
                        else
                            next_gesture = now + Expression.GESTURE_GAP_MS
                        end
                    end
                end
            elseif rec.anim then
                stop_gesture(rec, ped)
            end
            Wait(STEP_MS)
        end

        -- Fim (ou ped sumiu/morreu, ou fala substituída): solta o que é desta fala.
        local mine = speaking[ped] == rec
        if mine then
            stop_gesture(rec, ped)
            speaking[ped] = nil
            if mouth and idle and DoesEntityExist(ped) and not IsPedDeadOrDying(ped, true) then
                PlayFacialAnim(ped, idle.anim, idle.dict)
            end
        end
        for _, d in ipairs(loaded) do release_dict(d) end
    end)
end

AddEventHandler('lw_bridge:expr:speak', function(ped, ms, opts) pcall(speak_line, ped, ms, opts) end)
AddEventHandler('lw_bridge:expr:stop', function(ped) stop_speaking(ped) end)
AddEventHandler('onResourceStop', function(name)
    if name ~= GetCurrentResourceName() then return end
    for ped in pairs(speaking) do stop_speaking(ped) end
end)

-- ---------------------------------------------------------------------------
-- State bag do servidor
-- ---------------------------------------------------------------------------
local function entity_from_bag(bag)
    -- Fora do escopo (net id que este cliente não conhece): nem espera.
    local net = tonumber(bag:match('^entity:(%d+)$'))
    if not net or not NetworkDoesNetworkIdExist(net) then return 0 end
    local t0 = GetGameTimer()
    local ent = GetEntityFromStateBagName(bag)
    while ent == 0 and GetGameTimer() - t0 < 1000 do
        Wait(50)
        ent = GetEntityFromStateBagName(bag)
    end
    return ent
end

AddStateBagChangeHandler(Expression.BAG, nil, function(bag, _key, value)
    if value == nil or not enabled() then return end
    local sig = Expression.parse_signal(value)
    if not sig or already_seen(bag, sig.seq) then return end
    CreateThread(function()
        local ped = entity_from_bag(bag)
        if ped == 0 or not DoesEntityExist(ped) or not IsEntityAPed(ped) or IsPedAPlayer(ped) then return end
        local me = PlayerPedId()
        if #(GetEntityCoords(ped) - GetEntityCoords(me)) > RANGE_M then return end
        local target
        if sig.target_src then
            local player = GetPlayerFromServerId(sig.target_src)
            if player ~= -1 then target = GetPlayerPed(player) end
        end
        local plan = Expression.plan_for_signal(sig, IsPedInAnyVehicle(ped, false))
        local is_target = sig.target_src ~= nil and sig.target_src == GetPlayerServerId(PlayerId())
        -- Fala do npc.say no cliente do jogador alvo: a boca, o gesto e a dica vocal seguem a fila das
        -- legendas (speak_line, disparada por client/talk.lua); aqui ficam rosto, olhar e virada.
        if sig.captioned and not sig.kind and (sig.captioned == 'all' or is_target) then
            plan.mouth, plan.gesture, plan.speech = false, nil, nil
            -- Braço cruzado (flag 49) brigaria com os gestos da fala (flag 48): fica só o jeito de andar.
            if plan.posture then
                plan.posture = plan.posture.walk
                    and { walk = plan.posture.walk, walk_hold_ms = plan.posture.walk_hold_ms } or nil
            end
        end
        pcall(play, ped, plan, { target = target, speak = is_target, body = can_drive_body(ped) })
    end)
end)

-- ---------------------------------------------------------------------------
-- API: reação curta (greet, stare, scowl, insult, guard_alert)
-- ---------------------------------------------------------------------------
local function take_control(ped)
    if not NetworkGetEntityIsNetworked(ped) then return true end
    if NetworkGetEntityOwner(ped) == PlayerId() then return true end
    NetworkRequestControlOfEntity(ped)
    local t0 = GetGameTimer()
    while not NetworkHasControlOfEntity(ped) do
        if GetGameTimer() - t0 > CONTROL_TIMEOUT_MS then return false end
        Wait(0)
        NetworkRequestControlOfEntity(ped)
    end
    return true
end

---Reação de um ped a um alvo. Devolve true, ou false e o motivo.
---@param ped integer
---@param kind string greet | stare | scowl | insult | guard_alert
---@param target? integer entidade alvo (padrão: o ped do jogador)
---@param opts? { mood?: string, context?: string, duration_ms?: number }
local function react(ped, kind, target, opts)
    if not enabled() then return false, 'disabled' end
    if type(ped) ~= 'number' or ped == 0 or not DoesEntityExist(ped) or not IsEntityAPed(ped) then return false, 'invalid_ped' end
    if IsPedAPlayer(ped) or IsPedDeadOrDying(ped, true) then return false, 'invalid_ped' end
    if kind == 'listen' or not Expression.is_kind(kind) then return false, 'invalid_kind' end
    -- Sentado num banco (cenário), brigando ou fugindo: não se arranca o ped do que ele está fazendo.
    if IsPedUsingAnyScenario(ped) or IsPedInCombat(ped, 0) or IsPedFleeing(ped) then return false, 'ped_busy' end
    opts = type(opts) == 'table' and opts or {}
    target = (type(target) == 'number' and target ~= 0 and DoesEntityExist(target)) and target or PlayerPedId()
    local ok, why = cooldown:start(ped, GetGameTimer())
    if not ok then return false, why end

    CreateThread(function()
        local in_car = IsPedInAnyVehicle(ped, false)
        local plan = Expression.react_plan(kind, in_car and 'carro' or opts.context, opts)
        -- Ped do mundo (entidade de missão: os da ponte, de outro recurso): nunca tomado nem limpo.
        local ambient = not IsEntityAMissionEntity(ped) and not in_car
        local body = ambient and take_control(ped) or can_drive_body(ped)
        if body and ambient then
            SetBlockingOfNonTemporaryEvents(ped, true)
            SetPedKeepTask(ped, true)
            ClearPedTasks(ped)
        end
        pcall(play, ped, plan --[[@as table]], { target = target, speak = true, body = body })
        if body and ambient and DoesEntityExist(ped) then
            -- Devolve ao jogo: a posse pode ter migrado durante a reação; sem ela, as natives abaixo não
            -- valem, então pede de novo. Sempre volta passeando, com eventos e sem tarefa presa. Se outra
            -- expressão assumiu o ped no meio, não leva ClearPedTasks (os gestos dela são secundários e
            -- seguem por cima do passeio).
            if take_control(ped) then
                if active[ped] == nil then ClearPedTasks(ped) end
                TaskWanderStandard(ped, 10.0, 10)
                SetPedKeepTask(ped, false)
                SetBlockingOfNonTemporaryEvents(ped, false)
            end
        end
        cooldown:finish(ped)
        cooldown:prune(GetGameTimer())
    end)
    return true
end

exports('react', react)

-- Depuração (setr lw_expression_debug 1): /lw_expr <tipo> faz o ped mais próximo (8 m) reagir a você.
RegisterCommand('lw_expr', function(_src, args)
    if GetConvarInt('lw_expression_debug', 0) ~= 1 then return end
    local me = PlayerPedId()
    local pos = GetEntityCoords(me)
    local best, best_d
    for _, ped in ipairs(GetGamePool('CPed')) do
        if ped ~= me and not IsPedAPlayer(ped) then
            local d = #(GetEntityCoords(ped) - pos)
            if d < 8.0 and (not best_d or d < best_d) then best, best_d = ped, d end
        end
    end
    if not best then return print('lw_expr: nenhum ped a menos de 8 m') end
    local ok, why = react(best, args[1] or 'greet', me)
    print(('lw_expr: %s %s'):format(args[1] or 'greet', ok and 'ok' or tostring(why)))
end, false)
