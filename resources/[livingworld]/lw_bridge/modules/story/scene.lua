-- Cenas da história (capacidade story; prólogo "A Posse", roteiro v1 §4). O motor decide o passo e manda
-- story.scene: uma lista de operações (fade, teleporte, roupa, peds de cena, fala, objetivo, prompt) que o
-- cliente executa em ordem. A ponte não guarda estado de história: valida, prepara (falas em partes de
-- legenda, roupa em componentes) e repassa. A escolha do jogador volta como o evento story.signal, com o
-- citizenid resolvido pelo servidor e só com uma opção que a cena ofereceu.
-- Lógica pura (testada em tests/story_spec.lua); natives em server/story.lua e client/story.lua.
local uuid = require 'modules.uuid'
local Text = require 'modules.phone.text'
local Actors = require 'modules.story.actors'

local M = {}

M.TYPE = 'story.scene'
M.MAX_OPS = 100
M.MAX_ACTORS = 80
M.MAX_OPTIONS = 3
M.SIGNAL_KINDS = { choice = true, skip = true, skip_all = true, restart = true, scene_done = true }
-- História que a convar lw_story_skip_prologue pula inteira.
M.PROLOGUE = 'prologo'

local ID = '^[a-z][a-z0-9_]*$'
local STORY = '^[a-z][a-z0-9_]*$'
local MODEL = '^[%w_]+$'

-- Animações e regras de nascer/sumir dos peds de cena (também no cliente).
M.ANIMS = Actors.ANIMS

M.TONES = { saudacao = true, concordar = true, recusar = true, agradecer = true, reclamar = true, xingar = true, neutro = true }

-- Roupas por preset: componentes do freemode { componente, drawable, textura }. m = mp_m_freemode_01,
-- f = mp_f_freemode_01. Valores de partida (terno escuro, camisa e gravata); validar in-game e, se
-- preciso, trocar pela convar lw_story_outfit_<preset>_<m|f> (JSON: [[11,4,0],[4,10,0],...]).
M.OUTFITS = {
    governor_suit = {
        m = { { 3, 4, 0 }, { 4, 10, 0 }, { 6, 10, 0 }, { 7, 12, 2 }, { 8, 4, 0 }, { 11, 4, 0 } },
        f = { { 3, 3, 0 }, { 4, 6, 0 }, { 6, 13, 0 }, { 7, 0, 0 }, { 8, 38, 0 }, { 11, 7, 0 } },
    },
}

local function is_id(v, max)
    return type(v) == 'string' and #v <= (max or 48) and v:match(ID) ~= nil
end

local function finite(v)
    return type(v) == 'number' and v == v and v ~= math.huge and v ~= -math.huge
end

local function coords(v)
    if type(v) ~= 'table' or not finite(v.x) or not finite(v.y) or not finite(v.z) then return nil end
    if math.abs(v.x) >= 10000 or math.abs(v.y) >= 10000 or math.abs(v.z) >= 3000 then return nil end
    return { x = v.x + 0.0, y = v.y + 0.0, z = v.z + 0.0 }
end

local function heading(v)
    if not finite(v) then return nil end
    return v % 360.0
end

local function int_in(v, lo, hi)
    return math.type(v) == 'integer' and v >= lo and v <= hi
        or (type(v) == 'number' and v == math.floor(v) and v >= lo and v <= hi)
end

local function line_text(v, max)
    local t = Text.check(v, max, { single_line = true })
    return t and Text.trim(t) or nil
end

local function actor(a)
    if type(a) ~= 'table' or not is_id(a.id) then return nil, 'actor_id' end
    if type(a.model) ~= 'string' or #a.model > 32 or not a.model:match(MODEL) then return nil, 'actor_model' end
    local c = coords(a.coords)
    local h = heading(a.heading)
    if not c or not h then return nil, 'actor_coords' end
    local out = { id = a.id, model = a.model, coords = c, heading = h }
    if a.name ~= nil then
        out.name = line_text(a.name, 64)
        if not out.name then return nil, 'actor_name' end
    end
    if a.anim ~= nil then
        if M.ANIMS[a.anim] == nil then return nil, 'actor_anim' end
        out.anim = a.anim
    end
    return out
