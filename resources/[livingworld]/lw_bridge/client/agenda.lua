-- lw_bridge (cliente): agenda do governador no gabinete (capacidade gov_agenda; ADR 0018 §2.4).
-- O servidor manda o visitante (o NPC que espera o governador agora) e este cliente faz o ped aparecer
-- no ponto `visitor` do gabinete (modules/places/config.lua) quando o governador chega perto, pela mesma
-- regra dos postos da residência (modules/places/materialize.lua: nada aparece nem some à vista). O ped
-- é de REDE (o servidor o confere e a conversa presencial o acha) e não migra. Quando a reunião acaba, o
-- visitante sai andando para a porta do gabinete e some escondido. Quem vem, quando e a falta são do
-- motor; o comparecimento é contado no servidor (coordenadas dele).
-- Convars replicadas: lw_gov_agenda_enabled (0) e lw_places_enabled (1; o gabinete).
if GetConvarInt('lw_gov_agenda_enabled', 0) ~= 1 or GetConvarInt('lw_places_enabled', 0) ~= 1 then return end

local Visitor = require 'modules.agenda.visitor'
local Config = require 'modules.places.config'
local Materializer = require 'modules.places.materialize'

local LOS_FLAGS = 1 | 16 | 256
local LEAVE_TIMEOUT_MS = 45000

local current = nil -- visitante mandado pelo servidor
local ped = nil
local ped_meeting = nil
local leaving = nil -- { ped, until_ms }
local mat = Materializer.new({ spawn_m = Visitor.SPAWN_RANGE_M, despawn_m = Visitor.DESPAWN_RANGE_M, max_spawn_per_step = 1, respawn_s = 30 })

local function office() return Config.pick_office(GetConvar('lw_places_office', 'arcadius')) end

local function is_hidden(pos)
    local x, y, z = pos.x + 0.0, pos.y + 0.0, pos.z + 1.0
    if not IsSphereVisible(x, y, z, 1.5) then return true end
    local cam = GetFinalRenderedCamCoord()
    local h = StartExpensiveSynchronousShapeTestLosProbe(cam.x, cam.y, cam.z, x, y, z, LOS_FLAGS, PlayerPedId(), 7)
    local _, hit = GetShapeTestResult(h)
    return hit == 1 or hit == true
end

local function load_model(model)
    local hash = joaat(model)
    if not IsModelInCdimage(hash) then return nil end
    RequestModel(hash)
    local t = GetGameTimer() + 5000
    while not HasModelLoaded(hash) and GetGameTimer() < t do Wait(10) end
    return HasModelLoaded(hash) and hash or nil
end

local function ground_z(p)
    RequestCollisionAtCoord(p.x + 0.0, p.y + 0.0, p.z + 0.0)
    local ok, z = GetGroundZFor_3dCoord(p.x + 0.0, p.y + 0.0, p.z + 2.0, false)
    if ok and math.abs(z - p.z) < 6.0 then return z end
    return p.z + 0.0
end

local function delete(p)
    if p and DoesEntityExist(p) then
        SetEntityAsMissionEntity(p, true, true)
        DeleteEntity(p)
    end
end

local function drop_ped()
    delete(ped)
    ped, ped_meeting = nil, nil
    TriggerServerEvent('lw_bridge:agenda:gone')
end

local function spawn(v, point)
    local hash = load_model(v.ped_model)
    if not hash then return end
    local p = CreatePed(4, hash, point.x + 0.0, point.y + 0.0, ground_z(point), (point.h or 0.0) + 0.0, true, true)
    SetModelAsNoLongerNeeded(hash)
    if not p or p == 0 then return end
    SetEntityAsMissionEntity(p, true, true)
    SetBlockingOfNonTemporaryEvents(p, true)
    SetEntityInvincible(p, true)
    SetPedCanRagdoll(p, false)
    local t = GetGameTimer() + 2000
    while not NetworkGetEntityIsNetworked(p) and GetGameTimer() < t do Wait(0) end
    local net_id = NetworkGetNetworkIdFromEntity(p)
    SetNetworkIdCanMigrate(net_id, false)
    TaskStartScenarioInPlace(p, Visitor.scenario(v.status), 0, true)
    ped, ped_meeting = p, v.meeting_id
    TriggerServerEvent('lw_bridge:agenda:spawned', { meeting_id = v.meeting_id, net_id = net_id })
end

---A reunião acabou (ou mudou de NPC): o visitante sai andando para a porta e some escondido.
local function send_away()
    if not ped then return end
    local door = office().entry
    leaving = { ped = ped, until_ms = GetGameTimer() + LEAVE_TIMEOUT_MS }
    ClearPedTasks(ped)
    TaskGoStraightToCoord(ped, door.x + 0.0, door.y + 0.0, door.z + 0.0, 1.0, -1, door.h or 0.0, 0.5)
    ped, ped_meeting = nil, nil
    TriggerServerEvent('lw_bridge:agenda:gone')
end

RegisterNetEvent('lw_bridge:agenda:visitor', function(v)
    local before = current
    current = type(v) == 'table' and v or nil
    if current and current.status == 'waiting' and (not before or before.meeting_id ~= current.meeting_id) then
        lib.notify({ title = Visitor.LABEL, description = Visitor.notice(current), type = 'inform' })
    end
    if ped and (not current or current.meeting_id ~= ped_meeting) then
        send_away()
    elseif ped and before and current and before.status ~= current.status then
        ClearPedTasks(ped)
        TaskStartScenarioInPlace(ped, Visitor.scenario(current.status), 0, true)
    end
end)

CreateThread(function()
    while true do
        Wait(1000)
        local point = office().visitor
        if leaving then
            local lp = leaving.ped
            if not DoesEntityExist(lp) then
                leaving = nil
            else
                local c = GetEntityCoords(lp)
                if GetGameTimer() > leaving.until_ms or is_hidden({ x = c.x, y = c.y, z = c.z }) then
                    delete(lp)
                    leaving = nil
                end
            end
        end
        if ped and not DoesEntityExist(ped) then drop_ped() end
        if point and current then
            local me = PlayerPedId()
            local c = GetEntityCoords(me)
            local pos = (me ~= 0 and not IsEntityDead(me)) and { x = c.x, y = c.y, z = c.z } or nil
            local actions = mat:step({
                now_ms = GetGameTimer(),
                pos = pos,
                faded = IsScreenFadedOut() or IsScreenFadingOut(),
                posts = { { id = 'visitor', pos = point, present = ped ~= nil, hidden = function() return is_hidden(point) end } },
            })
            for _, a in ipairs(actions) do
                if a[1] == 'spawn' and not ped and not leaving then spawn(current, point) end
                if a[1] == 'despawn' and ped then drop_ped() end
            end
        end
    end
end)

AddEventHandler('onResourceStop', function(name)
    if name ~= GetCurrentResourceName() then return end
    delete(ped)
    if leaving then delete(leaving.ped) end
end)
