-- Conversa presencial, jogador -> NPC (capacidade talk): escolhe o NPC alvo, valida o texto e monta o
-- evento phone.message.inbound com channel "presencial" (mesmo pipeline do agente que o SMS usa).
-- Lógica pura: posições, jogador e relógio vêm injetados; as natives ficam em server/talk.lua.
local Number = require 'modules.phone.number'
local Text = require 'modules.phone.text'

local M = {}

M.MAX_TEXT_CHARS = 300
M.DEFAULT_RANGE_M = 5.0
-- Tolerância extra na conferência do envio (o NPC anda entre abrir a caixa e enviar).
M.SEND_SLACK_M = 3.0

local function dist(a, b)
    return math.sqrt((a.x - b.x) ^ 2 + (a.y - b.y) ^ 2 + (a.z - b.z) ^ 2)
end

---NPC mais próximo do jogador, dentro do alcance, que tem número (contato) no diretório.
---@param player_coords { x: number, y: number, z: number }
---@param candidates { citizen_id: string, coords: table }[] NPCs materializados
---@param entry_of fun(citizen_id: string): table? entrada { number, citizen_id, display_name } do diretório
---@param range_m? number
---@return table? target { citizen_id, entry, distance_m }
---@return boolean unlisted há NPC materializado no alcance, mas sem número no diretório (não dá para conversar)
function M.pick_target(player_coords, candidates, entry_of, range_m)
    range_m = range_m or M.DEFAULT_RANGE_M
    local best
    local unlisted = false
    for _, c in ipairs(candidates or {}) do
        if type(c.coords) == 'table' then
            local d = dist(player_coords, c.coords)
            local entry = d <= range_m and entry_of(c.citizen_id) or nil
            if entry and (not best or d < best.distance_m or (d == best.distance_m and c.citizen_id < best.citizen_id)) then
                best = { citizen_id = c.citizen_id, entry = entry, distance_m = d }
            elseif d <= range_m and not entry then
                unlisted = true
            end
        end
    end
    return best, unlisted
end

---Distância até o NPC da sessão (e a entrada dele), só se ele continua materializado e dentro do alcance.
---No envio NÃO se escolhe de novo o mais próximo: outro NPC mais perto não invalida a conversa já aberta.
---@param player_coords table
---@param candidates { citizen_id: string, coords: table }[]
---@param entry_of fun(citizen_id: string): table?
---@param citizen_id string NPC da sessão
---@param range_m number alcance + folga
---@return table? target { citizen_id, entry, distance_m }
function M.session_target(player_coords, candidates, entry_of, citizen_id, range_m)
    for _, c in ipairs(candidates or {}) do
        if c.citizen_id == citizen_id and type(c.coords) == 'table' then
            local d = dist(player_coords, c.coords)
            local entry = d <= range_m and entry_of(c.citizen_id) or nil
            if entry then return { citizen_id = c.citizen_id, entry = entry, distance_m = d } end
            return nil
        end
    end
    return nil
end

---Evento phone.message.inbound do canal presencial.
---@param player { citizenid: string, phone_number: any }
---@param entry { number: string }
---@param text any
---@return table? payload, string? reason
function M.message_event(player, entry, text)
    if type(player) ~= 'table' or type(player.citizenid) ~= 'string' then return nil, 'player_unresolved' end
    if type(entry) ~= 'table' or type(entry.number) ~= 'string' then return nil, 'npc_without_number' end
    -- O número de origem vem do Qbox (o motor responde por citizenid; o número só fecha o contrato).
    local from = Number.normalize(player.phone_number)
    if not from then return nil, 'player_without_phone' end
    local clean, err = Text.check(text, M.MAX_TEXT_CHARS)
    if not clean then return nil, 'invalid_text:' .. err end
    return {
        from_citizenid = player.citizenid,
        from_number = from,
        to_number = entry.number,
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
