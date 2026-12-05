-- Resposta do motor para a residência (GET /v1/bridge/residence?citizenid=) e lista de governadores
-- forçados por convar (teste sem motor). Lógica pura.
local M = {}

M.CACHE_MS = 30000
M.HTTP_TIMEOUT_MS = 5000

---Valida o corpo do motor. Qualquer coisa fora do formato = não é governador (conservador).
---@param status integer
---@param body any
---@return table state { ok, governor, home_spawn_hold, guards = { { slot, citizen_id, name } } }
function M.parse(status, body)
    local none = { ok = false, governor = false, home_spawn_hold = false, guards = {} }
    if status ~= 200 or type(body) ~= 'table' or type(body.governor) ~= 'boolean' then return none end
    local out = { ok = true, governor = body.governor, home_spawn_hold = body.home_spawn_hold == true, guards = {} }
    if not body.governor or type(body.guards) ~= 'table' then return out end
    local seen = {}
    for _, g in ipairs(body.guards) do
        local slot = type(g) == 'table' and math.tointeger(g.slot) or nil
        if slot and slot >= 1 and slot <= 9 and not seen[slot] and type(g.citizen_id) == 'string' and #g.citizen_id <= 64 then
            seen[slot] = true
            local name = type(g.name) == 'string' and g.name:sub(1, 80) or ''
            out.guards[#out.guards + 1] = { slot = slot, citizen_id = g.citizen_id, name = name }
        end
    end
    table.sort(out.guards, function(a, b) return a.slot < b.slot end)
    return out
end

---`lw_places_force_governors` ("QBX001,QBX002"): quem é tratado como governador mesmo sem o motor.
---@param csv string?
---@param citizenid string?
---@return boolean
function M.forced(csv, citizenid)
    if type(csv) ~= 'string' or type(citizenid) ~= 'string' or citizenid == '' then return false end
    for id in csv:gmatch('[^,%s]+') do
        if id == citizenid then return true end
    end
    return false
end

return M
