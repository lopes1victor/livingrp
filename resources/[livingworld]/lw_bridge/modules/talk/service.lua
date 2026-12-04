-- Conversa presencial, jogador -> NPC (capacidade talk): escolhe o NPC alvo, valida o texto e monta o
-- evento phone.message.inbound com channel "presencial" (mesmo pipeline do agente que o SMS usa).
-- O NPC vai por to_citizen_id (o UUID do motor): qualquer NPC materializado serve, com ou sem número no
-- diretório, e o jogador não precisa de celular (o número de cada lado vai só quando existe).
-- Lógica pura: posições, jogador e relógio vêm injetados; as natives ficam em server/talk.lua.
local Number = require 'modules.phone.number'
local Text = require 'modules.phone.text'
local uuid = require 'modules.uuid'

local M = {}

M.MAX_TEXT_CHARS = 300
M.DEFAULT_RANGE_M = 5.0
-- Tolerância extra na conferência do envio (o NPC anda entre abrir a caixa e enviar).
M.SEND_SLACK_M = 3.0

local function dist(a, b)
    return math.sqrt((a.x - b.x) ^ 2 + (a.y - b.y) ^ 2 + (a.z - b.z) ^ 2)
end

-- "Na frente": até ~50° do lado para onde o jogador olha (cosseno do ângulo).
M.FRONT_COS = 0.64

---Direção (x, y) normalizada de um vetor não confiável (a câmera vem do cliente); nil se não serve.
---@param v any
---@return { x: number, y: number }?
function M.facing(v)
    if type(v) ~= 'table' then return nil end
    local x, y = tonumber(v.x), tonumber(v.y)
    if not x or not y or x ~= x or y ~= y then return nil end
    local n = math.sqrt(x * x + y * y)
    if n < 1e-6 or n == math.huge then return nil end
    return { x = x / n, y = y / n }
end

---Prioridade do candidato (menor = melhor): 1 no mesmo carro do jogador, 2 na frente dele, 3 o resto.
local function rank(player_coords, c, opts)
    if opts.vehicle and opts.vehicle ~= 0 and c.vehicle == opts.vehicle then return 1 end
    local f = opts.facing
    if f then
        local dx, dy = c.coords.x - player_coords.x, c.coords.y - player_coords.y
        local n = math.sqrt(dx * dx + dy * dy)
        if n < 0.5 or (dx * f.x + dy * f.y) / n >= M.FRONT_COS then return 2 end
    end
    return 3
end

---NPC alvo da conversa, dentro do alcance (com ou sem número no diretório): primeiro o que está no
---mesmo carro do jogador, depois o que está na frente dele (câmera), e só então o mais próximo. Dentro
---de cada grupo, o mais perto (empate pelo citizen_id).
---@param player_coords { x: number, y: number, z: number }
---@param candidates { citizen_id: string, coords: table, vehicle?: integer }[] NPCs materializados
---@param entry_of fun(citizen_id: string): table? entrada { number, citizen_id, display_name } do diretório
---@param range_m? number
---@param opts? { vehicle?: integer, facing?: { x: number, y: number } } carro do jogador (0 = a pé) e para onde ele olha
---@return table? target { citizen_id, entry?, distance_m } (entry nil = fora do diretório: sem nome nem número)
function M.pick_target(player_coords, candidates, entry_of, range_m, opts)
    range_m = range_m or M.DEFAULT_RANGE_M
    opts = opts or {}
    local best
    for _, c in ipairs(candidates or {}) do
        if type(c.coords) == 'table' and uuid.is_valid(c.citizen_id) then
            local d = dist(player_coords, c.coords)
            if d <= range_m then
                local r = rank(player_coords, c, opts)
                if not best or r < best.rank or (r == best.rank and (d < best.distance_m or (d == best.distance_m and c.citizen_id < best.citizen_id))) then
                    best = { citizen_id = c.citizen_id, distance_m = d, rank = r }
                end
            end
        end
    end
    if not best then return nil end
    best.rank = nil
    best.entry = entry_of(best.citizen_id)
    return best
