-- Briga no mundo (capacidade confront; ADR 0013 §4.7 e §7, docs/CONTRACT.md): lógica pura do
-- comando npc.confront. Validação do payload (dado do motor = não confiável), o juiz que decide
-- quando a briga para, a contagem dos golpes, o freio dos eventos npc.combat e o state bag lw:combat.
-- As natives ficam em server/physical/confront.lua e client/physical/confront.lua.
local uuid = require 'modules.uuid'
local Text = require 'modules.phone.text'
local geo = require 'modules.physical.geo'
local Combat = require 'modules.physical.combat'

local M = {}

M.STEPS = { verbal = 1, shove = 2, brawl = 3 }
M.OUTCOMES = { 'done', 'target_down', 'target_floor', 'target_left', 'npc_hurt' }
M.DEFAULT_SPEECH = { 'GENERIC_INSULT_MED', 'GENERIC_INSULT_HIGH' }
M.BARK_MAX = 120
M.COMBAT_KINDS = { hit_dealt = true, hit_taken = true, target_down = true, disengaged = true }
-- Vida do ped do NPC abaixo da qual a briga para (ele apanhou demais): npc_hurt.
M.NPC_HURT_HP = 120
-- No máximo um npc.combat por tipo a cada 2 s (contrato).
M.COMBAT_EVENT_MS = 2000
-- Teto de golpes contados por relato (um relato forjado não vira 1000 golpes).
M.MAX_HITS_PER_REPORT = 3

---Lista fechada de falas ambientes (convar lw_agr_speech_codes, vírgulas). Vazia ou inválida = padrão.
---@param s string?
---@return table<string, boolean>
function M.parse_speech_codes(s)
    local out, n = {}, 0
    for code in tostring(s or ''):gmatch('[^,%s]+') do
        if code:match('^[A-Z][A-Z0-9_]*$') and #code <= 48 then
            out[code] = true
            n = n + 1
        end
    end
    if n == 0 then
        for _, c in ipairs(M.DEFAULT_SPEECH) do out[c] = true end
    end
    return out
end

local function citizenid(v)
    return type(v) == 'string' and #v >= 1 and #v <= 32 and v:match('^%w+$') ~= nil
end

local function int_in(v, lo, hi)
    local n = math.tointeger(v)
    return n ~= nil and n >= lo and n <= hi and n or nil
end

---Fala do degrau: até 120 caracteres, uma linha, sem controle nem marcação (<, >, ~ do GTA), e
---código de fala ambiente da lista fechada. A ponte nunca executa nada do texto.
---@return table? bark, string? err
function M.bark(v, speech_codes)
    if v == nil then return nil end
    if type(v) ~= 'table' then return nil, 'invalid_payload' end
    local text = Text.check(v.text, M.BARK_MAX, { single_line = true })
    if not text or text:find('[<>~]') then return nil, 'invalid_payload' end
    if type(v.speech) ~= 'string' or not speech_codes[v.speech] then return nil, 'invalid_payload' end
    return { text = text, speech = v.speech }
end

---Valida o payload do npc.confront (contrato, capacidade confront). Qualquer campo fora do formato
---é `invalid_payload` (inclusive a fala com 200 caracteres ou com marcação).
---@param p any
---@param opts { speech_codes: table<string, boolean> }
---@return table? normalized, string? err
function M.validate(p, opts)
    if type(p) ~= 'table' then return nil, 'invalid_payload' end
    if not uuid.is_valid(p.citizen_id) then return nil, 'invalid_citizen_id' end
    if type(p.task_id) ~= 'string' or not uuid.is_valid(p.task_id) then return nil, 'invalid_task_id' end
    if not uuid.is_valid(p.scene_id) then return nil, 'invalid_payload' end
    if type(p.target) ~= 'table' or not citizenid(p.target.citizenid) then return nil, 'invalid_payload' end
    if type(p.step) ~= 'string' or not M.STEPS[p.step] then return nil, 'invalid_payload' end
    if p.weapon ~= 'none' then return nil, 'invalid_payload' end
    local stop_hp = int_in(p.stop_hp, 0, 1000)
    if not stop_hp then return nil, 'invalid_payload' end
    if not geo.finite(p.max_distance_m) or p.max_distance_m < 1 or p.max_distance_m > 1000 then return nil, 'invalid_payload' end
    local timeout_s = int_in(p.timeout_s, 1, 3600)
    if not timeout_s then return nil, 'invalid_payload' end
    local bark, err = M.bark(p.bark, opts.speech_codes)
    if err then return nil, err end
    return {
        citizen_id = p.citizen_id:lower(),
        task_id = p.task_id,
        scene_id = p.scene_id:lower(),
        target_citizenid = p.target.citizenid,
        step = p.step,
        weapon = 'none',
        bark = bark,
        -- o freio só vale na briga (contrato): nos outros degraus é 0
        stop_hp = p.step == 'brawl' and stop_hp or 0,
        max_distance_m = p.max_distance_m + 0.0,
        timeout_s = timeout_s,
    }
