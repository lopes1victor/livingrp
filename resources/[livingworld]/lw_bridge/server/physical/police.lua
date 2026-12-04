-- Polícia física, Leva 1 (docs/CONTRACT.md, extensão patrol): npc.patrol e npc.stop_target.
--
-- npc.patrol: a viatura roda em laço pelos pontos (cada um encostado no nó de rua mais próximo
-- pelo cliente dono), com a direção longrange de sempre e a escada de stuck do drive.lua. Fim:
--   * timeout_s                                   -> ok {laps, coords, heading} (o motor manda outra)
--   * deadline, morte/destruição, stuck, supersede -> como nos outros comandos físicos
--   * policial a pé (abordagem anterior) que não volta ao volante em 20 s -> failed reenter_failed
--
-- npc.stop_target: vai até o alvo (cidadão materializado, jogador ou posição) com sirene, para a
-- ~25 m, o policial desce e vai a pé até stop_distance_m, e vira para o alvo. Fim (todos ok, com
-- data.outcome): stopped | target_fled (o alvo se afastou flee_distance_m do ponto em que foi
-- alcançado) | lost_sight (alvo sumido por lose_sight_s; depois de alcançado, também a mais de 300 m).
-- A viatura freia onde estiver, a ~25 m do alvo (nesta leva não encosta atrás dele). timeout_s/deadline ->
-- failed deadline. Não persegue nem decide nada depois: o motor (Leva 2) decide o próximo passo.
--
-- Recebe do orquestrador o contexto C (ver drive.lua) mais C.entry_of(citizen_id).
local Police = require 'modules.physical.police'
local Style = require 'modules.physical.style'
local Recovery = require 'modules.physical.recovery'
local Fsm = require 'modules.physical.fsm'
local geo = require 'modules.physical.geo'
local Spawn = require 'server.physical.spawn'
local Drive = require 'server.physical.drive'

local M = {}

local OWNER_TIMEOUT_MS = 2000
local REENTER_MS = 20000
local EXIT_MS = 8000
local SNAP_MAX_M = 80.0

local function round3(c)
    return { x = geo.round(c.x), y = geo.round(c.y), z = geo.round(c.z) }
end

local function result_data(entry)
    local snap = Spawn.snapshot(entry.ped, entry.veh)
    local c = (snap and snap.coords) or entry.last_coords or { x = 0.0, y = 0.0, z = 0.0 }
    return { coords = round3(c), heading = geo.round((snap and snap.heading) or entry.last_heading or 0.0, 1) }
end

---Posição do policial (do ped: a pé, ele não está onde está o carro).
local function officer_pos(entry)
    local s = Spawn.snapshot(entry.ped, nil)
    return s and s.coords or nil
end

local function publish_drive(C, entry, dest, opts)
    entry.drive_intent = {
        op = 'longrange', x = dest.x, y = dest.y, z = dest.z,
        speed = opts.speed, flags = Style.PRESET, stop_range = opts.stop_range,
        ability = 1.0, aggressiveness = opts.aggressiveness, siren = opts.siren,
    }
    entry.drive_dest = dest
    entry.siren_on = opts.siren == true or nil -- a dispensa desliga (server/physical/main.lua)
    C.set_drive(entry, entry.drive_intent)
end

local function in_driver_seat(entry)
    return Spawn.exists(entry.ped) and Spawn.exists(entry.veh) and GetPedInVehicleSeat(entry.veh, -1) == entry.ped
end

---Policial a pé (abordagem anterior) volta ao volante. true = sentou; false = não deu; nil = job encerrado.
function M.reenter(C, entry, job)
    if not entry.on_foot then return true end
    C.set_drive(entry, { op = 'enter' })
    local t0 = GetGameTimer()
    while not C.stale(job) do
        if in_driver_seat(entry) then
            entry.on_foot = nil
            return true
        end
        if GetGameTimer() - t0 >= REENTER_MS then return false end
        Wait(500)
    end
    return nil
end

---Encosta cada ponto no nó de rua mais próximo (pelo cliente dono); sem resposta, fica o ponto do motor.
function M.snap_route(C, entry, points)
    local src = Drive.owner_src(entry)
    local out = {}
    for i, w in ipairs(points) do
        local c = nil
        if src then
            local node = C.client_call('lw_bridge:physical:park_node', src, OWNER_TIMEOUT_MS, w)
            c = node and geo.coords(node)
        end
        out[i] = (c and geo.dist2d(c, w) <= SNAP_MAX_M) and c or w
    end
    return out
end

local function start_moving(C, entry, st)
    entry.recovery = entry.recovery or Recovery.new()
    entry.recovery:reset_drive()
    entry.stuck_window_ms = st.stuck_window_ms
    if entry.health then entry.health:start_drive(GetGameTimer(), st.stuck_window_ms) end
end