end

-- Uma operação; nil, motivo se inválida.
local PARSE = {
    fade = function(o)
        if (o.dir ~= 'in' and o.dir ~= 'out') or not int_in(o.ms, 0, 10000) then return nil end
        return { op = 'fade', dir = o.dir, ms = math.floor(o.ms) }
    end,
    teleport = function(o)
        local c, h = coords(o.coords), heading(o.heading)
        if not c or not h then return nil end
        return { op = 'teleport', coords = c, heading = h }
    end,
    outfit = function(o)
        if not is_id(o.preset) then return nil end
        if o.backup ~= nil and type(o.backup) ~= 'boolean' then return nil end
        if o.persist ~= nil and type(o.persist) ~= 'boolean' then return nil end
        return { op = 'outfit', preset = o.preset, backup = o.backup == true, persist = o.persist == true }
    end,
    objective = function(o)
        local out = { op = 'objective' }
        if o.text ~= nil then
            out.text = line_text(o.text, 120)
            if not out.text then return nil end
        end
        if o.coords ~= nil then
            out.coords = coords(o.coords)
            if not out.coords then return nil end
        end
        if o.radius_m ~= nil then
            if not finite(o.radius_m) or o.radius_m < 1 or o.radius_m > 200 then return nil end
            out.radius_m = o.radius_m
        end
        return out
    end,
    actors = function(o)
        if type(o.actors) ~= 'table' or #o.actors < 1 or #o.actors > M.MAX_ACTORS then return nil end
        local list, seen = {}, {}
        for i, a in ipairs(o.actors) do
            local v = actor(a)
            if not v or seen[v.id] then return nil end
            seen[v.id] = true
            list[i] = v
        end
        return { op = 'actors', actors = list }
    end,
    clear = function(o)
        local out = { op = 'clear', mode = o.mode or 'when_hidden' }
        if out.mode ~= 'when_hidden' and out.mode ~= 'now' then return nil end
        if o.ids ~= nil then
            if type(o.ids) ~= 'table' or #o.ids > M.MAX_ACTORS then return nil end
            out.ids = {}
            for i, id in ipairs(o.ids) do
                if not is_id(id) then return nil end
                out.ids[i] = id
            end
        end
        return out
    end,
    line = function(o)
        local name = line_text(o.name, 64)
        local text = Text.check(o.text, 300)
        if not name or not text or not M.TONES[o.tone] then return nil end
        if o.actor ~= nil and not is_id(o.actor) then return nil end
        return { op = 'line', actor = o.actor, name = name, text = Text.trim(text), tone = o.tone }
    end,
    walk = function(o)
        local c = coords(o.coords)
        if not is_id(o.actor) or not c then return nil end
        return { op = 'walk', actor = o.actor, coords = c }
    end,
    prompt = function(o)
        local title = line_text(o.title, 80)
        if not is_id(o.prompt_id) or not title then return nil end
        if type(o.options) ~= 'table' or #o.options < 1 or #o.options > M.MAX_OPTIONS then return nil end
        local out = { op = 'prompt', prompt_id = o.prompt_id, title = title, options = {} }
        if o.text ~= nil then
            local t = Text.check(o.text, 300)
            if not t then return nil end
            out.text = Text.trim(t)
        end
        local seen = {}
        for i, opt in ipairs(o.options) do
            local label = type(opt) == 'table' and line_text(opt.label, 120) or nil
            if not label or not is_id(opt.id) or seen[opt.id] then return nil end
            seen[opt.id] = true
            out.options[i] = { id = opt.id, label = label }
        end
        return out
    end,
    wait = function(o)
        if not int_in(o.ms, 0, 30000) then return nil end
        return { op = 'wait', ms = math.floor(o.ms) }
    end,
    -- Espera a fila de falas e legendas esvaziar (até max_ms): o cartão vem depois das falas.
    wait_lines = function(o)
        if not int_in(o.max_ms, 0, 60000) then return nil end
        return { op = 'wait_lines', max_ms = math.floor(o.max_ms) }
    end,
    -- Cenário montado (posto, obra, van): num ponto (coords + heading) ou à frente do jogador (ahead_m).
    set_piece = function(o)
        if not is_id(o.id) or Actors.KITS[o.kit] == nil then return nil end
        local out = { op = 'set_piece', id = o.id, kit = o.kit }
        if o.coords ~= nil then
            out.coords, out.heading = coords(o.coords), heading(o.heading or 0)
            if not out.coords or not out.heading then return nil end
        elseif not finite(o.ahead_m) or o.ahead_m < 40 or o.ahead_m > 400 then
            return nil
        else
            out.ahead_m = o.ahead_m
        end
        if o.say ~= nil then
            local s = o.say
            local name = type(s) == 'table' and line_text(s.name, 64) or nil
            local text = type(s) == 'table' and Text.check(s.text, 300) or nil
            if not name or not text or not M.TONES[s.tone] then return nil end
            out.say = { name = name, text = Text.trim(text), tone = s.tone }
        end
        return out
    end,
    -- Entra no gabinete do palácio (locais do governo, client/places.lua); sem parâmetros.
    enter_palace = function() return { op = 'enter_palace' } end,
    -- Densidade do ambiente (0..1) até a próxima ambient; clear apaga pedestres e carros comuns num raio.
    ambient = function(o)
        local function mult(v) return finite(v) and v >= 0 and v <= 1 end
        if not mult(o.peds) or not mult(o.vehicles) then return nil end
        local out = { op = 'ambient', peds = o.peds + 0.0, vehicles = o.vehicles + 0.0 }
        if o.clear ~= nil then
            local c = type(o.clear) == 'table' and coords(o.clear.coords) or nil
            local r = type(o.clear) == 'table' and o.clear.radius_m or nil
            if not c or not finite(r) or r < 1 or r > 200 then return nil end
            out.clear = { coords = c, radius_m = r }
        end
        return out
    end,
}

