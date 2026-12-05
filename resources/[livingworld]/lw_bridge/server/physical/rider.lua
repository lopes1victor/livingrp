-- Segurança no banco do passageiro do carro oficial (comboio em formação, fase C; CONTRACT.md,
-- capacidade convoy): npc.escort_follow com position = 'aboard'. Ele não dirige: vai sentado no carro
-- do líder (entrada criada com board_citizen_id) e faz o ritual do embarque e do desembarque
-- (modules/physical/rider.lua). Fim como na escolta: líder sumiu -> ok leader_gone; a pé e longe do
-- carro oficial por tempo demais -> failed escort_lost; timeout_s -> failed deadline.
local Rider = require 'modules.physical.rider'
local Guard = require 'modules.physical.guard'
local Fsm = require 'modules.physical.fsm'
local geo = require 'modules.physical.geo'
local Spawn = require 'server.physical.spawn'

local M = {}

M.LOST_M = 300.0       -- a pé, mais longe que isto do carro oficial...
M.LOST_FOR_MS = 90000  -- ...por isto: escort_lost (o motor tira de vista e faz nascer de novo)

local function coords(ent)
    local c = GetEntityCoords(ent)
    return { x = c.x, y = c.y, z = c.z }
end

---Carro do líder no mundo (o carro oficial), ou nil.
function M.host_of(C, p)
    local h = C.entry_of(p.leader_citizen_id)
    if h and Fsm.has_entity(h.state) and h.has_vehicle == true and Spawn.exists(h.veh) then return h end
    return nil
end

---Sentado no banco do passageiro (ou em qualquer banco) do carro oficial?
function M.seated(entry, host)
    return Spawn.exists(entry.ped) and host ~= nil and GetVehiclePedIsIn(entry.ped, false) == host.veh
end

---Leitura do mundo para Rider:step.
function M.sense(C, entry, p, host, now)
    local s = { now = now, host_ok = host ~= nil, rider_seated = false, rider_on_foot = false,
        gov_present = false, gov_on_foot = false, gov_in_host = false }
    if host then
        s.host_speed = GetEntitySpeed(host.veh)
        -- chegada ao destino com este governador a bordo (drive.lua grava leader.curb)
        if host.curb and host.curb.passenger ~= nil and host.curb.passenger == p.protect_citizenid then
            s.curb_id = host.curb.id
        end
    end
    if Spawn.exists(entry.ped) then
        local v = GetVehiclePedIsIn(entry.ped, false)
        s.rider_on_foot = v == 0
        s.rider_seated = host ~= nil and v == host.veh
        s.rider_in_other_vehicle = v ~= 0 and (host == nil or v ~= host.veh)
    end
    local src = p.protect_citizenid and C.get_source(p.protect_citizenid) or nil
    local gped = src and GetPlayerPed(src) or 0
    if gped and gped ~= 0 and DoesEntityExist(gped) then
        s.gov_present, s.gov_ped = true, gped
        local gv = GetVehiclePedIsIn(gped, false)
        s.gov_on_foot = gv == 0
        s.gov_in_host = host ~= nil and gv == host.veh
        if host then s.gov_dist_host = geo.dist(coords(gped), coords(host.veh)) end
    end
    return s
end

---Aplica as ações de Rider:step (intenções lw:drive no ped dele, com o carro oficial como carro).
function M.apply(C, entry, p, host, actions, s)
    local host_net = host and NetworkGetNetworkIdFromEntity(host.veh) or nil
    local gov_net = s.gov_ped and NetworkGetNetworkIdFromEntity(s.gov_ped) or nil
    for _, a in ipairs(actions) do
        local k = a[1]
        -- todas as intenções levam o carro oficial (veh): o cliente só aplica com um carro de referência
        if k == 'exit' then
            entry.on_foot = true
            C.set_drive(entry, { op = 'exit', veh = host_net })
        elseif k == 'alight' and host_net and gov_net then
            -- desce e abre a porta traseira do lado do governador para ele sair (client/physical/main.lua)
            entry.on_foot = true
            C.set_drive(entry, { op = 'alight', veh = host_net, door_veh = host_net, target = gov_net, gov_cid = p.protect_citizenid })
        elseif k == 'bodyguard' and gov_net then
            entry.on_foot = true
            -- ao lado do governador, e é ele quem abre a porta do embarque (lw:waiting do carro oficial)
            C.set_drive(entry, { op = 'bodyguard', veh = host_net, target = gov_net, side = 1, ring = Guard.RIDER_RING,
                gov_cid = p.protect_citizenid, door_veh = host_net })
        elseif k == 'enter' and host_net then
            entry.on_foot = true
            C.set_drive(entry, { op = 'enter', seat = entry.board_seat or 0, veh = host_net })
        elseif k == 'hold' then
            entry.on_foot = nil
            C.set_drive(entry, { op = 'hold', veh = host_net })
        end
    end
end

M.RECALL_NEAR_M = 40.0   -- carro oficial a até isto e parado: volta a sentar nele
M.RECALL_MS = 20000

