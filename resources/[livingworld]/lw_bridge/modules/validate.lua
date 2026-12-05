-- Validação de payloads recebidos do motor (docs/CONTRACT.md v0). Lógica pura.
-- Tudo o que chega do motor é tratado como dado não confiável.
local uuid = require 'modules.uuid'
local time = require 'modules.time'
local money = require 'modules.money'

local M = {}

-- Todos os tipos de comando do contrato v0 (os não implementados respondem 'rejected').
M.COMMAND_TYPES = {
    ['npc.materialize'] = true,
    ['npc.drive_to'] = true,
    ['npc.wait_for_player'] = true,
    ['npc.dematerialize'] = true,
    ['phone.send_message'] = true,
    ['money.charge_player'] = true,
    ['money.pay_player'] = true,
    -- v0.5 (ADR 0011 §5.1): painel do governador; sem lw_gov_enabled fica sem handler (not_implemented).
    ['gov.panel'] = true,
    -- extensão escort (F5-18 etapa 2): carro de escolta seguindo o líder em comboio.
    ['npc.escort_follow'] = true,
    -- extensão patrol (polícia física, Leva 1): viatura que patrulha e aborda um alvo.
    ['npc.patrol'] = true,
    ['npc.stop_target'] = true,
    -- conversa-presencial: fala presencial do NPC (legenda + fala ambiente). Sempre com handler.
    ['npc.say'] = true,
    -- capacidade story (prólogo, roteiro v1 §4): cena da história no cliente do jogador. Sempre com handler.
    ['story.scene'] = true,
    -- capacidade confront (ADR 0013 §7, AGR-03): briga no mundo; com lw_agr_enabled desligada responde
    -- rejected aggression_disabled.
    ['npc.confront'] = true,
}

local function is_short_string(v, max)
    return type(v) == 'string' and #v > 0 and #v <= max
end

---Valida o envelope de um comando.
---@param cmd any
---@return boolean ok, string? err
function M.command(cmd)
    if type(cmd) ~= 'table' then return false, 'invalid_command' end
    if not uuid.is_valid(cmd.id) then return false, 'invalid_command_id' end
    local seq = money.to_integer(cmd.seq)
    if seq == nil or seq < 0 then return false, 'invalid_seq' end
    if not is_short_string(cmd.type, 64) or not cmd.type:match('^[%w_]+%.[%w_%.]+$') then
        return false, 'invalid_type'
    end
    if cmd.payload ~= nil and type(cmd.payload) ~= 'table' then return false, 'invalid_payload' end
    if cmd.deadline ~= nil and time.parse_iso8601(cmd.deadline) == nil then
        return false, 'invalid_deadline'
    end
    return true
end

-- citizenid do Qbox: alfanumérico (gerado por GenerateUniqueIdentifier('citizenid')).
function M.citizenid(v)
    return type(v) == 'string' and #v >= 1 and #v <= 32 and v:match('^%w+$') ~= nil
end

function M.idempotency_key(v)
    return type(v) == 'string' and #v >= 1 and #v <= 128 and v:match('^[%w%-_:%.]+$') ~= nil
end

---Valida o payload de money.charge_player / money.pay_player.
---@param p any
---@param max_cents integer limite de segurança por operação
---@return table? normalized { citizenid, account, amount_cents, units, reason, idempotency_key }, string? err
function M.money_payload(p, max_cents)
    if type(p) ~= 'table' then return nil, 'invalid_payload' end
    if not M.citizenid(p.citizenid) then return nil, 'invalid_citizenid' end
    if p.account ~= 'bank' then return nil, 'invalid_account' end -- só "bank"
    local units, err = money.cents_to_units(p.amount_cents)
    if not units then return nil, err end
    local cents = money.to_integer(p.amount_cents)
    if max_cents and cents > max_cents then return nil, 'amount_over_limit' end
    if not is_short_string(p.reason, 200) then return nil, 'invalid_reason' end -- 1..200 caracteres
    if not M.idempotency_key(p.idempotency_key) then return nil, 'invalid_idempotency_key' end
    return {
        citizenid = p.citizenid,
        account = p.account,
        amount_cents = cents,
        units = units,
        reason = p.reason,
        idempotency_key = p.idempotency_key,
    }
end

return M