---Valida o payload de story.scene (dado não confiável: vem do motor).
---@param p any
---@return table? scene { to_citizenid, story, run_id, step, seq, ops }, string? err código ('invalid_payload') e motivo
function M.parse(p)
    if type(p) ~= 'table' then return nil, 'payload' end
    if type(p.to_citizenid) ~= 'string' or #p.to_citizenid > 32 or not p.to_citizenid:match('^%w+$') then return nil, 'to_citizenid' end
    if type(p.story) ~= 'string' or #p.story > 32 or not p.story:match(STORY) then return nil, 'story' end
    if not uuid.is_valid(p.run_id) then return nil, 'run_id' end
    if not is_id(p.step) then return nil, 'step' end
    if not int_in(p.seq, 0, 2 ^ 31) then return nil, 'seq' end
    if p.cut ~= nil and type(p.cut) ~= 'boolean' then return nil, 'cut' end
    if type(p.ops) ~= 'table' or #p.ops < 1 or #p.ops > M.MAX_OPS then return nil, 'ops' end
    local ops = {}
    for i, o in ipairs(p.ops) do
        local f = type(o) == 'table' and PARSE[o.op] or nil
        local v = f and f(o) or nil
        if not v then return nil, ('op_%d'):format(i) end
        ops[i] = v
    end
    return { to_citizenid = p.to_citizenid, story = p.story, run_id = p.run_id:lower(), step = p.step, seq = math.floor(p.seq), cut = p.cut == true or nil, ops = ops }
end

---Componentes de um preset de roupa, com a troca opcional por convar (JSON já decodificado).
---@param preset string
---@param override? { m?: any, f?: any }
---@return table? outfit { m = comps, f = comps }
function M.outfit(preset, override)
    local base = M.OUTFITS[preset]
    if not base then return nil end
    local function pick(list, fallback)
        if type(list) ~= 'table' or #list == 0 or #list > 12 then return fallback end
        local out = {}
        for i, c in ipairs(list) do
            if type(c) ~= 'table' or not int_in(c[1], 0, 11) or not int_in(c[2], 0, 500) or not int_in(c[3] or 0, 0, 30) then
                return fallback
            end
            out[i] = { c[1], c[2], c[3] or 0 }
        end
        return out
    end
    override = override or {}
    return { m = pick(override.m, base.m), f = pick(override.f, base.f) }
