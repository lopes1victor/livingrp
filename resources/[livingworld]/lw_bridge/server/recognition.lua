-- Reconhecimento do governador na rua (capacidade recognition; modules/talk/recognition.lua).
-- O cliente avisa que tem um pedestre ambiente perto; o servidor pergunta ao motor com as coordenadas
-- do ped do jogador (lidas aqui, nunca do cliente) e devolve o tipo da reação e a legenda. O motor
-- decide e grava o evento street.recognition; sem reação, o cliente não recebe nada.
-- Convar: lw_recognition_enabled (0; use `setr`, o cliente também lê). No motor:
-- LW_STREET_RECOGNITION_ENABLED=true e `recognition` em LW_BRIDGE_CAPABILITIES.
local Recognition = require 'modules.talk.recognition'
local Speech = require 'modules.talk.speech'
local Throttle = require 'modules.throttle'

local M = {}

---Legenda "Pedestre: <fala>", segura (sem códigos do GTA) e curta (sem partir caractere UTF-8).
---@param line string
---@return string
function M.caption(line)
    local prefix = Recognition.LABEL .. ': '
    local parts = Speech.split_caption(Speech.sanitize(line), Recognition.CAPTION_MAX_BYTES - #prefix)
    return prefix .. (parts[1] or '...')
end

---@param deps { http: table, log: fun(level: string, msg: string), get_citizenid: fun(src: integer): string? }
function M.start(deps)
    local enabled = GetConvarInt('lw_recognition_enabled', 0) == 1
    local throttle = Throttle.new(Recognition.SERVER_RATE_MS)
    local hold = {} -- [src] = até quando (ms) não pergunta por este jogador
    local hold_all = 0
    local warned = false

    RegisterNetEvent('lw_bridge:recognition:ask', function()
        local src = source
        if not enabled then return end
        local now = GetGameTimer()
        if now < hold_all or (hold[src] and now < hold[src]) then return end
        if not throttle:allow(src, now) then return end
        local citizenid = deps.get_citizenid(src)
        if not citizenid then return end
        local ped = GetPlayerPed(src)
        if not ped or ped == 0 or not DoesEntityExist(ped) then return end
        local c = GetEntityCoords(ped)
        CreateThread(function()
            local status, body = deps.http:request('POST', '/v1/bridge/recognition',
                { citizenid = citizenid, coords = { x = c.x, y = c.y, z = c.z } },
                { timeout_ms = Recognition.HTTP_TIMEOUT_MS })
            local wait_ms, all = Recognition.hold_for(status, body)
            if all then
                hold_all = GetGameTimer() + wait_ms
                if not warned then
                    warned = true
                    deps.log('warn', ('reconhecimento na rua: motor respondeu %s; perguntas suspensas por %d s')
                        :format(tostring(status), wait_ms // 1000))
                end
            elseif wait_ms > 0 then
                hold[src] = GetGameTimer() + wait_ms
            end
            if status ~= 200 then return end
            warned = false
            local r = Recognition.parse_result(body)
            if not r then return end
            TriggerClientEvent('lw_bridge:recognition:react', src, { kind = r.kind, caption = M.caption(r.line) })
        end)
    end)

    AddEventHandler('playerDropped', function()
        local src = source
        hold[src] = nil
        throttle:forget(src)
    end)

    deps.log('info', ('reconhecimento na rua: %s'):format(enabled and 'ligado' or 'desligado'))
end

return M
