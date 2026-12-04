-- Empurra a hora virtual do motor para o relógio do jogo (bug 1). Desligado por padrão
-- (convar lw_sync_game_clock 0): conflita com recursos de tempo/clima (qbx_weathersync, vSync).
local ClockSync = require 'modules.clock_sync'

local M = {}

---@param d { http: table, log: fun(level: string, msg: string), interval_s: integer }
function M.start(d)
    local function push(target)
        local status, body = d.http:request('GET', '/v1/health', nil, { auth = false, timeout_ms = 5000 })
        if status ~= 200 then return end
        local payload = ClockSync.payload(body)
        if payload then TriggerClientEvent('lw_bridge:clock:sync', target, payload) end
    end
    CreateThread(function()
        Wait(3000)
        while true do
            local ok, err = pcall(push, -1)
            if not ok then d.log('warn', 'sincronia do relógio falhou: ' .. tostring(err)) end
            Wait(d.interval_s * 1000)
        end
    end)
    AddEventHandler('playerJoining', function()
        local src = source
        SetTimeout(5000, function() pcall(push, src) end)
    end)
    d.log('info', 'relógio do jogo sincronizado com a hora virtual do motor')
end

return M
