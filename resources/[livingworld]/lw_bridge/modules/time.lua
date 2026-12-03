-- Datas ISO-8601 UTC sem depender do fuso do servidor. Lógica pura.
local M = {}

-- Dias desde 1970-01-01 (algoritmo days_from_civil de Howard Hinnant).
local function days_from_civil(y, m, d)
    if m <= 2 then y = y - 1 end
    local era = (y >= 0 and y or y - 399) // 400
    local yoe = y - era * 400
    local mp = (m > 2) and (m - 3) or (m + 9)
    local doy = (153 * mp + 2) // 5 + d - 1
    local doe = yoe * 365 + yoe // 4 - yoe // 100 + doy
    return era * 146097 + doe - 719468
end

local function is_leap(y)
    return (y % 4 == 0 and y % 100 ~= 0) or y % 400 == 0
end

local DAYS_IN_MONTH = { 31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31 }

---Converte 'YYYY-MM-DDTHH:MM:SS[.fff](Z|±HH:MM|±HHMM)' em segundos desde a época (UTC).
---Exige fuso explícito: data sem fuso é ambígua e é recusada.
---@param s any
---@return number? epoch
function M.parse_iso8601(s)
    if type(s) ~= 'string' or #s > 40 then return nil end
    local y, mo, d, h, mi, se, frac, tz =
        s:match('^(%d%d%d%d)%-(%d%d)%-(%d%d)[Tt ](%d%d):(%d%d):(%d%d)(%.?%d*)(.*)$')
    if not y then return nil end
    y, mo, d, h, mi, se = tonumber(y), tonumber(mo), tonumber(d), tonumber(h), tonumber(mi), tonumber(se)
    if mo < 1 or mo > 12 or h > 23 or mi > 59 or se > 60 then return nil end
    local dim = DAYS_IN_MONTH[mo]
    if mo == 2 and is_leap(y) then dim = 29 end
    if d < 1 or d > dim then return nil end
    local fraction = 0
    if frac ~= '' then
        if frac == '.' then return nil end
        fraction = tonumber('0' .. frac) or 0
    end
    local offset
    if tz == 'Z' or tz == 'z' then
        offset = 0
    else
        local sign, oh, om = tz:match('^([%+%-])(%d%d):?(%d%d)$')
        if not sign then return nil end
        oh, om = tonumber(oh), tonumber(om)
        if oh > 23 or om > 59 then return nil end
        offset = (oh * 3600 + om * 60) * (sign == '-' and -1 or 1)
    end
    return days_from_civil(y, mo, d) * 86400 + h * 3600 + mi * 60 + se + fraction - offset
end

---Formata segundos desde a época como ISO-8601 UTC ('2026-12-03T04:20:00Z').
---@param epoch? number padrão os.time()
---@return string
function M.iso_utc(epoch)
    return os.date('!%Y-%m-%dT%H:%M:%SZ', math.floor(epoch or os.time()))
end

return M
