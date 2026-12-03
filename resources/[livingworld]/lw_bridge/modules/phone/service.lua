-- phone.send_message e phone.suggest_contact (ADR 0003, decisões 2 e 4). Lógica pura:
-- armazenamento (KVP), npwd, Qbox e a ida e volta ao cliente são injetados.
--
-- Dedupe persistente de phone.send_message (chave 'phone:send:<id do comando>'):
--   1. registro 'done'    -> devolve o resultado gravado, sem reenviar (vence inclusive o deadline);
--   2. registro 'sending' -> a ponte caiu entre gravar e confirmar: failed 'unknown_after_restart'
--                            sem reenviar (preferimos perder uma mensagem a duplicar);
--   3. sem registro       -> grava 'sending', chama emitMessage, grava 'done'.
-- Recusas sem efeito (payload inválido, npwd parado) não consomem o id.
local validate = require 'modules.validate'
local uuid = require 'modules.uuid'
local Number = require 'modules.phone.number'
local Text = require 'modules.phone.text'

local PhoneService = {}
PhoneService.__index = PhoneService

PhoneService.KEY_PREFIX = 'phone:send:'
PhoneService.MAX_TEXT_CHARS = 500
PhoneService.MAX_NAME_CHARS = 64
PhoneService.MAX_AVATAR_LEN = 512

---@class PhoneNpwd
---@field available fun(): boolean npwd iniciado?
---@field emit_message fun(sender: string, target: string, text: string) lança erro em falha

---@class PhonePlayers
---@field get_source fun(citizenid: string): integer? fonte se ONLINE
---@field get_phone fun(src: integer): any número do personagem (charinfo.phone)

---@class PhoneContacts
---@field suggest fun(src: integer, contact: table): boolean?, string? shown, erro ('client_timeout')

---@param opts { store: table, directory: table, npwd: PhoneNpwd, players: PhonePlayers, contacts?: PhoneContacts, now?: fun(): integer, log?: fun(level: string, msg: string) }
function PhoneService.new(opts)
    return setmetatable({
        store = opts.store,
        directory = opts.directory,
        npwd = opts.npwd,
        players = opts.players,
        contacts = opts.contacts,
        now = opts.now or os.time,
        log = opts.log or function() end,
    }, PhoneService)
end

function PhoneService.key(cmd_id)
    return PhoneService.KEY_PREFIX .. tostring(cmd_id):lower()
end

---Classifica um registro de dedupe para a limpeza periódica do KVP.
---'malformed' NÃO é apagado (só logado): apagar poderia reabrir o reenvio do comando.
---@param rec any
---@param now integer epoch s
---@param ttl_s integer
---@return 'keep'|'expired'|'malformed'
function PhoneService.classify(rec, now, ttl_s)
    if type(rec) ~= 'table' or type(rec.at) ~= 'number'
        or (rec.state ~= 'done' and rec.state ~= 'sending') then
        return 'malformed'
    end
    if now - rec.at > ttl_s then return 'expired' end
    return 'keep'
end

---Valida o payload de phone.send_message.
---@param p any
---@param directory table
---@return table? normalized { from_number, to_citizenid, to_number, text }, string? err
function PhoneService.validate_send(p, directory)
    if type(p) ~= 'table' then return nil, 'invalid_payload' end
    local from = Number.normalize(p.from_number)
    if not from or not directory:lookup(from) then return nil, 'unknown_from_number' end
    if not validate.citizenid(p.to_citizenid) then return nil, 'invalid_citizenid' end
    local to = Number.normalize(p.to_number)
    if not to then return nil, 'invalid_to_number' end
    if Number.is_npc(to) then return nil, 'invalid_to_number' end -- NPC -> NPC não passa pelo npwd
    local text, err = Text.check(p.text, PhoneService.MAX_TEXT_CHARS)
    if not text then return nil, err end
    return { from_number = from, to_citizenid = p.to_citizenid, to_number = to, text = text }
end

