-- Conversa com pedestre ambiente (capacidade ambient_talk): lógica pura da ponte. O pedestre NÃO é
-- cidadão do motor (sem IA, sem adoção): o motor devolve a fala de um DIÁLOGO de 3 a 4 falas escolhido
-- pelo momento e pelo mundo simulado (POST /v1/bridge/ambient-talk). A ponte só escolhe o ped, guarda o
-- andamento do diálogo por par jogador + ped e apresenta cada fala (legenda + expressão).
local Speech = require 'modules.talk.speech'

local M = {}

M.KEY_PREFIX = 'ambient:'
M.LABEL = 'Pedestre'
M.CONVO_TTL_MS = 120000
M.CHAIN_MS = 7000           -- jogador calado: a próxima fala entra na fila depois da fala anterior + isto
M.HTTP_TIMEOUT_MS = 5000
M.SPEECH_RANGE_M = 60.0     -- quem está a até isto do ped também recebe a legenda (igual ao alcance do client/expression.lua)
M.HOLD_UNSUPPORTED_MS = 300000
M.LINE_MAX_BYTES = 300
M.QUIRKS = { talkative = true, curt = true, funny = true, grumpy = true, shy = true }

---Chave de sessão do alvo ambiente ("ambient:<net id>") e o inverso.
function M.key(net) return M.KEY_PREFIX .. tostring(net) end
function M.net_of_key(key)
    if type(key) ~= 'string' then return nil end
    local n = key:match('^ambient:(%d+)$')
    return n and tonumber(n) or nil
end

-- Grupos de relacionamento de animais (nomes de grupo do jogo; GetPedRelationshipGroupHash existe no servidor,
-- GetPedType não). Peds nesses grupos nunca falam.
M.ANIMAL_GROUP_NAMES = {
    'ANIMAL', 'DOMESTIC_ANIMAL', 'DEER', 'COUGAR', 'COYOTE', 'HEN', 'PIG', 'RAT', 'SHARK', 'SHARK_HAMMER', 'SHARK_TIGER',
    'WILD_ANIMAL', 'BIRD', 'SEAGULL', 'PIGEON', 'CROW', 'FISH', 'DOLPHIN', 'WHALE', 'BOAR', 'RABBIT',
}

local function u32(h)
    if math.type(h) ~= 'integer' then return nil end
    return h & 0xFFFFFFFF
end

---Conjunto de hashes dos grupos de animais. hashfn = joaat do servidor (injetado: a lógica é pura).
function M.animal_groups(hashfn)
    local set = {}
    for _, name in ipairs(M.ANIMAL_GROUP_NAMES) do
        local h = u32(hashfn(name))
        if h then set[h] = true end
    end
    return set
end

---O grupo de relacionamento do ped é de animal? (hash do jogo, com ou sem sinal).
function M.is_animal_group(group_hash, set)
    local h = u32(group_hash)
    return h ~= nil and set[h] == true
end