end

---Prepara a cena para o cliente: fala em partes de legenda (plan_line: Speech.plan) e roupa em componentes.
---@param scene table resultado de parse
---@param plan_line fun(text: string, tone: string, name: string): { parts: table, speech: table }
---@param outfit_of fun(preset: string): table?
---@return table scene a mesma cena, com as operações preparadas
function M.prepare(scene, plan_line, outfit_of)
    local ops = {}
    for _, o in ipairs(scene.ops) do
        if o.op == 'line' then
            local plan = plan_line(o.text, o.tone, o.name)
            -- name e text: a voz da fala (o servidor pede o áudio por eles, Lines); o cliente usa parts.
            ops[#ops + 1] = { op = 'line', actor = o.actor, name = o.name, text = o.text, tone = o.tone, parts = plan.parts, speech = plan.speech }
        elseif o.op == 'set_piece' and o.say then
            -- A fala de quando o jogador passa pelo cenário já vai em partes de legenda.
            local plan = plan_line(o.say.text, o.say.tone, o.say.name)
            local p = {}
            for k, v in pairs(o) do p[k] = v end
            p.say = { name = o.say.name, text = o.say.text, tone = o.say.tone, parts = plan.parts, speech = plan.speech }
            ops[#ops + 1] = p
        elseif o.op == 'outfit' then
            local outfit = outfit_of(o.preset)
            -- Preset desconhecido: a cena segue sem trocar a roupa (o resto não depende dela).
            if outfit then
                ops[#ops + 1] = { op = 'outfit', preset = o.preset, components = outfit, backup = o.backup, persist = o.persist }
            end
        else
            ops[#ops + 1] = o
        end
    end
    return { story = scene.story, run_id = scene.run_id, step = scene.step, seq = scene.seq, cut = scene.cut, ops = ops }
end

---A convar de pular o prólogo vale para esta cena?
---@param scene table
---@param skip_prologue boolean
function M.skipped_by_convar(scene, skip_prologue)
    return skip_prologue == true and scene.story == M.PROLOGUE
end

---Payload do evento story.signal; nil, motivo se inválido.
---@param citizenid string resolvido pelo servidor
---@param story string
---@param kind string
---@param opts? { run_id?: string, prompt_id?: string, option?: string, seq?: integer }
function M.signal(citizenid, story, kind, opts)
    opts = opts or {}
    if type(citizenid) ~= 'string' or not citizenid:match('^%w+$') or #citizenid > 64 then return nil, 'citizenid' end
    if type(story) ~= 'string' or #story > 32 or not story:match(STORY) then return nil, 'story' end
    if not M.SIGNAL_KINDS[kind] then return nil, 'kind' end
    local p = { citizenid = citizenid, story = story, kind = kind }
    if opts.run_id ~= nil then
        if not uuid.is_valid(opts.run_id) then return nil, 'run_id' end
        p.run_id = opts.run_id:lower()
    end
    if kind == 'choice' then
        if not p.run_id or not is_id(opts.prompt_id) or not is_id(opts.option) then return nil, 'choice' end
        p.prompt_id, p.option = opts.prompt_id, opts.option
    end
    if kind == 'scene_done' then
        if not p.run_id or not int_in(opts.seq, 0, 2 ^ 31) then return nil, 'scene_done' end
        p.seq = math.floor(opts.seq)
    end
    return p
end

---Cenas mandadas por jogador: o cliente só avisa o fim (scene_done) de uma cena que recebeu, uma vez.
local Done = {}
Done.__index = Done
M.Done = Done

function Done.new()
    return setmetatable({ by_src = {} }, Done)
end

---@param src integer
---@param scene table cena preparada (run_id, seq, story)
function Done:sent(src, scene)
    self.by_src[src] = self.by_src[src] or {}
    self.by_src[src][scene.run_id .. ':' .. scene.seq] = scene.story
end

---Consome o aviso de fim; devolve a história (para o sinal) ou nil se a cena não foi mandada ao jogador.
---@return string? story
function Done:take(src, run_id, seq)
    local mine = self.by_src[src]
    if not mine or type(run_id) ~= 'string' or not int_in(seq, 0, 2 ^ 31) then return nil end
    local key = run_id:lower() .. ':' .. math.floor(seq)
    local story = mine[key]
    mine[key] = nil
    return story
end

function Done:forget(src)
    self.by_src[src] = nil
end

---Prompts em aberto por jogador: só uma opção oferecida, uma vez, vira story.signal choice.
local Prompts = {}
Prompts.__index = Prompts
M.Prompts = Prompts

function Prompts.new()
    return setmetatable({ by_src = {} }, Prompts)
end

---Guarda os prompts de uma cena mandada ao jogador src.
---@param src integer
---@param scene table cena preparada
function Prompts:offer(src, scene)
    for _, o in ipairs(scene.ops) do
        if o.op == 'prompt' then
            local opts = {}
            for _, opt in ipairs(o.options) do opts[opt.id] = true end
            self.by_src[src] = self.by_src[src] or {}
            self.by_src[src][scene.run_id .. ':' .. o.prompt_id] = { story = scene.story, options = opts }
        end
    end
end

---Consome a escolha; devolve a história (para o sinal) ou nil se o prompt não existe ou a opção não foi oferecida.
---@return string? story
function Prompts:take(src, run_id, prompt_id, option)
    local mine = self.by_src[src]
    if type(run_id) ~= 'string' or type(prompt_id) ~= 'string' or not mine then return nil end
    local key = run_id:lower() .. ':' .. prompt_id
    local p = mine[key]
    if not p or not p.options[option] then return nil end
    mine[key] = nil
    return p.story
end

function Prompts:forget(src)
    self.by_src[src] = nil
end

---Falas das cenas mandadas a cada jogador (voz no jogo, revisão do PR 118, R1): com a voz ligada, o
---cliente pede cada fala pelo índice da operação e o servidor manda a legenda com o áudio pelo mesmo
---caminho da conversa presencial (o texto nunca vem do cliente). Cada fala sai uma vez; guarda as
---últimas MAX_SCENES cenas do jogador (a seguinte chega enquanto a anterior ainda roda).
local Lines = {}
Lines.__index = Lines
M.Lines = Lines
Lines.MAX_SCENES = 4

function Lines.new()
    return setmetatable({ by_src = {} }, Lines)
end

---@param src integer
---@param scene table cena preparada
function Lines:offer(src, scene)
    local mine = self.by_src[src] or { order = {}, scenes = {} }
    self.by_src[src] = mine
    local key = scene.run_id .. ':' .. tostring(scene.seq)
    if not mine.scenes[key] then mine.order[#mine.order + 1] = key end
    mine.scenes[key] = { ops = scene.ops, used = {} }
    while #mine.order > Lines.MAX_SCENES do
        mine.scenes[table.remove(mine.order, 1)] = nil
    end
end

---A fala de índice `index` da cena (line, ou a fala do set_piece), uma vez.
---@return table? data para o talk:say (sem o ped local), table? speaker, string? text
function Lines:take(src, run_id, seq, index)
    local mine = self.by_src[src]
    if not mine or type(run_id) ~= 'string' or not math.tointeger(seq) or not math.tointeger(index) then return nil end
    local s = mine.scenes[run_id:lower() .. ':' .. tostring(math.tointeger(seq))]
    local i = math.tointeger(index)
    local o = s and s.ops[i]
    if not o or s.used[i] then return nil end
    local l = o.op == 'line' and o or (o.op == 'set_piece' and o.say) or nil
    if type(l) ~= 'table' or type(l.text) ~= 'string' or type(l.parts) ~= 'table' then return nil end
    s.used[i] = true
    local name = type(l.name) == 'string' and l.name or nil
    return { name = name, parts = l.parts, speech = l.speech, tone = l.tone, story = true }, { name = name }, l.text
end

function Lines:forget(src)
    self.by_src[src] = nil
end

---Sub-comando do admin (/lw_prologo): pular a cena, encerrar a história ou reiniciar (teste).
M.ADMIN = { pular = 'skip', encerrar = 'skip_all', reiniciar = 'restart' }

M.may_spawn = Actors.may_spawn
M.may_despawn = Actors.may_despawn

return M
