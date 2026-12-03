-- Orquestrador físico do NPC (ADR 0002; F2-08 + drive_to básico da F2-09).
-- Comandos npc.* são ASSÍNCRONOS: o handler aceita, roda numa thread própria e reporta o
-- resultado no fim; o progresso vai por eventos npc.entity.state.
-- A ponte só executa e reporta: decidir abortar, trocar de carro etc. é do motor.
-- Exceções de segurança física (apagar zumbi/órfão, TTL), sempre reportadas.
local PhysConfig = require 'modules.physical.config'
local Payload = require 'modules.physical.payload'
local Fsm = require 'modules.physical.fsm'
local SpawnPick = require 'modules.physical.spawnpick'
local Health = require 'modules.physical.health'
local Style = require 'modules.physical.style'
local Registry = require 'modules.physical.registry'
local Journal = require 'modules.command_journal'
local geo = require 'modules.physical.geo'
local Spawn = require 'server.physical.spawn'

local M = {}

local SCOPE_M = 424.0 -- escopo padrão do OneSync

local cfg, deps, registry
local entries = {} -- citizen_id -> entry

local function log(level, msg) deps.log(level, '[física] ' .. msg) end

---------------------------------------------------------------------------
-- Jogadores (posições conhecidas pelo servidor)
---------------------------------------------------------------------------
local function player_coords(src)
    local ped = GetPlayerPed(src)
    if not ped or ped == 0 or not DoesEntityExist(ped) then return nil end
    local c = GetEntityCoords(ped)
    return { x = c.x, y = c.y, z = c.z }
end

