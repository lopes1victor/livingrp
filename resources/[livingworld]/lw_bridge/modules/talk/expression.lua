-- Expressividade do NPC: tom/humor + contexto -> plano de boca, rosto, olhar, virada, gesto e postura.
-- Lógica pura (sem natives): o aplicador fica em client/expression.lua e o sinal sai de
-- server/expression.lua (state bag `lw:expr` na entidade). Só natives do GTA, sem recurso de terceiros.
--
-- Camadas do plano, sempre nesta ordem no aplicador:
--   speech  fala ambiente nativa (PlayPedAmbientSpeechNative; mexe a boca quando o ped tem a fala)
--   mouth   boca "falando" (PlayFacialAnim mic_chatter) enquanto a legenda corre, mesmo sem fala
--   face    expressão de fundo (SetFacialIdleAnimOverride mood_*)
--   look    olhar para o alvo (TaskLookAtEntity: tarefa secundária, não para a direção)
--   turn    virar de frente para o alvo (TaskTurnPedToFaceEntity), só a pé e parado
--   gesture gesto de braço (TaskPlayAnim gestures@m|f@standing@casual, só parte de cima)
--   posture braços cruzados (parte de cima, em laço) e/ou jeito de andar (clipset), só a pé
-- No carro (contexto `carro`): só speech, mouth, face e look; nada que troque a tarefa de direção.

local M = {}

M.MOODS = { 'feliz', 'irritado', 'cansado', 'serio', 'neutro' }
M.CONTEXTS = { 'a_pe', 'carro', 'guarda' }
-- greet/stare/scowl/insult/guard_alert: reações da API (expression.react); listen: o NPC presta atenção
-- enquanto o jogador digita na conversa presencial.
M.KINDS = { 'greet', 'stare', 'scowl', 'insult', 'guard_alert', 'listen' }

-- Chave do state bag que o servidor grava na entidade do NPC (só o servidor escreve).
M.BAG = 'lw:expr'

M.MIN_MS, M.MAX_MS, M.DEFAULT_MS = 1500, 20000, 4000
-- A legenda termina e o rosto ainda segura um pouco (fica natural).
M.TAIL_MS = 600
M.SPEECH_PARAM = 'SPEECH_PARAMS_FORCE_NORMAL'
M.SPEECH_PARAM_SHOUT = 'SPEECH_PARAMS_FORCE_SHOUTED'
M.MAX_SPEECH = 4
-- Uma reação por ped a cada 10 s; no máximo 3 peds ambiente tomados ao mesmo tempo.
M.REACT_COOLDOWN_MS = 10000
M.REACT_MAX_ACTIVE = 3

-- TaskPlayAnim: 16 = só a parte de cima, 32 = secundária (não troca a tarefa principal), 1 = laço.
M.FLAG_GESTURE = 48
M.FLAG_POSTURE = 49

M.GESTURE_DICTS = { male = 'gestures@m@standing@casual', female = 'gestures@f@standing@casual' }
M.MOUTH = { dict = 'mp_facial', anim = 'mic_chatter' }

-- Braços cruzados: primeira que existir no jogo.
M.ARMS = {
    { dict = 'anim@heists@heist_corona@single_team', anim = 'single_team_loop_boss' },
    { dict = 'amb@world_human_hang_out_street@female_arms_crossed@base', anim = 'base' },
}

local ALIASES = {
    ['sério'] = 'serio', serious = 'serio', happy = 'feliz', angry = 'irritado', tired = 'cansado',
    neutral = 'neutro', ['a pé'] = 'a_pe', on_foot = 'a_pe', car = 'carro', guard = 'guarda',
}

local function set_of(list)
    local s = {}
    for _, v in ipairs(list) do s[v] = true end
    return s
end
local MOOD_SET, CONTEXT_SET, KIND_SET = set_of(M.MOODS), set_of(M.CONTEXTS), set_of(M.KINDS)

---Tom do npc.say (modules/talk/speech.lua) -> humor.
M.TONE_MOOD = {
    saudacao = 'feliz',
    agradecer = 'feliz',
    concordar = 'neutro',
    recusar = 'serio',
    reclamar = 'irritado',
    xingar = 'irritado',
    neutro = 'neutro',
}