---Valida o payload de phone.suggest_contact.
---@param p any
---@param directory table
---@return table? normalized { to_citizenid, number, display_name, avatar_url? }, string? err
function PhoneService.validate_suggest(p, directory)
    if type(p) ~= 'table' then return nil, 'invalid_payload' end
    if not validate.citizenid(p.to_citizenid) then return nil, 'invalid_citizenid' end
    local n = Number.normalize(p.number)
    if not n or not directory:lookup(n) then return nil, 'unknown_number' end
    local name = Text.check(p.display_name, PhoneService.MAX_NAME_CHARS, { single_line = true })
    if not name then return nil, 'invalid_display_name' end
    local avatar
    if p.avatar_url ~= nil and p.avatar_url ~= '' then
        if type(p.avatar_url) ~= 'string' or #p.avatar_url > PhoneService.MAX_AVATAR_LEN
            or not p.avatar_url:match('^https://[%w%-%.]+[/%w%-%._~%%:@!$&\'()*+,;=?#]*$') then
            return nil, 'invalid_avatar_url' -- só https://
        end
        avatar = p.avatar_url
    end
    return { to_citizenid = p.to_citizenid, number = n, display_name = Text.trim(name), avatar_url = avatar }
end

---Resultado já gravado para este comando (KVP), se houver. Usado para que o resultado persistido
---vença o deadline após um reinício.
---@param cmd table
---@return string? status, string? detail, table? data
function PhoneService:recorded(cmd)
    if type(cmd) ~= 'table' or not uuid.is_valid(cmd.id) then return nil end
    local rec = self.store.get(PhoneService.key(cmd.id))
    if type(rec) ~= 'table' then return nil end
    if rec.state == 'done' then return rec.status, rec.detail, rec.data end
    return self:_give_up(cmd)
end

-- Registro 'sending' sem resultado (queda no meio): fecha como failed, sem reenviar.
function PhoneService:_give_up(cmd)
    local data = { delivered = false, uncertain = true }
    self.store.set(PhoneService.key(cmd.id), { state = 'done', status = 'failed', detail = 'unknown_after_restart',
        data = data, at = self.now() })
    self.log('warn', ('phone.send_message %s sem resultado após reinício; não reenviado'):format(cmd.id))
    return 'failed', 'unknown_after_restart', data
end

---@param cmd table comando phone.send_message
---@return string status, string? detail, table? data
function PhoneService:send_message(cmd)
    local key = PhoneService.key(cmd.id)
    local rec = self.store.get(key)
    if type(rec) == 'table' then
        if rec.state == 'done' then return rec.status, rec.detail, rec.data end
        return self:_give_up(cmd)
    end

    local p, err = PhoneService.validate_send(cmd.payload, self.directory)
    if not p then return 'rejected', err end

    -- Jogador offline NÃO é recusa: o npwd grava a mensagem e ela aparece quando ele abrir o app.
    local src = self.players.get_source(p.to_citizenid)
    if src then
        local phone = Number.normalize(self.players.get_phone(src))
        if phone and phone ~= p.to_number then return 'rejected', 'to_number_mismatch' end
    end

    if not self.npwd.available() then return 'failed', 'npwd_unavailable', { delivered = false } end

    self.store.set(key, { state = 'sending', at = self.now() })
    local ok, e = pcall(self.npwd.emit_message, p.from_number, p.to_number, p.text)
    local status, detail, data
    if ok then
        status, data = 'ok', { delivered = true, online = src ~= nil }
    else
        -- Não dá para saber se a mensagem foi gravada: não reenvia.
        self.log('error', ('emitMessage falhou (%s): %s'):format(cmd.id, tostring(e)))
        status, detail, data = 'failed', 'npwd_error', { delivered = false, online = src ~= nil, uncertain = true }
    end
    self.store.set(key, { state = 'done', status = status, detail = detail, data = data, at = self.now() })
    return status, detail, data
end

---@param cmd table comando phone.suggest_contact
---@return string status, string? detail, table? data
function PhoneService:suggest_contact(cmd)
    local p, err = PhoneService.validate_suggest(cmd.payload, self.directory)
    if not p then return 'rejected', err end
    local src = self.players.get_source(p.to_citizenid)
    if not src then return 'rejected', 'player_offline' end
    if not self.npwd.available() or not self.contacts then return 'failed', 'npwd_unavailable', { shown = false } end
    local shown, e = self.contacts.suggest(src, { name = p.display_name, number = p.number, avatar = p.avatar_url or '' })
    if shown == nil then return 'failed', e or 'client_timeout', { shown = false } end
    return 'ok', nil, { shown = shown == true }
end

return PhoneService