end

---State bag lw:combat (só o servidor escreve): o que o cliente dono aplica e reaplica.
---@param p table payload normalizado
---@param target_net integer net id do ped do jogador
---@param rev integer revisão (muda a cada degrau)
function M.bag(p, target_net, rev)
    local b = { scene_id = p.scene_id, step = p.step, target_net = target_net, stop_hp = p.stop_hp, rev = rev }
    if p.bark then
        b.bark = p.bark.text
        b.speech = p.bark.speech
    end
    return b
end

---O valor do state bag tem o formato que o servidor escreve? (o cliente ignora o resto)
M.valid_bag = Combat.valid_bag

---Os dois valores de lw:combat são o mesmo degrau? (o servidor reescreve o que um cliente mudou)
function M.same_bag(a, b)
    if type(a) ~= 'table' or type(b) ~= 'table' then return a == b end
    for _, k in ipairs({ 'scene_id', 'step', 'target_net', 'stop_hp', 'rev', 'bark', 'speech' }) do
        if a[k] ~= b[k] then return false end
    end
    return true
end

---------------------------------------------------------------------------
-- Golpes da cena (por comando): quantos de cada lado e quem bateu primeiro.
---------------------------------------------------------------------------
local Tally = {}
Tally.__index = Tally

function M.tally() return setmetatable({ dealt = 0, taken = 0, first = nil }, Tally) end

---@param by 'npc'|'target' quem bateu (npc = o NPC bateu no jogador)
---@param n integer?
function Tally:hit(by, n)
    n = math.max(0, math.min(M.MAX_HITS_PER_REPORT, math.tointeger(n) or 1))
    if n == 0 then return end
    if by == 'npc' then self.dealt = self.dealt + n elseif by == 'target' then self.taken = self.taken + n else return end
    self.first = self.first or by
end

---------------------------------------------------------------------------
-- Juiz da briga: quando parar e com que desfecho.
---------------------------------------------------------------------------
---@param obs { health?: integer, dead?: boolean, dist?: number, npc_health?: integer, now_ms: integer }
---@param p table payload normalizado
---@param started_ms integer
---@return string? outcome nil = continua
function M.judge(obs, p, started_ms)
    if obs.dead then return 'target_down' end
    if obs.npc_health ~= nil and obs.npc_health <= M.NPC_HURT_HP then return 'npc_hurt' end
    -- freio em HP absoluto (só na briga; 0 = sem freio). A armadura não conta: só a vida do ped.
    if p.step == 'brawl' and p.stop_hp > 0 and obs.health ~= nil and obs.health <= p.stop_hp then return 'target_floor' end
    if obs.dist == nil or obs.dist > p.max_distance_m then return 'target_left' end
    if obs.now_ms - started_ms >= p.timeout_s * 1000 then return 'done' end
    return nil
end

---------------------------------------------------------------------------
-- Freio dos eventos npc.combat: no máximo um por tipo a cada 2 s, por cena.
---------------------------------------------------------------------------
local Gate = {}
Gate.__index = Gate

function M.combat_gate() return setmetatable({ last = {} }, Gate) end

function Gate:allow(kind, now_ms)
    if not M.COMBAT_KINDS[kind] then return false end
    local l = self.last[kind]
    if l ~= nil and now_ms - l < M.COMBAT_EVENT_MS then return false end
    self.last[kind] = now_ms
    return true
end

---Arma do golpe no contrato: 'unarmed' ou 'h<hash sem sinal>'.
---@param hash integer?
---@param unarmed_hash integer
function M.weapon_code(hash, unarmed_hash)
    local h = math.tointeger(hash)
    if not h or h == unarmed_hash or h == 0 then return 'unarmed' end
    if h < 0 then h = h + 4294967296 end
    if h < 0 or h > 4294967295 then return 'unarmed' end
    return 'h' .. tostring(h)
end

return M