---Jogadores do bucket: lista { src, coords }.
local function players_in_bucket(bucket)
    local out = {}
    for _, id in ipairs(GetPlayers()) do
        local src = tonumber(id)
        if src and GetPlayerRoutingBucket(src) == bucket then
            local c = player_coords(src)
            if c then out[#out + 1] = { src = src, coords = c } end
        end
    end
    return out
end

---lib.callback para um cliente com timeout próprio (o padrão do ox_lib é 5 min).
local function client_call(name, src, timeout_ms, ...)
    local p = promise.new()
    local done = false
    local ok = pcall(lib.callback, name, src, function(...)
        if done then return end
        done = true
        p:resolve({ ... })
    end, ...)
    if not ok then return nil end
    SetTimeout(timeout_ms, function()
        if done then return end
        done = true
        p:resolve(false)
    end)
    local r = Citizen.Await(p)
    if not r then return nil end
    return table.unpack(r)
end

---------------------------------------------------------------------------
-- Eventos npc.entity.state
---------------------------------------------------------------------------
local function emit_state(entry, state, detail, extra)
    local snap = Spawn.snapshot(entry.ped, entry.veh)
    if snap then
        entry.last_coords, entry.last_heading = snap.coords, snap.heading
    end
    local coords = entry.last_coords or entry.anchor or { x = 0.0, y = 0.0, z = 0.0 }
    local payload = {
        citizen_id = entry.citizen_id,
        task_id = entry.task_id,
        command_id = entry.job and entry.job.cmd_id or entry.last_cmd_id,
        state = state,
        coords = { x = geo.round(coords.x), y = geo.round(coords.y), z = geo.round(coords.z) },
        heading = geo.round(entry.last_heading or 0.0, 1),
        detail = detail,
        state_seq = registry:next_state_seq(entry.citizen_id, os.time()),
    }
    if snap then payload.speed_mps = geo.round(snap.speed, 1) end
    for k, v in pairs(extra or {}) do payload[k] = v end
    local key = state == 'en_route' and ('npc_en_route:' .. entry.citizen_id) or nil
    deps.emit('npc.entity.state', payload, key)
end

---------------------------------------------------------------------------
-- Jobs (um comando físico ativo por cidadão)
---------------------------------------------------------------------------
local function stale(job) return job.cancelled or job.done end

local function finish(entry, job, status, detail, data)
    if job.done then return end
    job.done = true
    job.complete(status, detail, data)
    if entry.job == job then entry.job = nil end
end

local function supersede(entry)
    local job = entry.job
    if job and not job.done then
        job.cancelled = true
        finish(entry, job, 'failed', 'superseded')
    end
    entry.job = nil
end

local last_known = {} -- citizen_id -> { coords, heading } da última entidade apagada (already_gone)

local function drop_entry(entry)
    local cur = entries[entry.citizen_id]
    if cur ~= nil and cur ~= entry then return end -- outra entrada (nova) já assumiu o cidadão
    entries[entry.citizen_id] = nil
    registry:remove(entry.citizen_id)
    if entry.last_coords and entry.ped then
        last_known[entry.citizen_id] = { coords = entry.last_coords, heading = entry.last_heading }
    end
end

local function set_drive(entry, intent)
    entry.rev = (entry.rev or 0) + 1
    Spawn.set_drive(entry.ped, entry.veh, intent, entry.rev)
end

local start_internal_despawn -- declarado adiante

---Aplica um evento interno na FSM e executa os efeitos (emitir, falhar o comando ativo).
local function apply_event(entry, event, detail, extra)
    local prev = entry.state
    local r = Fsm.on_event(entry.state, event, detail, { broken = entry.broken, terminal = entry.terminal })
    entry.state = r.next
    if r.broken then entry.broken = true end
    if r.terminal then entry.terminal = true end
    if r.delete_now then entry.delete_now = true end
    if r.emit then emit_state(entry, r.emit, r.detail, extra) end
    if r.fail and entry.job then finish(entry, entry.job, 'failed', r.fail) end
    if r.stop and entry.ped then
        if entry.health then entry.health:stop_drive() end
        set_drive(entry, { op = 'stop' })
    end
    if r.internal_despawn then start_internal_despawn(entry, event) end
    -- Falha durante SPAWNING (jogador caiu, prazo...): sem entrada zumbi nem capacidade ocupada.
    -- A thread do materialize (agora stale) apaga o que tiver criado.
    if prev == Fsm.S.SPAWNING and r.next == Fsm.S.IDLE then drop_entry(entry) end
    -- Saiu de DESPAWNING sem apagar (prazo): rearma o safety TTL.
    if prev == Fsm.S.DESPAWNING and Fsm.has_entity(r.next) and r.next ~= Fsm.S.DESPAWNING and entry.health then
        entry.health:rearm_ttl(GetGameTimer())
    end
    return r
end

---Desmaterialização que não apagou (prazo / passenger_aboard): volta a STOPPED, ou FAILED se a
---entidade é terminal; rearma o safety TTL para não deixar entidade esquecida viva para sempre.
local function despawn_aborted(entry)
    entry.state = Fsm.after_despawn_abort({ broken = entry.broken, terminal = entry.terminal })
    if entry.health then entry.health:rearm_ttl(GetGameTimer()) end
end

-- deadline do comando (com a tolerância lw_deadline_grace_s do dispatcher)
local function deadline_passed(job)
    return job.cmd ~= nil and deps.dispatcher:expired(job.cmd)
end

---{ [ped do jogador] = src } de todos os jogadores.
local function player_peds()
    local out = {}
    for _, id in ipairs(GetPlayers()) do
        local src = tonumber(id)
        local ped = src and GetPlayerPed(src)
        if ped and ped ~= 0 then out[ped] = src end
    end
    return out
end

local function has_passenger(entry)
    return next(Spawn.occupants(entry.veh, player_peds())) ~= nil
end

---------------------------------------------------------------------------
-- npc.materialize
---------------------------------------------------------------------------
local function run_materialize(entry, job, p)
    local function abort(status, detail)
        if stale(job) then return end
        finish(entry, job, status, detail)
        apply_event(entry, 'spawn_failed')
        if entry.state == Fsm.S.IDLE then drop_entry(entry) end
    end
    -- Saída por job encerrado de fora (supersede / evento): se ninguém assumiu a entrada, libera.
    local function release_if_orphan()
        if entry.job == nil and entry.state == Fsm.S.SPAWNING then
            entry.state = Fsm.S.IDLE
            drop_entry(entry)
        end
    end

    local src = deps.get_source(p.relevant_citizenid)
    if not src then return abort('failed', 'player_unreachable') end
    entry.relevant_src = src

    local vehicle_type
    if p.vehicle then
        vehicle_type = Spawn.vehicle_type(p.vehicle.model)
        if not vehicle_type then return abort('rejected', 'vehicle_type_unknown') end
        local taken = Spawn.plate_taken(p.vehicle.plate)
        if stale(job) then return release_if_orphan() end
        if taken == nil then return abort('failed', 'plate_check_unavailable') end
        if taken then return abort('rejected', 'plate_conflict') end
    end

    local bucket = GetPlayerRoutingBucket(src)
    local me = player_coords(src)
    if not me then return abort('failed', 'player_unreachable') end
    if geo.dist2d(me, p.anchor) > cfg.max_spawn_m + p.max_snap_m then
        return abort('failed', 'no_hidden_spawn')
    end

    local raw = client_call('lw_bridge:physical:probe', src, cfg.probe_timeout_ms, { anchor = p.anchor, n = 30 })
    if stale(job) then return release_if_orphan() end
    if type(raw) ~= 'table' then return abort('failed', 'probe_timeout') end

    local everyone = players_in_bucket(bucket)
    me = player_coords(src) or me
    local others = {}
    for _, pl in ipairs(everyone) do
        if pl.src ~= src then others[#others + 1] = pl.coords end
    end
    local picks, rejected = SpawnPick.pick(raw, {
        player = me, anchor = p.anchor, others = others,
        min_spawn_m = cfg.min_spawn_m, max_spawn_m = cfg.max_spawn_m, max_snap_m = p.max_snap_m,
    })
    if #picks == 0 then
        local why = {}
        for k, v in pairs(rejected) do why[#why + 1] = k .. '=' .. v end
        log('debug', ('%s: sem ponto escondido (%d candidatos; %s)'):format(entry.citizen_id, #raw, table.concat(why, ' ')))
        return abort('failed', 'no_hidden_spawn')
    end

    local chosen
    local positions = {}
    for _, pl in ipairs(players_in_bucket(bucket)) do positions[#positions + 1] = pl.coords end
    for _, pick in ipairs(picks) do
        if SpawnPick.still_hidden(pick.coords, positions, cfg.min_spawn_m) then chosen = pick break end
    end
    if not chosen then return abort('failed', 'no_hidden_spawn') end
    if deadline_passed(job) then return abort('failed', 'deadline') end

    local ents, err = Spawn.create({
        citizen_id = entry.citizen_id, task_id = entry.task_id, command_id = job.cmd_id,
        ped_model = p.ped_model, vehicle = p.vehicle, vehicle_type = vehicle_type,
        coords = chosen.coords, heading = chosen.heading, bucket = bucket,
        alive = function() return not stale(job) and not deadline_passed(job) end,
    })
    if stale(job) then
        if ents then Spawn.delete(ents.ped, ents.veh) end
        return release_if_orphan()
    end
    if not ents then
        return abort('failed', (err == 'cancelled' and deadline_passed(job)) and 'deadline' or (err or 'spawn_error'))
    end

    entry.ped, entry.veh, entry.has_vehicle, entry.bucket = ents.ped, ents.veh, ents.veh ~= nil, bucket
    entry.last_coords, entry.last_heading = chosen.coords, chosen.heading
    entry.health = Health.new({ orphan_grace_ms = cfg.orphan_grace_ms, idle_ttl_ms = cfg.idle_ttl_ms }, GetGameTimer())
    local st = Style.resolve('normal')
    set_drive(entry, { op = 'hold', ability = st.ability, aggressiveness = st.aggressiveness })
    registry:put(entry.citizen_id, {
        task_id = entry.task_id, command_id = job.cmd_id,
        coords = chosen.coords, heading = chosen.heading,
    })
    apply_event(entry, 'spawned')
    finish(entry, job, 'ok', nil, {
        ped_net_id = NetworkGetNetworkIdFromEntity(ents.ped),
        vehicle_net_id = ents.veh and NetworkGetNetworkIdFromEntity(ents.veh) or nil,
        coords = { x = geo.round(chosen.coords.x), y = geo.round(chosen.coords.y), z = geo.round(chosen.coords.z) },
        heading = geo.round(chosen.heading, 1),
        snapped_m = chosen.snapped_m,
    })
    log('info', ('%s materializado a %.0fm do jogador (desvio da âncora %.0fm)')
        :format(entry.citizen_id, chosen.dist_player_m, chosen.snapped_m))
end

---------------------------------------------------------------------------
-- npc.drive_to (básico: sem estacionar nem escada de recuperação; F2-09)
---------------------------------------------------------------------------
local function run_drive(entry, job, p)
    local st = Style.resolve(p.driving_style)
    local dest = p.destination
    local function publish()
        set_drive(entry, {
            op = 'longrange', x = dest.x, y = dest.y, z = dest.z,
            speed = st.speed, flags = st.flags, stop_range = Style.stop_range(p.arrive_radius_m, st.name),
            ability = st.ability, aggressiveness = st.aggressiveness,
        })
    end
    publish()
    entry.health:start_drive(GetGameTimer(), st.stuck_window_ms)
    entry.drive_dest = dest
    entry.target_src = p.target_citizenid and deps.get_source(p.target_citizenid) or nil
    if p.target_citizenid and not entry.target_src then
        return apply_event(entry, 'player_dropped')
    end
    local timeout_at = p.timeout_s and (GetGameTimer() + p.timeout_s * 1000) or nil
    local last_emit, last_follow = -math.huge, GetGameTimer()

    while not stale(job) do
        local now = GetGameTimer()
        if deadline_passed(job) or (timeout_at and now >= timeout_at) then
            return apply_event(entry, 'deadline')
        end
        -- seguir o jogador-alvo: destino atualizado a cada 5 s se ele andou > 30 m
        if entry.target_src and now - last_follow >= 5000 then
            last_follow = now
            local c = player_coords(entry.target_src)
            if c and geo.dist(c, dest) > 30.0 then
                dest = c
                entry.drive_dest = dest
                publish()
            end
        end
        local snap = Spawn.snapshot(entry.ped, entry.veh)
        if snap then
            local remaining = geo.dist(snap.coords, dest)
            if remaining <= p.arrive_radius_m then
                if entry.health then entry.health:stop_drive() end
                set_drive(entry, { op = 'stop' })
                apply_event(entry, 'arrived', nil, { distance_remaining_m = geo.round(remaining, 1) })
                return finish(entry, job, 'ok', nil, {
                    coords = { x = geo.round(snap.coords.x), y = geo.round(snap.coords.y), z = geo.round(snap.coords.z) },
                    heading = geo.round(snap.heading, 1),
                    parked = false,
                    distance_m = geo.round(remaining, 1),
                })
            end
            if now - last_emit >= deps.position_interval_ms then
                last_emit = now
                emit_state(entry, 'en_route', nil, { distance_remaining_m = geo.round(remaining, 1) })
            end
        end
        Wait(1000)
    end
end

---------------------------------------------------------------------------
-- npc.dematerialize (when_hidden | now) e despawn interno (safety_ttl)
---------------------------------------------------------------------------
local function visible_to_someone(entry, coords)
    local bucket = entry.bucket or 0
    for _, pl in ipairs(players_in_bucket(bucket)) do
        if geo.dist(pl.coords, coords) <= SCOPE_M then
            local vis = client_call('lw_bridge:physical:visible', pl.src, 2000, { coords })
            if vis ~= false then return true end -- sem resposta = visível (conservador)
        end
    end
    return false
end

local function nobody_near(entry, coords)
    for _, pl in ipairs(players_in_bucket(entry.bucket or 0)) do
        if geo.dist(pl.coords, coords) < cfg.min_spawn_m then return false end
    end
    return true
end

local function run_dematerialize(entry, job, p)
    local t0 = GetGameTimer()
    local moved_away = false
    while not stale(job) do
        local now = GetGameTimer()
        local timed_out = now - t0 >= p.timeout_s * 1000
        if job.cmd and deadline_passed(job) then
            return apply_event(entry, 'deadline')
        end

        local snap = Spawn.snapshot(entry.ped, entry.veh)
        local delete, detail = false, p.internal_detail
        if has_passenger(entry) then
            -- jogador a bordo: nunca apagar com ele dentro (seria teleporte visível). Espera sair.
            if timed_out then
                finish(entry, job, 'failed', 'passenger_aboard')
                despawn_aborted(entry)
                return
            end
        elseif not snap or entry.delete_now or entry.broken then
            delete = true -- nada mais existe, ou carro destruído/ped morto: apaga direto
        elseif p.mode == 'now' then
            delete, detail = true, detail or 'now' -- decisão explícita do motor (pode ser visto)
        else
            local owner = NetworkGetEntityOwner(entry.veh or entry.ped)
            local far = nobody_near(entry, snap.coords)
            if owner == -1 then
                delete = true -- fora do escopo de todos: ninguém vê
            elseif far and not visible_to_someone(entry, snap.coords) then
                delete = true
            elseif timed_out and far then
                delete, detail = true, detail or 'forced'
            end
            if stale(job) then return end
        end

        if delete then
            if snap then entry.last_coords, entry.last_heading = snap.coords, snap.heading end
            entry.deleting = true
            Spawn.delete(entry.ped, entry.veh)
            apply_event(entry, 'deleted', detail)
            drop_entry(entry)
            local c = entry.last_coords or { x = 0.0, y = 0.0, z = 0.0 }
            return finish(entry, job, 'ok', detail, {
                coords = { x = geo.round(c.x), y = geo.round(c.y), z = geo.round(c.z) },
                heading = geo.round(entry.last_heading or 0.0, 1),
                hidden = detail ~= 'now' and detail ~= 'forced',
                vehicle_condition = snap and snap.vehicle_condition or nil,
            })
        end

        if not moved_away and entry.has_vehicle and not entry.broken and not has_passenger(entry) then
            moved_away = true
            local st = Style.resolve('normal')
            if p.away_hint then
                set_drive(entry, { op = 'longrange', x = p.away_hint.x, y = p.away_hint.y, z = p.away_hint.z,
                    speed = st.speed, flags = st.flags, stop_range = 10.0,
                    ability = st.ability, aggressiveness = st.aggressiveness })
            else
                set_drive(entry, { op = 'wander', speed = st.speed, flags = st.flags,
                    ability = st.ability, aggressiveness = st.aggressiveness })
            end
        end
        Wait(1000)
    end
end

start_internal_despawn = function(entry, reason)
    local job = { cmd_id = entry.last_cmd_id, internal = true, complete = function() return true end }
    entry.job = job
    CreateThread(function()
        local ok, err = pcall(run_dematerialize, entry, job, {
            mode = 'when_hidden', timeout_s = cfg.dematerialize_timeout_s, internal_detail = reason,
        })
        if not ok then log('error', 'despawn interno falhou: ' .. tostring(err)) end
    end)
end

---------------------------------------------------------------------------
-- Handlers (dispatcher assíncrono)
---------------------------------------------------------------------------
local RUNNERS = {
    ['npc.materialize'] = { validate = Payload.materialize, run = run_materialize },
    ['npc.drive_to'] = { validate = Payload.drive_to, run = run_drive },
    ['npc.dematerialize'] = { validate = Payload.dematerialize, run = run_dematerialize },
}

local function count_physical()
    local n = 0
    for _, e in pairs(entries) do
        if e.state ~= Fsm.S.IDLE then n = n + 1 end
    end
    return n
end

local function make_handler(cmd_type)
    local spec = RUNNERS[cmd_type]
    return function(cmd, complete)
        local p, err = spec.validate(cmd.payload, cfg)
        if not p then return 'rejected', err end
        local entry = entries[p.citizen_id] or { citizen_id = p.citizen_id, state = Fsm.S.IDLE }

        local d = Fsm.on_command(entry.state, cmd_type)
        if not d.accept then return 'rejected', d.detail end
        if cmd_type == 'npc.materialize' and entry.state == Fsm.S.IDLE and count_physical() >= cfg.max_physical then
            return 'rejected', 'capacity'
        end
        if cmd_type == 'npc.drive_to' and not entry.has_vehicle then
            return 'rejected', 'no_vehicle'
        end
        -- Jogador dentro do carro: nem when_hidden nem now apagam com ele a bordo.
        if cmd_type == 'npc.dematerialize' and entry.veh and has_passenger(entry) then
            return 'rejected', 'passenger_aboard'
        end

        supersede(entry)
        entry.task_id = p.task_id
        entry.last_cmd_id = cmd.id
        entry.state = d.next_state
        if d.immediate_ok then
            if entry.state == Fsm.S.IDLE then drop_entry(entry) end
            -- coords/heading só quando a ponte conhece a última posição física (senão ausentes)
            local lk = last_known[p.citizen_id]
            local data = { hidden = true }
            if lk then
                data.coords = { x = geo.round(lk.coords.x), y = geo.round(lk.coords.y), z = geo.round(lk.coords.z) }
                data.heading = geo.round(lk.heading or 0.0, 1)
            end
            return 'ok', d.immediate_ok, data
        end
        if cmd_type == 'npc.materialize' then last_known[p.citizen_id] = nil end
        entries[p.citizen_id] = entry
        if cmd_type == 'npc.materialize' then entry.anchor = p.anchor end
        if entry.ped then
            Spawn.retag(entry.ped, entry.task_id, cmd.id)
            Spawn.retag(entry.veh, entry.task_id, cmd.id)
            registry:update(entry.citizen_id, { task_id = entry.task_id, command_id = cmd.id })
        end

        local job = { cmd_id = cmd.id, cmd = cmd, complete = complete }
        entry.job = job
        CreateThread(function()
            local ok, e = pcall(spec.run, entry, job, p)
            if not ok then
                log('error', ('%s %s falhou: %s'):format(cmd_type, cmd.id, tostring(e)))
                finish(entry, job, 'failed', 'erro interno da ponte')
            end
        end)
        return nil -- resultado vem por complete()
    end
end

---------------------------------------------------------------------------
-- Monitor de saúde (1 s)
---------------------------------------------------------------------------
local function sample(entry, now)
    local ped_exists = Spawn.exists(entry.ped)
    local veh_exists = Spawn.exists(entry.veh)
    local s = {
        now_ms = now,
        ped_exists = ped_exists,
        has_vehicle = entry.has_vehicle,
        veh_exists = veh_exists,
        ped_health = ped_exists and GetEntityHealth(entry.ped) or nil,
        engine_health = veh_exists and GetVehicleEngineHealth(entry.veh) or nil,
        ped_in_driver = (ped_exists and veh_exists) and (GetPedInVehicleSeat(entry.veh, -1) == entry.ped) or nil,
        active = entry.job ~= nil and not entry.job.done and not entry.job.internal,
    }
    local main = veh_exists and entry.veh or (ped_exists and entry.ped or nil)
    if main then
        s.owner = NetworkGetEntityOwner(main)
        s.speed = GetEntitySpeed(main)
        if entry.state == Fsm.S.DRIVING and entry.drive_dest then
            local c = GetEntityCoords(main)
            s.dist_to_dest = geo.dist({ x = c.x, y = c.y, z = c.z }, entry.drive_dest)
        end
    end
    return s
end

local function citizenid_of(src)
    local ok, player = pcall(function() return exports.qbx_core:GetPlayer(src) end)
    return ok and type(player) == 'table' and player.PlayerData and player.PlayerData.citizenid or nil
end

---Jogadores que entram/saem do carro do NPC: eventos player_entered_vehicle / player_left_vehicle.
---Quando o passageiro sai, o carro é trancado (ADR 0002 §3.5); a F2-09 destranca na espera.
local function track_occupants(entry, peds)
    if not entry.veh then return end
    local now_in = Spawn.occupants(entry.veh, peds)
    local before = entry.occupants or {}
    for src, seat in pairs(now_in) do
        if before[src] == nil then
            emit_state(entry, 'player_entered_vehicle', nil, { citizenid = citizenid_of(src), seat = seat })
        end
    end
    local left = false
    for src in pairs(before) do
        if now_in[src] == nil then
            left = true
            emit_state(entry, 'player_left_vehicle', nil, { citizenid = entry.occupant_cids and entry.occupant_cids[src] })
        end
    end
    entry.occupant_cids = entry.occupant_cids or {}
    for src in pairs(now_in) do entry.occupant_cids[src] = entry.occupant_cids[src] or citizenid_of(src) end
    if left and next(now_in) == nil then Spawn.set_locked(entry.veh, true) end
    entry.occupants = now_in
end

local function monitor()
    local last_persist = 0
    while true do
        Wait(1000)
        local now = GetGameTimer()
        local persist = now - last_persist >= 15000
        if persist then last_persist = now end
        local peds = next(entries) and player_peds() or {}
        for _, entry in pairs(entries) do
            if entry.health and not entry.deleting and Fsm.has_entity(entry.state) then
                local ok, err = pcall(function()
                    for _, v in ipairs(entry.health:observe(sample(entry, now))) do
                        apply_event(entry, v.state, v.detail)
                    end
                    track_occupants(entry, peds)
                    if persist then
                        local snap = Spawn.snapshot(entry.ped, entry.veh)
                        if snap then registry:update(entry.citizen_id, { coords = snap.coords, heading = snap.heading }) end
                    end
                end)
                if not ok then log('error', 'monitor: ' .. tostring(err)) end
            end
        end
    end
end

---------------------------------------------------------------------------
-- Reinício da ponte
---------------------------------------------------------------------------
-- Só o registro do SERVIDOR (KVP) decide para quem emitir e com quais ids: state bags de entidade
-- podem ser escritos pelo cliente dono (ou por um cliente que criou a própria entidade e a marcou),
-- então servem apenas para achar o que apagar, nunca como fonte de citizen_id/task_id/coords.
local function recover_after_restart()
    local known = registry:drain()
    local deleted, unknown = 0, 0
    for cid, it in pairs(Spawn.scan_tagged()) do
        for _, e in ipairs(it.ents) do
            if DoesEntityExist(e) then DeleteEntity(e); deleted = deleted + 1 end
        end
        if not known[cid] then unknown = unknown + 1 end
    end
    if unknown > 0 then
        log('warn', ('%d marca(s) lw:citizen_id fora do registro do servidor: entidades apagadas, sem evento'):format(unknown))
    end
    local events, invalid = Registry.restart_events(known)
    for _, ev in ipairs(events) do
        emit_state({
            citizen_id = ev.citizen_id, task_id = ev.task_id, last_cmd_id = ev.command_id,
            last_coords = ev.coords, last_heading = ev.heading,
        }, 'dematerialized', 'bridge_restart')
    end
    if invalid > 0 then log('warn', ('%d registro(s) físico(s) inválido(s) no KVP ignorado(s)'):format(invalid)) end
    if #events > 0 or deleted > 0 then
        log('warn', ('reinício: %d entidade(s) apagada(s), %d bridge_restart emitido(s)'):format(deleted, #events))
    end
end

---------------------------------------------------------------------------
-- Início
---------------------------------------------------------------------------
---@param d { dispatcher: table, emit: function, log: function, store: table, get_source: fun(cid: string): integer?, position_interval_ms: integer }
function M.start(d)
    deps = d
    cfg = PhysConfig.load(GetConvar, GetConvarInt)
    registry = Registry.new({ store = d.store })
    log('info', PhysConfig.describe(cfg))

    recover_after_restart()

    -- Dedupe persistido: o journal (KVP) guarda "pendente" ao aceitar e o resultado ao terminar.
    -- Reentrega após reinício: resultado gravado vence o deadline; o que estava pendente quando a
    -- ponte caiu (as entidades já foram limpas acima) recebe failed "bridge_restart". Nunca reexecuta.
    local journal = Journal.new({ store = d.store, key = 'lw:phys_journal' })
    local hooks = {
        replay = function(cmd)
            local j = journal:get(cmd.id)
            if not j then return nil end
            if j.result then return j.result.status, j.result.detail, j.result.data end
            return 'failed', 'bridge_restart'
        end,
        on_pending = function(cmd) journal:pending(cmd.id) end,
        on_done = function(cmd, r) journal:done(cmd.id, r) end,
    }
    for cmd_type in pairs(RUNNERS) do
        d.dispatcher:register_async(cmd_type, make_handler(cmd_type), hooks)
    end

    CreateThread(monitor)

    AddEventHandler('playerDropped', function()
        local src = source
        for _, entry in pairs(entries) do
            if entry.relevant_src == src or entry.target_src == src then
                apply_event(entry, 'player_dropped')
            end
        end
    end)

    -- Ao parar o recurso: apaga o que existe; o registro persistido fica para o próximo start
    -- avisar o motor (bridge_restart).
    AddEventHandler('onResourceStop', function(res)
        if res ~= GetCurrentResourceName() then return end
        for _, entry in pairs(entries) do Spawn.delete(entry.ped, entry.veh) end
    end)
end

return M