---------------------------------------------------------------------------
-- npc.patrol
---------------------------------------------------------------------------
function M.run_patrol(C, entry, job, p)
    local back = M.reenter(C, entry, job)
    if back == nil then return end
    if not back then
        entry.state = Fsm.S.STOPPED
        return C.finish(entry, job, 'failed', 'reenter_failed')
    end
    local points = M.snap_route(C, entry, p.waypoints)
    if C.stale(job) then return end
    local st = Style.resolve(p.driving_style)
    local route = Police.Route.new(points)
    local function go(dest)
        publish_drive(C, entry, dest, {
            speed = st.speed, stop_range = Style.stop_range(10, st.name), aggressiveness = st.aggressiveness, siren = false,
        })
    end
    go(route:current())
    start_moving(C, entry, st)
    local timeout_at = GetGameTimer() + p.timeout_s * 1000
    local last_emit = -math.huge

    while not C.stale(job) do
        local now = GetGameTimer()
        if C.deadline_passed(job) then return C.apply_event(entry, 'deadline') end
        if now >= timeout_at then
            C.apply_event(entry, 'police_done')
            local data = result_data(entry)
            data.laps = route.laps
            return C.finish(entry, job, 'ok', nil, data)
        end
        local snap = Spawn.snapshot(entry.ped, entry.veh)
        if snap and not entry.recovering then
            local nxt = route:observe(snap.coords)
            if nxt then
                go(nxt)
                if entry.health then entry.health:start_drive(now, st.stuck_window_ms) end
            end
            if now - last_emit >= C.position_interval_ms then
                last_emit = now
                C.emit_state(entry, 'en_route', nil, { distance_remaining_m = geo.round(geo.dist(snap.coords, route:current()), 1) })
            end
        end
        Wait(1000)
    end
end

---------------------------------------------------------------------------
-- npc.stop_target
---------------------------------------------------------------------------
---Onde está o alvo agora: coords e a entidade (nil = não se sabe).
function M.target_of(C, p)
    if p.coords then return p.coords, nil end
    local ped
    if p.target_citizenid then
        local src = C.get_source(p.target_citizenid)
        ped = src and GetPlayerPed(src)
    else
        local e = C.entry_of(p.target_citizen_id)
        ped = e and Fsm.has_entity(e.state) and e.ped or nil
    end
    if not ped or ped == 0 or not Spawn.exists(ped) then return nil, nil end
    local s = Spawn.snapshot(ped, nil)
    if not s then return nil, nil end
    return s.coords, ped
end

function M.run_stop(C, entry, job, p)
    if entry.health then entry.health:stop_drive() end
    local back = M.reenter(C, entry, job)
    if back == nil then return end
    if not back then
        entry.state = Fsm.S.STOPPED
        return C.finish(entry, job, 'failed', 'reenter_failed')
    end
    local st = Style.resolve('normal')
    local tracker = Police.Stop.new({
        stop_distance_m = p.stop_distance_m, flee_distance_m = p.flee_distance_m,
        lose_sight_s = p.lose_sight_s, fixed = p.coords ~= nil,
    }, GetGameTimer())
    local timeout_at = GetGameTimer() + p.timeout_s * 1000
    local dest, last_pub, last_emit, moving = nil, -math.huge, -math.huge, false

    local function done(outcome, tpos)
        local data = result_data(entry)
        data.outcome = outcome
        local me = officer_pos(entry)
        if me and tpos then data.distance_m = geo.round(geo.dist2d(me, tpos), 1) end
        C.apply_event(entry, 'police_done', entry.on_foot and 'on_foot' or nil)
        return C.finish(entry, job, 'ok', nil, data)
    end

    while not C.stale(job) do
        local now = GetGameTimer()
        if C.deadline_passed(job) or now >= timeout_at then return C.apply_event(entry, 'deadline') end
        local tpos, tped = M.target_of(C, p)
        local v = tracker:observe(now, officer_pos(entry), tpos)
        if v == 'lost_sight' or v == 'target_fled' then return done(v, tpos) end
        if v == 'stopped' then
            C.set_drive(entry, { op = 'face', target = tped and NetworkGetNetworkIdFromEntity(tped) or nil,
                x = tpos.x, y = tpos.y, z = tpos.z })
            return done('stopped', tpos)
        end
        if v == 'dismount' then
            -- freia onde estiver, a ~25 m do alvo, com pisca-alerta (a sirene fica ligada), e desce
            if entry.health then entry.health:stop_drive() end
            entry.drive_dest, entry.drive_intent = nil, nil
            C.set_drive(entry, { op = 'stop' })
            Wait(1500)
            if C.stale(job) then return end
            entry.on_foot = true
            C.set_drive(entry, { op = 'exit' })
            local t0 = GetGameTimer()
            while not C.stale(job) and in_driver_seat(entry) and GetGameTimer() - t0 < EXIT_MS do Wait(500) end
            if C.stale(job) then return end
            tracker:on_foot()
            dest, last_pub = nil, -math.huge
        elseif tpos and not entry.recovering then
            if tracker.phase == 'drive' then
                if not dest or (geo.dist2d(dest, tpos) > 15.0 and now - last_pub >= 3000) then
                    dest, last_pub = tpos, now
                    publish_drive(C, entry, tpos, {
                        speed = Police.RESPONSE.speed, stop_range = 8.0,
                        aggressiveness = Police.RESPONSE.aggressiveness, siren = p.siren,
                    })
                    if not moving then
                        moving = true
                        start_moving(C, entry, st)
                    end
                end
            elseif tracker.phase == 'walk' then
                if not dest or (geo.dist2d(dest, tpos) > 3.0 and now - last_pub >= 2000) then
                    dest, last_pub = tpos, now
                    C.set_drive(entry, { op = 'walk_to', target = tped and NetworkGetNetworkIdFromEntity(tped) or nil,
                        x = tpos.x, y = tpos.y, z = tpos.z, distance = p.stop_distance_m })
                end
            end
            if now - last_emit >= C.position_interval_ms then
                last_emit = now
                local me = officer_pos(entry)
                if me then C.emit_state(entry, 'en_route', nil, { distance_remaining_m = geo.round(geo.dist(me, tpos), 1) }) end
            end
        end
        Wait(1000)
    end
end

return M
