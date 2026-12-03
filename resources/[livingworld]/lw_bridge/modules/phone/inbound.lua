-- Monta os eventos phone.message.inbound e phone.call.inbound a partir do contexto do npwd.
-- Lógica pura: o jogador já vem resolvido pelo source (no servidor, via qbx_core).
local Number = require 'modules.phone.number'
local Text = require 'modules.phone.text'

local M = {}

-- Limite da coluna npwd_messages.message.
M.MAX_TEXT_CHARS = 512

local function conversation_id(v)
    if type(v) == 'number' and v == math.floor(v) then return ('%d'):format(v) end
    if type(v) == 'string' and #v > 0 and #v <= 128 and v:match('^[%w%-_%+:%.]+$') then return v end
    return nil
end

local function truthy_flag(v)
    return v == true or v == 1 or v == '1' or v == 'true'
end

---Evento de mensagem do jogador para um número de NPC.
---ctx (onMessage do npwd): { data = { tgtPhoneNumber, message, conversationId, is_embed, embed, ... }, source }
---@param ctx table
---@param player { citizenid: string, phone_number: any }
---@param directory table Directory
---@return table? payload, string? reason
function M.message_event(ctx, player, directory)
    local data = type(ctx) == 'table' and ctx.data
    if type(data) ~= 'table' then return nil, 'contexto sem data' end
    local entry = directory:lookup(data.tgtPhoneNumber)
    if not entry then return nil, 'destino não é número de NPC ativo' end
    if type(player) ~= 'table' or type(player.citizenid) ~= 'string' then return nil, 'jogador não resolvido' end
    -- Número de origem vem do Qbox, não do payload do cliente.
    local from = Number.normalize(player.phone_number)
    if not from then return nil, 'jogador sem número de telefone' end
    local has_embed = truthy_flag(data.is_embed) or (data.embed ~= nil and data.embed ~= '')
    local text, err = Text.check(data.message == nil and '' or data.message, M.MAX_TEXT_CHARS,
        { allow_empty = has_embed })
    if not text then return nil, 'texto inválido (' .. err .. ')' end
    return {
        from_citizenid = player.citizenid,
        from_number = from,
        to_number = entry.number,
        text = text,
        npwd_conversation_id = conversation_id(data.conversationId),
        has_embed = has_embed,
    }
end

---Evento de ligação do jogador para um número de NPC (MVP: recusada automaticamente).
---@param player { citizenid: string, phone_number: any }
---@param caller? table incomingCaller do npwd { source, name, number }
---@param to_number string número de NPC (canônico)
---@return table? payload, string? reason
function M.call_event(player, caller, to_number)
    if type(player) ~= 'table' or type(player.citizenid) ~= 'string' then return nil, 'jogador não resolvido' end
    local from = Number.normalize(player.phone_number)
        or Number.normalize(type(caller) == 'table' and caller.number or nil)
    if not from then return nil, 'jogador sem número de telefone' end
    return {
        from_citizenid = player.citizenid,
        from_number = from,
        to_number = to_number,
        outcome = 'auto_declined',
    }
end

return M