end

---Distância até o NPC da sessão (e a entrada dele), só se ele continua materializado e dentro do alcance.
---No envio NÃO se escolhe de novo o mais próximo: outro NPC mais perto não invalida a conversa já aberta.
---@param player_coords table
---@param candidates { citizen_id: string, coords: table }[]
---@param entry_of fun(citizen_id: string): table?
---@param citizen_id string NPC da sessão
---@param range_m number alcance + folga
---@return table? target { citizen_id, entry?, distance_m }
function M.session_target(player_coords, candidates, entry_of, citizen_id, range_m)
    for _, c in ipairs(candidates or {}) do
        if c.citizen_id == citizen_id and type(c.coords) == 'table' then
            local d = dist(player_coords, c.coords)
            if d > range_m then return nil end
            return { citizen_id = c.citizen_id, entry = entry_of(c.citizen_id), distance_m = d }
        end
    end
    return nil
end

---Evento phone.message.inbound do canal presencial. O NPC é o to_citizen_id; to_number (diretório) e
---from_number (celular do jogador no Qbox) vão só quando existem: o motor responde por npc.say, pelo
---citizenid, e completa o número do NPC.
---@param player { citizenid: string, phone_number: any }
---@param target { citizen_id: string, entry?: { number: string } }
---@param text any
---@return table? payload, string? reason
function M.message_event(player, target, text)
    if type(player) ~= 'table' or type(player.citizenid) ~= 'string' then return nil, 'player_unresolved' end
    if type(target) ~= 'table' or not uuid.is_valid(target.citizen_id) then return nil, 'npc_unresolved' end
    local clean, err = Text.check(text, M.MAX_TEXT_CHARS)
    if not clean then return nil, 'invalid_text:' .. err end
    local entry = target.entry
    return {
        from_citizenid = player.citizenid,
        from_number = Number.normalize(player.phone_number),
        to_citizen_id = target.citizen_id,
        to_number = type(entry) == 'table' and Number.normalize(entry.number) or nil,
        text = Text.trim(clean),
        has_embed = false,
        channel = 'presencial',
    }
end

---Sessões de "caixa de texto aberta": o token liga o source ao NPC escolhido, expira e vale uma vez.
local Sessions = {}
Sessions.__index = Sessions
M.Sessions = Sessions

---@param opts { gen_token: fun(): string, ttl_ms: integer }
function Sessions.new(opts)
    return setmetatable({ gen = opts.gen_token, ttl_ms = opts.ttl_ms, by_token = {}, by_src = {} }, Sessions)
end

---@param src integer
---@param citizen_id string
---@param now_ms integer
---@return string token
function Sessions:open(src, citizen_id, now_ms)
    local old = self.by_src[src]
    if old then self.by_token[old] = nil end -- uma caixa por jogador
    local token = self.gen()
    self.by_token[token] = { src = src, citizen_id = citizen_id, expires = now_ms + self.ttl_ms }
    self.by_src[src] = token
    return token
end

---Consome o token (uma vez). Só o mesmo source, dentro do prazo.
---@return string? citizen_id, string? reason
function Sessions:take(token, src, now_ms)
    if type(token) ~= 'string' then return nil, 'token_invalid' end
    local s = self.by_token[token]
    if not s then return nil, 'token_unknown' end
    if s.src ~= tonumber(src) then return nil, 'token_other_source' end
    self.by_token[token] = nil
    if self.by_src[s.src] == token then self.by_src[s.src] = nil end
    if now_ms > s.expires then return nil, 'token_expired' end
    return s.citizen_id
end

---@param src integer
function Sessions:forget(src)
    local t = self.by_src[src]
    if t then self.by_token[t] = nil end
    self.by_src[src] = nil
end

return M