---Humor -> expressão de fundo (facial idle override).
M.FACE = {
    feliz = 'mood_happy_1',
    irritado = 'mood_angry_1',
    cansado = 'mood_stressed_1',
    serio = 'mood_aiming_1',
    neutro = 'mood_normal_1',
}

---Fala ambiente quando só há humor (sem tom do npc.say nem cadeia do servidor).
M.MOOD_SPEECH = {
    feliz = { 'GENERIC_HI', 'CHAT_STATE' },
    irritado = { 'GENERIC_CURSE_MED', 'CHAT_STATE' },
    cansado = { 'CHAT_STATE' },
    serio = { 'CHAT_STATE' },
    neutro = { 'CHAT_STATE' },
}

---Gestos por tom (cadeia: o aplicador usa o primeiro que existir no dicionário).
M.TONE_GESTURE = {
    saudacao = { 'gesture_hello', 'gesture_bye_soft' },
    agradecer = { 'gesture_pleased', 'gesture_nod_yes_soft' },
    concordar = { 'gesture_nod_yes_soft', 'gesture_nod_yes_hard' },
    recusar = { 'gesture_head_no', 'gesture_nod_no_soft', 'gesture_no_way' },
    reclamar = { 'gesture_why', 'gesture_what_hard', 'gesture_damn' },
    xingar = { 'gesture_no_way', 'gesture_you_hard', 'gesture_damn' },
    neutro = { 'gesture_easy_now', 'gesture_shrug_soft', 'gesture_shrug_hard' },
}

---Gestos por humor (quando não há tom).
M.MOOD_GESTURE = {
    feliz = { 'gesture_pleased', 'gesture_hello' },
    irritado = { 'gesture_damn', 'gesture_no_way' },
    cansado = { 'gesture_shrug_soft', 'gesture_shrug_hard' },
    serio = { 'gesture_hand_down', 'gesture_point' },
    neutro = { 'gesture_easy_now', 'gesture_shrug_soft' },
}

---Segurança (contexto guarda): gestos contidos, sem aceno.
M.GUARD_GESTURE = {
    saudacao = { 'gesture_nod_yes_soft' },
    agradecer = { 'gesture_nod_yes_soft' },
    concordar = { 'gesture_nod_yes_soft' },
    recusar = { 'gesture_head_no', 'gesture_nod_no_soft' },
    reclamar = { 'gesture_hand_down', 'gesture_point' },
    xingar = { 'gesture_point', 'gesture_hand_down' },
    neutro = { 'gesture_hand_down' },
}

---Jeito de andar por humor (só masculino: os clipsets femininos equivalentes não são garantidos).
M.WALK = {
    feliz = 'move_m@confident',
    irritado = 'move_m@tough_guy@',
    cansado = 'move_m@depressed@a',
    serio = 'move_m@business@a',
}
-- Quanto tempo o jeito de andar fica depois da expressão (s reais -> ms).
M.WALK_HOLD_MS = 20000

---Reações da API. speech: cadeia; gesture: cadeia; arms: cruza os braços depois do gesto.
M.REACT = {
    greet = { mood = 'feliz', ms = 3500, speech = { 'GENERIC_HI', 'GENERIC_HOWS_IT_GOING' },
        gesture = { 'gesture_hello', 'gesture_bye_soft' }, guard_gesture = { 'gesture_nod_yes_soft' }, turn = true },
    stare = { mood = 'serio', ms = 6000, turn = true },
    scowl = { mood = 'irritado', ms = 4000, gesture = { 'gesture_head_no', 'gesture_damn' }, turn = true },
    insult = { mood = 'irritado', ms = 4000, shout = true,
        speech = { 'GENERIC_INSULT_HIGH', 'GENERIC_INSULT_MED', 'GENERIC_CURSE_HIGH' },
        gesture = { 'gesture_you_hard', 'gesture_no_way', 'gesture_damn' }, turn = true },
    guard_alert = { mood = 'serio', ms = 5000, context = 'guarda', speech = { 'PROVOKE_TRESPASS' },
        gesture = { 'gesture_hand_down', 'gesture_point' }, turn = true, arms = true },
    listen = { mood = 'neutro', ms = 15000, turn = true },
}