---Quem recebe a legenda: o falante e todo jogador a até radius m do ped (sem repetir). players = { { src, coords } }.
function M.neighbors(ped_coords, players, radius, speaker_src)
    local out, seen = {}, {}
    if speaker_src ~= nil then out[1] = speaker_src; seen[speaker_src] = true end
    for _, pl in ipairs(type(players) == 'table' and players or {}) do
        local c = pl.coords
        if type(c) == 'table' and not seen[pl.src] then
            local d = math.sqrt((c.x - ped_coords.x) ^ 2 + (c.y - ped_coords.y) ^ 2 + (c.z - ped_coords.z) ^ 2)
            if d <= radius then out[#out + 1] = pl.src; seen[pl.src] = true end
        end
    end
    return out
end

---O ped serve? c = { alive, human, ambient, script_free, in_vehicle, player, materialized, dist }.
---Nunca: jogador, morto, não humano, de veículo, de missão, criado por outro recurso (qbx etc.) ou NPC da ponte.
---@param c table
---@param range_m number
function M.eligible(c, range_m)
    return type(c) == 'table' and c.alive == true and c.human == true and c.ambient == true and c.script_free == true
        and c.in_vehicle ~= true and c.player ~= true and c.materialized ~= true
        and type(c.dist) == 'number' and c.dist <= range_m
end

---O mais perto dos que servem (empate: menor net id).
function M.pick(cands, range_m)
    local best
    for _, c in ipairs(type(cands) == 'table' and cands or {}) do
        if M.eligible(c, range_m) and (not best or c.dist < best.dist or (c.dist == best.dist and c.net < best.net)) then best = c end
    end
    return best
end

---Resposta do motor -> fala validada, ou nil e o motivo.
---@return table? reply { line, tone, dialogue_id?, step, steps, done, recognized, quirk }, string? reason
function M.parse_reply(body)
    if type(body) ~= 'table' then return nil, 'invalid_response' end
    if body.say ~= true then return nil, type(body.reason) == 'string' and body.reason or 'invalid_response' end
    if type(body.line) ~= 'string' or body.line == '' or #body.line > M.LINE_MAX_BYTES then return nil, 'invalid_line' end
    if not Speech.is_tone(body.tone) then return nil, 'invalid_tone' end
    local step, steps = tonumber(body.step) or 0, tonumber(body.steps) or 1
    return {
        line = Speech.sanitize(body.line), tone = body.tone,
        dialogue_id = type(body.dialogue_id) == 'string' and #body.dialogue_id <= 80 and body.dialogue_id or nil,
        step = math.floor(step), steps = math.floor(steps), done = body.done == true or body.dialogue_id == nil,
        recognized = body.recognized == true, quirk = M.QUIRKS[body.quirk] and body.quirk or nil,
    }
end

---Quanto esperar quando o motor não atende (404/401: sem a capacidade; 0/5xx: fora do ar).
function M.hold_for(status)
    if status == 404 or status == 401 then return M.HOLD_UNSUPPORTED_MS end
    if status == 0 or (type(status) == 'number' and status >= 500) then return 30000 end
    return 0
end

-- Andamento dos diálogos por PAR jogador + ped (dois jogadores falando com o mesmo ped têm diálogos separados).
local Convos = {}
Convos.__index = Convos
M.Convos = Convos

local function ck(src, net) return tostring(src) .. ':' .. tostring(net) end

function Convos.new(ttl_ms) return setmetatable({ ttl = ttl_ms or M.CONVO_TTL_MS, by_key = {}, busy = {}, ver = 0 }, Convos) end

M.BUSY_MAX_MS = 15000 -- pedido em voo além disto (motor travado) deixa de bloquear o par

---Marca o par como "pedido em voo" ANTES do HTTP. false = já há um pedido em voo: descarte o segundo disparo
---(o encadeamento automático e a resposta do jogador não geram duas falas com o mesmo passo).
function Convos:try_begin(src, net, now_ms)
    local k = ck(src, net)
    local at = self.busy[k]
    if at and now_ms - at < M.BUSY_MAX_MS then return false end
    self.busy[k] = now_ms
    return true
end

---Fim do pedido em voo (qualquer desfecho).
function Convos:finish(src, net) self.busy[ck(src, net)] = nil end

---Guarda o estado depois de uma fala. Diálogo terminado limpa. Devolve a versão (para o encadeamento).
function Convos:record(src, net, reply, now_ms)
    local k = ck(src, net)
    if reply.done or not reply.dialogue_id then
        self.by_key[k] = nil
        return nil
    end
    self:prune(now_ms)
    self.ver = self.ver + 1
    self.by_key[k] = {
        id = reply.dialogue_id, step = reply.step + 1, recognized = reply.recognized, quirk = reply.quirk,
        expires = now_ms + self.ttl, ver = self.ver, src = src,
    }
    return self.ver
end

---Corpo `dialogue` da próxima requisição (nil = diálogo novo).
function Convos:next_ref(src, net, now_ms)
    local k = ck(src, net)
    local s = self.by_key[k]
    if not s then return nil end
    if now_ms > s.expires then
        self.by_key[k] = nil
        return nil
    end
    if not s.quirk then return nil end
    return { id = s.id, step = s.step, recognized = s.recognized, quirk = s.quirk }
end

---O encadeamento só vale se ninguém falou com o ped desde então.
function Convos:chain_valid(src, net, ver) local s = self.by_key[ck(src, net)]; return s ~= nil and s.ver == ver end
function Convos:forget(src, net) self.by_key[ck(src, net)] = nil end

---Poda os diálogos vencidos (chamada a cada fala registrada).
function Convos:prune(now_ms)
    for k, s in pairs(self.by_key) do
        if now_ms > s.expires then self.by_key[k] = nil end
    end
end

---Jogador saiu: apaga todos os diálogos dele.
function Convos:forget_player(src)
    local prefix = tostring(src) .. ':'
    for k, s in pairs(self.by_key) do
        if s.src == src then self.by_key[k] = nil end
    end
    for k in pairs(self.busy) do
        if k:sub(1, #prefix) == prefix then self.busy[k] = nil end
    end
end

return M
