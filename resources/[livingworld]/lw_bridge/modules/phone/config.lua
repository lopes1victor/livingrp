-- Convars da telefonia. Lógica pura (leitores injetados: GetConvar / GetConvarInt).
local Text = require 'modules.phone.text'

local M = {}

M.DEFAULTS = {
    lw_phone_refresh_s = 60,
    lw_phone_call_reply = 'Não consigo atender agora. Me manda mensagem.',
    lw_phone_contact_timeout_ms = 10000,
    lw_phone_dedupe_ttl_days = 7,
}

local function clamp(v, lo, hi)
    if type(v) ~= 'number' then return lo end
    if v < lo then return lo end
    if v > hi then return hi end
    return v
end

---@param get_string fun(name: string, default: string): string
---@param get_int fun(name: string, default: integer): integer
function M.load(get_string, get_int)
    local d = M.DEFAULTS
    local reply = Text.check(get_string('lw_phone_call_reply', d.lw_phone_call_reply), 200, { single_line = true })
    return {
        refresh_s = clamp(get_int('lw_phone_refresh_s', d.lw_phone_refresh_s), 10, 3600),
        call_reply = reply or d.lw_phone_call_reply,
        contact_timeout_ms = clamp(get_int('lw_phone_contact_timeout_ms', d.lw_phone_contact_timeout_ms), 1000, 30000),
        dedupe_ttl_s = clamp(get_int('lw_phone_dedupe_ttl_days', d.lw_phone_dedupe_ttl_days), 1, 365) * 86400,
    }
end

return M
