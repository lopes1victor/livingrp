-- lw_bridge (cliente): reconhecimento do governador na rua (capacidade recognition).
-- A cada 2,5 s, a pé, procura um pedestre ambiente do GTA a até 8 m (vivo, humano, não de missão, fora de
-- carro, livre e com linha de visão) e, no máximo a cada 10 s, avisa o servidor. Se o motor decidir que
-- ele reconhece o governador, o servidor devolve o tipo da reação e a legenda: o pedestre reage pela API
-- de expressividade (client/expression.lua, export react) e a legenda "Pedestre: <fala>" aparece.
-- Quem é governador, a chance e a fala são do motor; o cliente não manda nada além do aviso.
-- Convar replicada: lw_recognition_enabled (0; `setr`).
local Recognition = require 'modules.talk.recognition'

local pending -- { ped, at }: o pedestre da última pergunta
local next_ask = 0

local function enabled()
    return GetConvarInt('lw_recognition_enabled', 0) == 1
end

---Pedestre ambiente mais perto que serve (nil se nenhum). A linha de visão (cara) só para os que
---passaram no resto.
local function find_pedestrian(me)
    local pos = GetEntityCoords(me)
    local cands = {}
    for _, ped in ipairs(GetGamePool('CPed')) do
        if ped ~= me then
            local dist = #(GetEntityCoords(ped) - pos)
            if dist <= Recognition.RANGE_M then
                local c = {
                    ped = ped,
                    dist = dist,
                    alive = not IsPedDeadOrDying(ped, true),
                    human = IsPedHuman(ped),
                    mission = IsEntityAMissionEntity(ped),
                    in_vehicle = IsPedInAnyVehicle(ped, false),
                    player = IsPedAPlayer(ped),
                    busy = IsPedUsingAnyScenario(ped) or IsPedInCombat(ped, 0) or IsPedFleeing(ped),
                    los = true,
                }
                if Recognition.eligible(c) then
                    c.los = HasEntityClearLosToEntity(ped, me, 17)
                    cands[#cands + 1] = c
                end
            end
        end
    end
    local best = Recognition.pick(cands)
    return best and best.ped or nil
end

CreateThread(function()
    while true do
        Wait(Recognition.CHECK_MS)
        if enabled() then
            local me = PlayerPedId()
            local now = GetGameTimer()
            if now >= next_ask and not IsPedInAnyVehicle(me, false) and not IsPedDeadOrDying(me, true) then
                local ped = find_pedestrian(me)
                if ped then
                    pending = { ped = ped, at = now }
                    next_ask = now + Recognition.ASK_MS
                    TriggerServerEvent('lw_bridge:recognition:ask')
                end
            end
        end
    end
end)

local function show_caption(text, ms)
    BeginTextCommandPrint('STRING')
    AddTextComponentSubstringPlayerName(text)
    EndTextCommandPrint(ms, true)
end

RegisterNetEvent('lw_bridge:recognition:react', function(data)
    local r = Recognition.parse_reaction(data)
    local p = pending
    pending = nil
    if not r or not p or GetGameTimer() - p.at > Recognition.PENDING_TTL_MS then return end
    local ped, me = p.ped, PlayerPedId()
    if not DoesEntityExist(ped) or IsPedDeadOrDying(ped, true) then return end
    if #(GetEntityCoords(ped) - GetEntityCoords(me)) > Recognition.RANGE_M * 2 then return end
    -- A reação pode ser recusada (cooldown do ped, ped ocupado): a fala aparece mesmo assim.
    pcall(function() return exports[GetCurrentResourceName()]:react(ped, r.kind, me) end)
    show_caption(r.caption, Recognition.CAPTION_MS)
end)