---Normaliza o humor (aceita "sério" e nomes em inglês). Desconhecido -> nil.
---@param mood any
---@return string?
function M.mood(mood)
    if type(mood) ~= 'string' then return nil end
    local m = ALIASES[mood] or mood
    return MOOD_SET[m] and m or nil
end

---Normaliza o contexto. Desconhecido -> 'a_pe'.
---@param ctx any
---@return string
function M.context(ctx)
    if type(ctx) ~= 'string' then return 'a_pe' end
    local c = ALIASES[ctx] or ctx
    return CONTEXT_SET[c] and c or 'a_pe'
end

---@param kind any
---@return boolean
function M.is_kind(kind)
    return type(kind) == 'string' and KIND_SET[kind] == true
end

local function copy(list)
    if not list then return nil end
    local out = {}
    for i, v in ipairs(list) do out[i] = v end
    return out
end

---Cadeia de falas válida (nomes de fala ambiente em maiúsculas, no máximo MAX_SPEECH). Inválida -> nil.
---@param chain any
---@return string[]?
function M.speech_chain(chain)
    if type(chain) ~= 'table' then return nil end
    local out = {}
    for _, name in ipairs(chain) do
        if type(name) ~= 'string' or not name:match('^[A-Z][A-Z0-9_]*$') or #name > 48 then return nil end
        out[#out + 1] = name
        if #out >= M.MAX_SPEECH then break end
    end
    return #out > 0 and out or nil
end

---Duração em ms, presa entre MIN_MS e MAX_MS.
---@param ms any
---@param default? integer
---@return integer
function M.clamp_ms(ms, default)
    local n = tonumber(ms) or default or M.DEFAULT_MS
    if n ~= n then n = default or M.DEFAULT_MS end -- NaN
    if n < M.MIN_MS then n = M.MIN_MS elseif n > M.MAX_MS then n = M.MAX_MS end
    return math.floor(n)
end

---Dicionário de gestos pelo sexo do ped.
---@param is_male boolean
---@return string
function M.gesture_dict(is_male)
    return is_male and M.GESTURE_DICTS.male or M.GESTURE_DICTS.female
end

-- Monta as camadas comuns; `body` decide virada/gesto/postura pelo contexto.
local function build(mood, ctx, d)
    local on_foot = ctx ~= 'carro'
    local plan = {
        mood = mood,
        context = ctx,
        kind = d.kind,
        duration_ms = d.ms,
        face = M.FACE[mood],
        mouth = d.talking == true,
        speech = d.speech and { chain = d.speech, param = d.shout and M.SPEECH_PARAM_SHOUT or M.SPEECH_PARAM } or nil,
        look = { ms = d.ms },
        turn = on_foot and d.turn == true,
        gesture = nil,
        posture = nil,
    }
    if on_foot and d.gesture then
        plan.gesture = { anims = d.gesture, dicts = { male = M.GESTURE_DICTS.male, female = M.GESTURE_DICTS.female }, flag = M.FLAG_GESTURE }
    end
    if on_foot and d.posture ~= false then
        local arms = d.arms or ctx == 'guarda'
        local walk = M.WALK[mood]
        if arms or walk then
            plan.posture = {
                arms = arms and M.ARMS or nil,
                arms_flag = M.FLAG_POSTURE,
                walk = walk and { male = walk } or nil,
                walk_hold_ms = M.WALK_HOLD_MS,
            }
        end
    end
    return plan
end

---Plano de uma fala (npc.say) ou de um humor solto.
---@param opts { tone?: string, mood?: string, context?: string, speech?: string[], duration_ms?: number, talking?: boolean, posture?: boolean }
---@return table plan
function M.plan(opts)
    opts = type(opts) == 'table' and opts or {}
    local tone = type(opts.tone) == 'string' and M.TONE_MOOD[opts.tone] and opts.tone or nil
    local mood = M.mood(opts.mood) or (tone and M.TONE_MOOD[tone]) or 'neutro'
    local ctx = M.context(opts.context)
    local gestures
    if ctx == 'guarda' then
        gestures = M.GUARD_GESTURE[tone or 'neutro']
    else
        gestures = tone and M.TONE_GESTURE[tone] or M.MOOD_GESTURE[mood]
    end
    local speech = M.speech_chain(opts.speech) or copy(M.MOOD_SPEECH[mood])
    return build(mood, ctx, {
        ms = M.clamp_ms(opts.duration_ms),
        speech = speech,
        shout = tone == 'xingar',
        gesture = copy(gestures),
        turn = true,
        talking = opts.talking ~= false,
        -- Braços cruzados numa conversa só com o NPC sério ou irritado (fora isso, só o jeito de andar).
        arms = (mood == 'irritado' or mood == 'serio') or nil,
        posture = opts.posture,
    })
end

---Plano de uma reação da API (greet, stare, scowl, insult, guard_alert, listen).
---@param kind string
---@param context? string
---@param opts? { mood?: string, duration_ms?: number }
---@return table? plan, string? err
function M.react_plan(kind, context, opts)
    if not M.is_kind(kind) then return nil, 'invalid_kind' end
    opts = type(opts) == 'table' and opts or {}
    local r = M.REACT[kind]
    local ctx = M.context(context)
    if r.context and ctx ~= 'carro' then ctx = r.context end
    local mood = M.mood(opts.mood) or r.mood
    local gestures = (ctx == 'guarda' and r.guard_gesture) or r.gesture
    return build(mood, ctx, {
        kind = kind,
        ms = M.clamp_ms(opts.duration_ms, r.ms),
        speech = copy(r.speech),
        shout = r.shout,
        gesture = copy(gestures),
        turn = r.turn,
        talking = false,
        arms = r.arms,
        -- Reação curta não troca o jeito de andar (só a conversa e o segurança).
        posture = (r.arms or ctx == 'guarda') and true or false,
    })
end

---Sinal que o servidor grava no state bag. Valida e normaliza; inválido -> nil, motivo.
---@param seq integer
---@param spec { tone?: string, mood?: string, kind?: string, context?: string, speech?: string[], target_src?: integer, duration_ms?: number, talking?: boolean }
---@return table? signal, string? err
function M.signal(seq, spec)
    if math.type(seq) ~= 'integer' or seq < 1 then return nil, 'invalid_seq' end
    if type(spec) ~= 'table' then return nil, 'invalid_spec' end
    local sig = { seq = seq }
    if spec.kind ~= nil then
        if not M.is_kind(spec.kind) then return nil, 'invalid_kind' end
        sig.kind = spec.kind
    end
    if spec.tone ~= nil then
        if not M.TONE_MOOD[spec.tone] then return nil, 'invalid_tone' end
        sig.tone = spec.tone
    end
    if spec.mood ~= nil then
        sig.mood = M.mood(spec.mood)
        if not sig.mood then return nil, 'invalid_mood' end
    end
    if spec.context ~= nil then sig.context = M.context(spec.context) end
    if spec.speech ~= nil then
        sig.speech = M.speech_chain(spec.speech)
        if not sig.speech then return nil, 'invalid_speech' end
    end
    if spec.target_src ~= nil then
        if math.type(spec.target_src) ~= 'integer' or spec.target_src < 1 then return nil, 'invalid_target' end
        sig.target_src = spec.target_src
    end
    local default = sig.kind and M.REACT[sig.kind].ms or M.DEFAULT_MS
    sig.duration_ms = M.clamp_ms(spec.duration_ms, default)
    sig.talking = spec.talking == true
    -- Boca e corpo vêm da fila de legendas (client/talk.lua) em vez do sinal: 'target' = só no jogador alvo
    -- (conversa 1:1, só ele recebe o talk:say); 'all' = em todo cliente que recebeu a fala (diálogo de rua).
    if spec.captioned ~= nil then
        if spec.captioned ~= 'target' and spec.captioned ~= 'all' then return nil, 'invalid_captioned' end
        sig.captioned = spec.captioned
    end
    return sig
end

---Confere um sinal lido do state bag (dado replicado: não confiável no cliente). Inválido -> nil.
---@param value any
---@return table?
function M.parse_signal(value)
    if type(value) ~= 'table' then return nil end
    local seq = math.tointeger(value.seq)
    local target = value.target_src ~= nil and math.tointeger(value.target_src) or nil
    if value.target_src ~= nil and not target then return nil end
    local sig = M.signal(seq or 0, {
        kind = value.kind, tone = value.tone, mood = value.mood, context = value.context,
        speech = value.speech, target_src = target, duration_ms = value.duration_ms, talking = value.talking,
        captioned = value.captioned,
    })
    return sig
end

---O valor do state bag é exatamente o sinal que o servidor gravou? (mesmas chaves e valores; a fala
---comparada item a item). Serve para o servidor desfazer o que um cliente dono da entidade escrever.
---@param a any
---@param b any
---@return boolean
function M.same_signal(a, b)
    if type(a) ~= 'table' or type(b) ~= 'table' then return false end
    for k, v in pairs(a) do
        local w = b[k]
        if type(v) == 'table' then
            if type(w) ~= 'table' or #v ~= #w then return false end
            for i = 1, #v do if v[i] ~= w[i] then return false end end
            for k2 in pairs(w) do if math.type(k2) ~= 'integer' or k2 < 1 or k2 > #w then return false end end
        elseif v ~= w then
            return false
        end
    end
    for k in pairs(b) do if a[k] == nil then return false end end
    return true
end

---Plano a partir de um sinal e do contexto visto no cliente (no carro ou a pé).
---@param sig table resultado de parse_signal
---@param in_vehicle boolean
---@return table plan
function M.plan_for_signal(sig, in_vehicle)
    local ctx = in_vehicle and 'carro' or (sig.context or 'a_pe')
    if sig.kind then
        local p = M.react_plan(sig.kind, ctx, { mood = sig.mood, duration_ms = sig.duration_ms })
        if p and sig.speech then p.speech = { chain = sig.speech, param = p.speech and p.speech.param or M.SPEECH_PARAM } end
        return p --[[@as table]]
    end
    return M.plan({
        tone = sig.tone, mood = sig.mood, context = ctx, speech = sig.speech,
        duration_ms = sig.duration_ms, talking = sig.talking,
    })
end

-- ---------------------------------------------------------------------------
-- Contagem de uso dos dicionários de animação (carrega no primeiro uso, libera no último).
-- ---------------------------------------------------------------------------
local Refs = {}
Refs.__index = Refs

function Refs.new() return setmetatable({ n = {} }, Refs) end

---@return boolean first true se é o primeiro uso (o chamador pede o carregamento)
function Refs:acquire(name)
    local c = (self.n[name] or 0) + 1
    self.n[name] = c
    return c == 1
end

---@return boolean last true se foi o último uso (o chamador libera); release sem acquire é ignorado
function Refs:release(name)
    local c = self.n[name]
    if not c then return false end
    if c <= 1 then
        self.n[name] = nil
        return true
    end
    self.n[name] = c - 1
    return false
end

function Refs:count(name) return self.n[name] or 0 end

M.Refs = Refs

-- ---------------------------------------------------------------------------
-- Fala sincronizada com a legenda (client/talk.lua dispara, client/expression.lua aplica).
-- A boca e o corpo do NPC "falam" exatamente pelo tempo da legenda de cada fala: o cliente do jogador
-- alvo dirige o ped por esta camada, e a fala ambiente em inglês (curta) é só uma dica vocal opcional.
-- ---------------------------------------------------------------------------
-- Pausa entre duas falas seguidas (a boca fecha, a legenda troca) e entre dois gestos da mesma fala.
M.LINE_GAP_MS = 450
M.GESTURE_GAP_MS = 500
-- Gesto só começa se sobrar este tempo de fala.
M.GESTURE_MIN_LEFT_MS = 900
-- Passo de reaplicação da boca: a duração do clipe, presa a este intervalo.
M.MOUTH_STEP_MIN_MS, M.MOUTH_STEP_MAX_MS = 600, 2500
M.TALK_QUEUE_MAX = 6

-- Gestos de abertura/despedida: uma vez só por fala (repetir no meio da frase fica estranho).
M.GESTURE_ONCE = { gesture_hello = true, gesture_bye_soft = true }

---Clipes de boca falando: o primeiro cujo dicionário existir. FACIAL_IDLE: volta ao rosto parado no fim.
M.TALK_FACIAL = {
    { dict = 'mp_facial', anim = 'mic_chatter' },
    { dict = 'facials@gen_male@variations', anim = 'speaking' },
}
-- Rosto parado ao fim da fala: o primeiro dicionário que existir (o do sexo do ped primeiro).
M.FACIAL_IDLE_MALE = {
    { dict = 'facials@gen_male@base', anim = 'mood_normal_1' },
    { dict = 'facials@gen_male@variations', anim = 'mood_normal_1' },
    { dict = 'facials@gen_female@base', anim = 'mood_normal_1' },
}
M.FACIAL_IDLE_FEMALE = {
    { dict = 'facials@gen_female@base', anim = 'mood_normal_1' },
    { dict = 'facials@gen_male@base', anim = 'mood_normal_1' },
    { dict = 'facials@gen_male@variations', anim = 'mood_normal_1' },
}

---@param is_male boolean
---@return { dict: string, anim: string }[]
function M.facial_idle_candidates(is_male)
    return is_male and M.FACIAL_IDLE_MALE or M.FACIAL_IDLE_FEMALE
end

-- Gestos de enchimento por humor (depois do gesto do tom): nada de "pleased"/aceno para irritado,
-- sério ou segurança.
M.TALK_FILLERS = {
    feliz = { 'gesture_easy_now', 'gesture_pleased', 'gesture_shrug_soft' },
    irritado = { 'gesture_hand_down', 'gesture_damn' },
    cansado = { 'gesture_shrug_soft', 'gesture_easy_now' },
    serio = { 'gesture_hand_down' },
    neutro = { 'gesture_easy_now', 'gesture_shrug_soft', 'gesture_hand_down' },
}
M.GUARD_FILLERS = { 'gesture_hand_down' }

---Gestos da fala, em ordem: o do tom primeiro (o mesmo do bag nos outros clientes), depois os de
---enchimento do humor. Segurança (contexto guarda) usa só os contidos.
---@param tone? string
---@param mood? string
---@param context? string
---@return string[]
function M.talk_gestures(tone, mood, context)
    local t = M.TONE_MOOD[tone] and tone or 'neutro'
    local m = M.mood(mood) or M.TONE_MOOD[t] or 'neutro'
    local guard = M.context(context) == 'guarda'
    local out, seen = {}, {}
    local function add(list)
        for _, g in ipairs(list) do
            if not seen[g] then
                seen[g] = true
                out[#out + 1] = g
            end
        end
    end
    add(guard and M.GUARD_GESTURE[t] or M.TONE_GESTURE[t])
    add(guard and M.GUARD_FILLERS or M.TALK_FILLERS[m])
    return out
end

---Duração (ms) da fala: a soma da duração de cada parte da legenda (a mesma que o cliente espera entre partes).
---@param parts any lista { text, ms }
---@return integer
function M.parts_ms(parts)
    local total = 0
    if type(parts) ~= 'table' then return 0 end
    for _, part in ipairs(parts) do
        if type(part) == 'table' and type(part.text) == 'string' then
            total = total + (math.tointeger(part.ms) or 3000)
        end
    end
    return total
end

---Plano de uma fala: boca durante todo o tempo; gestos só a pé (no carro, só o rosto); fala ambiente
---só se a convar lw_talk_ambient_speech estiver ligada (e só uma vez, no início).
---@param opts { ms?: number, in_vehicle?: boolean, ambient?: boolean, tone?: string, mood?: string, context?: string }
---@return { ms: integer, mouth: boolean, gestures: boolean, ambient: boolean, gesture_anims: string[] }
function M.talk_plan(opts)
    opts = type(opts) == 'table' and opts or {}
    local ms = math.floor(tonumber(opts.ms) or 0)
    if ms < 0 then ms = 0 end
    local on_foot = opts.in_vehicle ~= true
    return {
        ms = ms,
        mouth = ms > 0,
        gestures = on_foot and ms > 0,
        ambient = opts.ambient == true and ms > 0,
        gesture_anims = on_foot and M.talk_gestures(opts.tone, opts.mood, opts.context) or {},
    }
end

-- Fala que começa mais que isto DEPOIS da hora em que poderia ter começado já perdeu o contexto: descarta.
-- O tempo das falas à frente na fila não conta (uma resposta longa de 38 s não derruba a fala curta que vem atrás).
M.TALK_STALE_MS = 30000

---Fila FIFO de falas (o cliente toca uma por vez; este é o único relógio do ritmo das falas).
---Cheia, descarta a MAIS NOVA (num diálogo, perder a linha 1 e tocar 2 a 4 lê pior). Com `ttl_ms`,
---`push(item, now, dur_ms)` projeta quando a fala poderia começar (depois do fim projetado das anteriores) e
---`pop(now)` pula as que passaram desse início projetado em mais que `ttl_ms`.
local Lines = {}
Lines.__index = Lines

function Lines.new(max, ttl_ms)
    return setmetatable({ max = max or M.TALK_QUEUE_MAX, ttl = ttl_ms, items = {}, tail = 0 }, Lines)
end

---@return boolean accepted false se a fila estava cheia (a fala nova é descartada)
function Lines:push(item, now, dur_ms)
    if #self.items >= self.max then return false end
    now = now or 0
    local start = math.max(now, self.tail)
    self.tail = start + (dur_ms or 0)
    self.items[#self.items + 1] = { item = item, due = start }
    return true
end

function Lines:pop(now)
    while #self.items > 0 do
        local e = table.remove(self.items, 1)
        if not (self.ttl and now and now - e.due > self.ttl) then return e.item end
    end
    return nil
end

function Lines:size() return #self.items end

---Quanto falta (ms) para a fala que entrar agora poder começar: o fim projetado das que já estão na fila (e da
---que toca). 0 com a fila livre. A fala de espera (VOZ-02) usa para não entrar atrás de uma fala longa.
function Lines:wait_ms(now)
    return math.max(0, self.tail - (now or 0))
end

M.Lines = Lines

---Linha do tempo de falas em sequência: cada uma começa depois do fim da anterior mais a pausa.
---@param durations integer[] ms de cada fala
---@param gap? integer
---@return { start: integer, stop: integer }[]
function M.timeline(durations, gap)
    gap = gap or M.LINE_GAP_MS
    local out, t = {}, 0
    for i, d in ipairs(durations) do
        out[i] = { start = t, stop = t + d }
        t = t + d + gap
    end
    return out
end

-- ---------------------------------------------------------------------------
-- Cooldown por chave (ped) e teto de reações ao mesmo tempo.
-- ---------------------------------------------------------------------------
local Cooldown = {}
Cooldown.__index = Cooldown

---@param ms integer intervalo mínimo entre reações da mesma chave
---@param max_active? integer reações ativas ao mesmo tempo (padrão sem teto)
function Cooldown.new(ms, max_active)
    return setmetatable({ ms = ms, max = max_active, last = {}, active = {}, n_active = 0 }, Cooldown)
end

---Tenta começar uma reação. Devolve true, ou false e o motivo ('cooldown', 'busy', 'too_many').
function Cooldown:start(key, now)
    if self.active[key] then return false, 'busy' end
    local last = self.last[key]
    if last and now - last < self.ms then return false, 'cooldown' end
    if self.max and self.n_active >= self.max then return false, 'too_many' end
    self.last[key] = now
    self.active[key] = true
    self.n_active = self.n_active + 1
    return true
end

---Fim da reação (o cooldown conta a partir do início).
function Cooldown:finish(key)
    if not self.active[key] then return end
    self.active[key] = nil
    self.n_active = self.n_active - 1
end

---Esquece chaves antigas (peds que sumiram), para a tabela não crescer.
function Cooldown:prune(now)
    for key, t in pairs(self.last) do
        if not self.active[key] and now - t >= self.ms then self.last[key] = nil end
    end
end

M.Cooldown = Cooldown

return M