---Desfazer a comitiva com o segurança a pé (npc.dematerialize when_hidden): volta ao banco do carro
---oficial se ele está ali parado; sem sentar (ou sem carro), sai andando (wander_foot) até ninguém ver.
---Nunca teleporta. true = seguiu; nil = job encerrado de fora.
function M.recall(C, entry, job)
    if not Spawn.exists(entry.ped) or GetVehiclePedIsIn(entry.ped, false) ~= 0 then return true end
    local host = M.host_of(C, { leader_citizen_id = entry.board_of })
    if host and GetEntitySpeed(host.veh) < 2.0 and geo.dist(coords(entry.ped), coords(host.veh)) <= M.RECALL_NEAR_M then
        C.set_drive(entry, { op = 'enter', seat = entry.board_seat or 0, veh = NetworkGetNetworkIdFromEntity(host.veh) })
        local t0 = GetGameTimer()
        while GetGameTimer() - t0 < M.RECALL_MS do
            if C.stale(job) then return nil end
            if not Spawn.exists(entry.ped) or not Spawn.exists(host.veh) then break end
            if GetVehiclePedIsIn(entry.ped, false) == host.veh then
                entry.on_foot = nil
                C.set_drive(entry, { op = 'hold' })
                return true
            end
            Wait(500)
        end
    end
    if C.stale(job) then return nil end
    if Spawn.exists(entry.ped) and GetVehiclePedIsIn(entry.ped, false) == 0 then
        C.set_drive(entry, { op = 'wander_foot' })
    end
    return true
end

M.STAY_MS = 10000 -- desfazendo: sentado no oficial parado e sem sumir nisto, desce e sai andando

---Desfazer a comitiva com o segurança sentado no carro oficial (revisão do #129, R4): se o oficial
---fica parado ao lado do governador, o segurança não some (alguém perto ou vendo) e sobraria o
---'forced' dos 600 s, à vista. Passado STAY_MS, com o oficial parado, ele desce ('exit') e sai
---andando ('wander_foot') até ninguém ver. Com o oficial andando, vai junto e some com ele.
---@param elapsed_ms integer tempo desde o início do npc.dematerialize
function M.dissolve_tick(C, entry, elapsed_ms)
    if not Spawn.exists(entry.ped) or elapsed_ms < M.STAY_MS then return end
    local v = GetVehiclePedIsIn(entry.ped, false)
    if v ~= 0 then
        if entry.leaving_host == nil and GetEntitySpeed(v) < 1.0 then
            entry.leaving_host = 'exit'
            entry.on_foot = true
            C.set_drive(entry, { op = 'exit', veh = NetworkGetNetworkIdFromEntity(v) })
        end
    elseif entry.leaving_host ~= 'wander' then
        entry.leaving_host = 'wander'
        entry.on_foot = true
        C.set_drive(entry, { op = 'wander_foot' })
    end
end

local function result_data(entry)
    local c = Spawn.exists(entry.ped) and coords(entry.ped) or entry.last_coords or { x = 0.0, y = 0.0, z = 0.0 }
    return {
        coords = { x = geo.round(c.x), y = geo.round(c.y), z = geo.round(c.z) },
        heading = geo.round(Spawn.exists(entry.ped) and GetEntityHeading(entry.ped) or entry.last_heading or 0.0, 1),
    }
end

function M.run_aboard(C, entry, job, p)
    if entry.health then entry.health:stop_drive() end
    local host = M.host_of(C, p)
    if not host then
        C.apply_event(entry, 'escort_ended')
        return C.finish(entry, job, 'ok', 'leader_gone', result_data(entry))
    end
    -- o líder lê a formação pelas entradas em escorting (C.convoy_of): o oficial não parte sem ele
    entry.convoy = { leader = p.leader_citizen_id, position = 'aboard', gap = 0 }
    local now0 = GetGameTimer()
    -- sem protect_citizenid (capacidade guards desligada): só vai sentado, sem ritual
    local rider = p.protect_citizenid and Rider.new(now0, M.seated(entry, host)) or nil
    local timeout_at = now0 + p.timeout_s * 1000
    local far_since = nil
    while not C.stale(job) do
        Wait(1000)
        if C.stale(job) then return end
        local now = GetGameTimer()
        if C.deadline_passed(job) or now >= timeout_at then
            return C.apply_event(entry, 'deadline')
        end
        host = M.host_of(C, p)
        if not host then
            C.apply_event(entry, 'escort_ended')
            return C.finish(entry, job, 'ok', 'leader_gone', result_data(entry))
        end
        if rider then
            local s = M.sense(C, entry, p, host, now)
            M.apply(C, entry, p, host, rider:step(s), s)
        end
        -- ficou para trás a pé (o oficial partiu no teto da espera): o motor tira de vista e refaz
        local d = (Spawn.exists(entry.ped) and not M.seated(entry, host)) and geo.dist(coords(entry.ped), coords(host.veh)) or nil
        if d and d > M.LOST_M then
            far_since = far_since or now
            if now - far_since >= M.LOST_FOR_MS then
                C.apply_event(entry, 'escort_ended')
                C.log('info', ('%s: segurança do carro oficial ficou para trás (%.0fm)'):format(entry.citizen_id, d))
                return C.finish(entry, job, 'failed', 'escort_lost')
            end
        else
            far_since = nil
        end
    end
end

return M
