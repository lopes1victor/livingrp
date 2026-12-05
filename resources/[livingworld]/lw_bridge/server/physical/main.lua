-- Orquestrador físico do NPC (ADR 0002; F2-08 + F2-09). Direção, estacionar, espera e a escada
-- de stuck ficam em server/physical/drive.lua; a escolta em comboio (extensão escort) em
-- server/physical/escort.lua; a patrulha e a abordagem da polícia (extensão patrol) em server/physical/police.lua;
-- a briga no mundo (capacidade confront) em server/physical/confront.lua.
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
local RunError = require 'modules.physical.run_error'
local geo = require 'modules.physical.geo'
local Vanish = require 'modules.physical.vanish'
local Recall = require 'modules.physical.recall'
local Spawn = require 'server.physical.spawn'
local Drive = require 'server.physical.drive'
local Park = require 'modules.physical.park'
local Escort = require 'server.physical.escort'
local Police = require 'server.physical.police'
local Riders = require 'server.physical.rider'
local Guards = require 'server.physical.guards'
local PolicePayload = require 'modules.physical.police'
local Confronts = require 'server.physical.confront'
local Walk = require 'modules.physical.walk'

local M = {}

local SCOPE_M = 424.0 -- escopo padrão do OneSync

local cfg, deps, registry
local entries = {} -- citizen_id -> entry
local C -- contexto de ajudantes para drive.lua (montado depois dos ajudantes)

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
    -- entidade sumiu sem a ponte apagar: esquece o net id (pode ser reaproveitado pelo jogo)
    if detail == 'entity_lost' and (event == 'ped_dead' or event == 'vehicle_destroyed') then
        registry:clear_net(entry.citizen_id, event == 'ped_dead' and 'ped_net' or 'veh_net')
    end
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

---O ped está sentado em OUTRO veículo com jogador a bordo (o segurança no carro oficial, ao lado do
---governador): apagá-lo seria sumir à vista. Tratado como passageiro a bordo.
local function rides_with_player(entry)
    if not Spawn.exists(entry.ped) then return false end
    local v = GetVehiclePedIsIn(entry.ped, false)
    if v == 0 or v == entry.veh then return false end
    return next(Spawn.occupants(v, player_peds())) ~= nil
end

---Pontos onde o NPC pode ser visto: o carro e, se o ped não está nele, o próprio ped (modules/physical/vanish.lua).
local function watch_points(entry, snap)
    local ped_c, in_main = nil, false
    if Spawn.exists(entry.ped) then
        local c = GetEntityCoords(entry.ped)
        ped_c = { x = c.x, y = c.y, z = c.z }
        in_main = Spawn.exists(entry.veh) and GetVehiclePedIsIn(entry.ped, false) == entry.veh
    end
    local points = Vanish.points(snap and snap.coords or nil, ped_c, in_main)
    -- ocupantes fora do carro (desceram) também precisam estar fora da vista
    for _, c in ipairs(entry.crew or {}) do
        if Spawn.exists(c.ped) and GetVehiclePedIsIn(c.ped, false) ~= entry.veh then
            local cc = GetEntityCoords(c.ped)
            points[#points + 1] = { x = cc.x, y = cc.y, z = cc.z }
        end
    end
    return points
end

local function owners_of(entry)
    local out = {}
    if Spawn.exists(entry.veh) then out[#out + 1] = NetworkGetEntityOwner(entry.veh) end
    if Spawn.exists(entry.ped) then out[#out + 1] = NetworkGetEntityOwner(entry.ped) end
    return out
end

---------------------------------------------------------------------------
-- npc.materialize
---------------------------------------------------------------------------
local visible_to_someone, nobody_near -- definidos adiante (npc.dematerialize)

local function crew_nets(crew)
    if not crew or #crew == 0 then return nil end
    local out = {}
    for _, c in ipairs(crew) do
        if Spawn.exists(c.ped) then out[#out + 1] = NetworkGetNetworkIdFromEntity(c.ped) end
    end
    return out
end

local function run_materialize(entry, job, p)
    local function abort(status, detail, data)
        if stale(job) then return end
        finish(entry, job, status, detail, data)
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

    -- Segurança que nasce sentado no carro de outro NPC (board_citizen_id: o banco do passageiro do
    -- carro oficial). Sem ponto de spawn: nasce dentro do carro, só com o carro fora da vista de todos.
    if p.board_citizen_id then
        local host = entries[p.board_citizen_id]
        if not (host and host.has_vehicle and Spawn.exists(host.veh) and Fsm.has_entity(host.state)) then
            return abort('rejected', 'board_not_materialized')
        end
        local t0 = GetGameTimer()
        while true do
            if stale(job) then return release_if_orphan() end
            if not Spawn.exists(host.veh) then return abort('rejected', 'board_not_materialized') end
            if not IsVehicleSeatFree(host.veh, p.board_seat) then return abort('failed', 'board_seat_taken') end
            local hc = GetEntityCoords(host.veh)
            local at = { x = hc.x, y = hc.y, z = hc.z }
            if nobody_near({ bucket = bucket }, at) and not visible_to_someone({ bucket = bucket }, at) then break end
            if GetGameTimer() - t0 >= 15000 then return abort('failed', 'board_visible') end
            Wait(500)
        end
        local hc = GetEntityCoords(host.veh)
        local ents, err = Spawn.create({
            citizen_id = entry.citizen_id, task_id = entry.task_id, command_id = job.cmd_id,
            ped_model = p.ped_model, board = { veh = host.veh, seat = p.board_seat },
            coords = { x = hc.x, y = hc.y, z = hc.z }, heading = GetEntityHeading(host.veh), bucket = bucket,
            alive = function() return not stale(job) and not deadline_passed(job) end,
        })
        if stale(job) then
            if ents then Spawn.delete(ents.ped) end
            return release_if_orphan()
        end
        if not ents then
            return abort('failed', (err == 'cancelled' and deadline_passed(job)) and 'deadline' or (err or 'spawn_error'))
        end
        entry.ped, entry.veh, entry.has_vehicle, entry.bucket = ents.ped, nil, false, bucket
        entry.board_of = p.board_citizen_id
        entry.board_seat = p.board_seat
        set_drive(entry, { op = 'hold' }) -- perfil do NPC da ponte, sentado no carro do outro
        entry.last_coords, entry.last_heading = { x = hc.x, y = hc.y, z = hc.z }, GetEntityHeading(host.veh)
        entry.health = Health.new({ orphan_grace_ms = cfg.orphan_grace_ms, idle_ttl_ms = cfg.idle_ttl_ms }, GetGameTimer())
        registry:put(entry.citizen_id, {
            task_id = entry.task_id, command_id = job.cmd_id, coords = entry.last_coords, heading = entry.last_heading,
            ped_net = NetworkGetNetworkIdFromEntity(ents.ped),
        })
        apply_event(entry, 'spawned')
        return finish(entry, job, 'ok', nil, {
            ped_net_id = NetworkGetNetworkIdFromEntity(ents.ped),
            coords = { x = geo.round(hc.x), y = geo.round(hc.y), z = geo.round(hc.z) },
            heading = geo.round(entry.last_heading, 1), seat = p.board_seat,
        })
    end
    -- Âncora fora da faixa de spawn (bug 16): colada no jogador ou longe demais -> empurra para
    -- dentro da faixa, ao longo da reta jogador -> âncora (o motor também faz isto).
    local anchor = SpawnPick.push_anchor(p.anchor, me, cfg.min_spawn_m + 30.0, cfg.max_spawn_m - 30.0)

    -- Antes de desistir, amplia o raio máximo e o desvio da âncora (nunca o mínimo nem a invisibilidade);
    -- na última tentativa, rodovia/desnível/rota longa só pesam na nota (SpawnPick.attempts).
    -- Motivos de recusa de cada tentativa: log info e data.spawn_attempts do resultado (validação ao vivo).
    local picks, rejected, raw
    local tries = {}
    for n_try, att in ipairs(SpawnPick.attempts({ min_spawn_m = cfg.min_spawn_m, max_spawn_m = cfg.max_spawn_m, max_snap_m = p.max_snap_m })) do
        if not (att.reuse_probe and type(raw) == 'table') then
            raw = client_call('lw_bridge:physical:probe', src, cfg.probe_timeout_ms, { anchor = anchor, n = att.nodes })
            if stale(job) then return release_if_orphan() end
            if type(raw) ~= 'table' then return abort('failed', 'probe_timeout', { spawn_attempts = tries }) end
        end
        me = player_coords(src) or me
        local others = {}
        for _, pl in ipairs(players_in_bucket(bucket)) do
            if pl.src ~= src then others[#others + 1] = pl.coords end
        end
        picks, rejected = SpawnPick.pick(raw, {
            player = me, anchor = anchor, others = others, relaxed = att.relaxed,
            min_spawn_m = cfg.min_spawn_m, max_spawn_m = att.max_spawn_m, max_snap_m = att.max_snap_m,
        })
        tries[#tries + 1] = SpawnPick.attempt_summary(n_try, #raw, #picks, rejected)
        log('info', ('%s: tentativa %d de ponto escondido: %d candidatos, %d aceitos%s (%s)'):format(
            entry.citizen_id, n_try, #raw, #picks, att.relaxed and ', relaxada' or '', SpawnPick.describe(rejected)))
        if #picks > 0 then break end
    end
    if #picks == 0 then
        return abort('failed', 'no_hidden_spawn', { spawn_attempts = tries })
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
        ped_model = p.ped_model, vehicle = p.vehicle, vehicle_type = vehicle_type, crew = p.crew,
        coords = chosen.coords, heading = chosen.heading, bucket = bucket,
        alive = function() return not stale(job) and not deadline_passed(job) end,
    })
    if stale(job) then
        if ents then Spawn.delete(ents.ped, ents.veh, ents.crew) end
        return release_if_orphan()
    end
    if not ents then
        return abort('failed', (err == 'cancelled' and deadline_passed(job)) and 'deadline' or (err or 'spawn_error'))
    end

    entry.ped, entry.veh, entry.has_vehicle, entry.bucket = ents.ped, ents.veh, ents.veh ~= nil, bucket
    entry.crew = ents.crew
    entry.last_coords, entry.last_heading = chosen.coords, chosen.heading
    entry.health = Health.new({ orphan_grace_ms = cfg.orphan_grace_ms, idle_ttl_ms = cfg.idle_ttl_ms }, GetGameTimer())
    local st = Style.resolve('normal')
    set_drive(entry, { op = 'hold', ability = st.ability, aggressiveness = st.aggressiveness })
    registry:put(entry.citizen_id, {
        task_id = entry.task_id, command_id = job.cmd_id,
        coords = chosen.coords, heading = chosen.heading,
        -- net ids: no start só são apagadas entidades marcadas cujo net id esteja aqui
        ped_net = NetworkGetNetworkIdFromEntity(ents.ped),
        veh_net = ents.veh and NetworkGetNetworkIdFromEntity(ents.veh) or nil,
        crew_nets = crew_nets(ents.crew),
    })
    apply_event(entry, 'spawned')
    finish(entry, job, 'ok', nil, {
        ped_net_id = NetworkGetNetworkIdFromEntity(ents.ped),
        vehicle_net_id = ents.veh and NetworkGetNetworkIdFromEntity(ents.veh) or nil,
        coords = { x = geo.round(chosen.coords.x), y = geo.round(chosen.coords.y), z = geo.round(chosen.coords.z) },
        heading = geo.round(chosen.heading, 1),
        snapped_m = chosen.snapped_m,
        spawn_attempts = tries,
        crew = (ents.crew and #ents.crew > 0) and #ents.crew or nil,
    })
    log('info', ('%s materializado a %.0fm do jogador (desvio da âncora %.0fm)')
        :format(entry.citizen_id, chosen.dist_player_m, chosen.snapped_m))
end

---------------------------------------------------------------------------
-- npc.drive_to / npc.wait_for_player (server/physical/drive.lua)
---------------------------------------------------------------------------
local function run_drive(entry, job, p)
    -- a pé (on_foot, extensão confront): o ped sem carro anda até o ponto ou atrás do jogador
    if p.on_foot then return Drive.run_walk(C, entry, job, p) end
    return Drive.run_drive(C, entry, job, p)
end

---Banco do jogador src no carro do NPC (nil se não está nele).
local function seat_of(entry, src)
    local ped = GetPlayerPed(src)
    if not ped or ped == 0 or not Spawn.exists(entry.veh) then return nil end
    return Spawn.occupants(entry.veh, { [ped] = src })[src]
end

local function run_wait(entry, job, p) return Drive.run_wait(C, entry, job, p, seat_of) end

---------------------------------------------------------------------------
-- npc.escort_follow (extensão escort; server/physical/escort.lua)
---------------------------------------------------------------------------
-- position 'aboard' (fase C): o segurança do banco do passageiro do carro oficial (server/physical/rider.lua)
local function run_escort(entry, job, p)
    if p.position == 'aboard' then return Riders.run_aboard(C, entry, job, p) end
    return Escort.run_escort(C, entry, job, p)
end
-- npc.patrol / npc.stop_target (extensão patrol; server/physical/police.lua)
---------------------------------------------------------------------------
local function run_patrol(entry, job, p) return Police.run_patrol(C, entry, job, p) end
local function run_stop(entry, job, p) return Police.run_stop(C, entry, job, p) end
-- npc.confront (capacidade confront; server/physical/confront.lua)
local function run_confront(entry, job, p) return Confronts.run(C, entry, job, p) end

---------------------------------------------------------------------------
-- npc.dematerialize (when_hidden | now) e despawn interno (safety_ttl)
---------------------------------------------------------------------------
function visible_to_someone(entry, coords)
    local bucket = entry.bucket or 0
    for _, pl in ipairs(players_in_bucket(bucket)) do
        if geo.dist(pl.coords, coords) <= SCOPE_M then
            local vis = client_call('lw_bridge:physical:visible', pl.src, 2000, { coords })
            if vis ~= false then return true end -- sem resposta = visível (conservador)
        end
    end
    return false
end

function nobody_near(entry, coords)
    for _, pl in ipairs(players_in_bucket(entry.bucket or 0)) do
        if geo.dist(pl.coords, coords) < cfg.min_spawn_m then return false end
    end
    return true
end

---Quem está a pé (segurança da escolta ao lado do governador, policial da abordagem) volta ao
---volante antes de a saída seguir dirigindo (modules/physical/recall.lua). true = sentou; false =
---desistiu do carro e saiu andando ('wander_foot'); nil = job encerrado.
local function clear_seat(entry)
    if Spawn.exists(entry.ped) and Entity(entry.ped).state['lw:seat'] ~= nil then
        Entity(entry.ped).state:set('lw:seat', nil, true)
    end
end

local function recall_on_foot(entry, job)
    if not entry.on_foot then return true end
    local r = Recall.new(GetGameTimer())
    while not stale(job) do
        local now = GetGameTimer()
        local seated = Spawn.exists(entry.ped) and Spawn.exists(entry.veh) and GetPedInVehicleSeat(entry.veh, -1) == entry.ped
        local unseen = nil
        if not seated and Spawn.exists(entry.ped) and Spawn.exists(entry.veh) and r:wants_view(now) then
            -- o mesmo critério do apagamento: longe de jogadores E fora da vista (o cone da câmera
            -- sozinho deixaria o segurança sumir para dentro do carro a 2 m de alguém de costas)
            local points = watch_points(entry, Spawn.snapshot(entry.ped, entry.veh))
            unseen = Vanish.all_far(points, function(pt) return not nobody_near(entry, pt) end)
                and not Vanish.any_seen(points, function(pt) return visible_to_someone(entry, pt) end)
            if stale(job) then
                clear_seat(entry)
                return nil
            end
        end
        -- prazo do comando: desiste já (o laço da saída aplica o 'deadline')
        if job.cmd and deadline_passed(job) then r.t0 = now - Recall.GIVE_UP_MS end
        local actions, outcome = r:step(now, { seated = seated, unseen = unseen })
        for _, a in ipairs(actions) do
            if a == 'enter' then
                set_drive(entry, { op = 'enter' })
            elseif a == 'seat' then
                Entity(entry.ped).state:set('lw:seat', { veh = NetworkGetNetworkIdFromEntity(entry.veh), seat = -1 }, true)
            elseif a == 'wander_foot' then
                -- sem o plano B pendurado: um cliente que receber o ped depois o sentaria ao volante
                clear_seat(entry)
                set_drive(entry, { op = 'wander_foot' })
            end
        end
        if outcome == 'seated' then
            entry.on_foot = nil
            clear_seat(entry)
            return true
        elseif outcome == 'gave_up' then
            return false
        end
        Wait(500)
    end
    clear_seat(entry)
    return nil
end

---Sai dirigindo para longe (rumo ao away_hint do motor, ou a esmo).
local function drive_away(entry, p)
    -- Viatura com sirene ligada (abordagem): desliga ao sair.
    local siren = nil
    if entry.siren_on then siren, entry.siren_on = false, nil end
    local st = Style.resolve('normal')
    if p.away_hint then
        set_drive(entry, { op = 'longrange', x = p.away_hint.x, y = p.away_hint.y, z = p.away_hint.z,
            speed = st.speed, flags = st.flags, stop_range = 10.0,
            ability = st.ability, aggressiveness = st.aggressiveness, siren = siren })
    else
        set_drive(entry, { op = 'wander', speed = st.speed, flags = st.flags,
            ability = st.ability, aggressiveness = st.aggressiveness, siren = siren })
    end
end

---R4 (fase C): o segurança desistiu do carro (wander_foot) e a SUV ficou sem motorista, parada onde
---ele desceu. Na faixa, ela vai para o acostamento (o mesmo encosto de 3 m do park, à direita da
---direção dela) num salto, só com o carro e o ponto fora da vista de todos, nenhum jogador perto do
---carro (nobody_near, o critério do apagamento) e nenhum colado no ponto; até lá fica com o
---pisca-alerta (o cliente liga no wander_foot), como uma fila dupla curta. Olha a cada 3 s, até 20 vezes.
local ABANDON_RETRY_MS, ABANDON_TRIES = 3000, 20
local function curb_abandoned(entry, job)
    local a = entry.abandoned
    if not a or a.done then return end
    local now = GetGameTimer()
    if now < (a.next_at or 0) then return end
    a.next_at, a.tries = now + ABANDON_RETRY_MS, (a.tries or 0) + 1
    if a.tries > ABANDON_TRIES or not Spawn.exists(entry.veh) or GetPedInVehicleSeat(entry.veh, -1) ~= 0 then
        a.done = true -- desistiu, sumiu ou alguém pegou o volante
        return
    end
    local snap = Spawn.snapshot(nil, entry.veh)
    if not snap or snap.speed > 0.5 or visible_to_someone(entry, snap.coords) then return end
    -- alguém perto do carro, mesmo de costas, veria a SUV "andar" (revisão do #129, R3)
    if not nobody_near(entry, snap.coords) then return end
    local src = Drive.owner_src(entry)
    if not src then return end
    local node = client_call('lw_bridge:physical:park_node', src, 2000, snap.coords)
    if stale(job) or not Spawn.exists(entry.veh) then return end
    local people = {}
    for _, pl in ipairs(players_in_bucket(entry.bucket or 0)) do people[#people + 1] = pl.coords end
    local target, why = Park.abandoned_target(snap.coords, Park.curb_point(Park.aligned(node, snap.heading)), people)
    if why == 'at_curb' or why == 'off_road' then
        a.done = true
        return
    end
    if not target then return end
    -- confere de novo logo antes do salto (a sonda leva tempo): ninguém vê a saída nem a chegada
    if GetPedInVehicleSeat(entry.veh, -1) ~= 0 or visible_to_someone(entry, snap.coords)
        or visible_to_someone(entry, target) or not nobody_near(entry, snap.coords) then return end
    SetEntityCoords(entry.veh, target.x, target.y, target.z + 0.5, false, false, false, false)
    SetEntityHeading(entry.veh, target.heading or snap.heading)
    a.done = true
    log('info', ('%s: carro deixado na faixa foi para o acostamento (%.1f m)'):format(
        tostring(entry.citizen_id), geo.dist2d(snap.coords, target)))
end

local function run_dematerialize(entry, job, p)
    local t0 = GetGameTimer()
    local moved_away = false
    -- Segurança do banco do passageiro do oficial a pé (fase C): volta ao banco se o carro oficial está
    -- ali parado (some com ele, fora da vista); senão sai andando até ninguém ver.
    if entry.board_of and not entry.has_vehicle and p.mode ~= 'now' then
        if Riders.recall(C, entry, job) == nil then return end
    end
    while not stale(job) do
        local now = GetGameTimer()
        local timed_out = now - t0 >= p.timeout_s * 1000
        if job.cmd and deadline_passed(job) then
            return apply_event(entry, 'deadline')
        end

        local snap = Spawn.snapshot(entry.ped, entry.veh)
        local delete, detail = false, p.internal_detail
        if has_passenger(entry) or rides_with_player(entry) then
            -- jogador a bordo (do carro do NPC, ou o NPC no carro de um jogador): nunca apagar (seria
            -- sumir/teleportar à vista). Freia e espera sair.
            if not entry.safe_stopped and entry.ped then
                entry.safe_stopped = true
                if entry.health then entry.health:stop_drive() end
                set_drive(entry, { op = 'stop' })
            end
            if timed_out then
                finish(entry, job, 'failed', 'passenger_aboard')
                despawn_aborted(entry)
                return
            end
        elseif not snap then
            delete = true -- nada mais existe
        elseif p.mode == 'now' then
            delete, detail = true, detail or 'now' -- decisão explícita do motor (pode ser visto)
        else
            -- carro E ped (podem estar longe um do outro: o segurança a pé ou em outro carro)
            local points = watch_points(entry, snap)
            local far = Vanish.all_far(points, function(pt) return not nobody_near(entry, pt) end)
            if Vanish.unowned(owners_of(entry)) then
                delete = true -- fora do escopo de todos: ninguém vê
            elseif far and not Vanish.any_seen(points, function(pt) return visible_to_someone(entry, pt) end) then
                delete = true -- inclusive carro quebrado: espera ficar escondido (não some à vista)
            elseif timed_out and far then
                delete, detail = true, detail or 'forced'
            elseif now - t0 >= p.timeout_s * 2000 and p.mode ~= 'now' then
                -- Último recurso (bug 14): o NPC não conseguiu sair da vista (preso, jogador colado) e
                -- ficaria parado para sempre; já passou o dobro do prazo, apaga mesmo à vista.
                delete, detail = true, detail or 'forced'
            end
            if stale(job) then return end
        end

        if not delete and entry.board_of and not entry.has_vehicle and p.mode ~= 'now'
            and not has_passenger(entry) and not rides_with_player(entry) then
            -- segurança do banco do passageiro do oficial: não espera o forced sentado ao lado do
            -- governador (revisão do #129, R4)
            Riders.dissolve_tick(C, entry, now - t0)
        end

        if delete then
            if snap then entry.last_coords, entry.last_heading = snap.coords, snap.heading end
            entry.deleting = true
            Spawn.delete(entry.ped, entry.veh, entry.crew)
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
            entry.safe_stopped = nil
            -- A pé (policial da abordagem, segurança da escolta): volta ao volante antes de sair
            -- dirigindo. Sem conseguir, sai andando (wander_foot) e o carro fica estacionado; a saída
            -- segue pelo critério de distância e vista (nunca parado à vista à espera do 'forced').
            local back = recall_on_foot(entry, job)
            if back == nil or stale(job) then return end
            -- ocupantes a pé (fase C: cercavam o governador): voltam aos bancos antes de o carro sair
            if Guards.recall_crew(C, entry, job) == nil or stale(job) then return end
            if back then drive_away(entry, p) else entry.abandoned = {} end
        end
        curb_abandoned(entry, job)
        if stale(job) then return end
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
    ['npc.wait_for_player'] = { validate = Payload.wait_for_player, run = run_wait },
    ['npc.dematerialize'] = { validate = Payload.dematerialize, run = run_dematerialize },
    ['npc.escort_follow'] = { validate = Payload.escort_follow, run = run_escort },
    ['npc.patrol'] = { validate = PolicePayload.patrol_payload, run = run_patrol },
    ['npc.stop_target'] = { validate = PolicePayload.stop_payload, run = run_stop },
    -- com lw_agr_enabled desligada, o validate responde aggression_disabled e limpa lw:combat
    ['npc.confront'] = { validate = Confronts.validate, run = run_confront },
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

        local d = Fsm.on_command(entry.state, cmd_type, { passenger = p.passenger_citizenid ~= nil })
        if not d.accept then return 'rejected', d.detail end
        if cmd_type == 'npc.materialize' and entry.state == Fsm.S.IDLE and count_physical() >= cfg.max_physical then
            return 'rejected', 'capacity'
        end
        -- position 'aboard' (fase C): sem carro próprio, só quem nasceu no carro do próprio líder
        local aboard = cmd_type == 'npc.escort_follow' and p.position == 'aboard'
        if aboard and (entry.has_vehicle or entry.board_of ~= p.leader_citizen_id) then
            return 'rejected', 'invalid_state'
        end
        -- drive_to a pé (on_foot, extensão confront): só o ped sem carro (modules/physical/walk.lua)
        if cmd_type == 'npc.drive_to' and p.on_foot then
            local ok, why = Walk.accepts(entry.has_vehicle)
            if not ok then return 'rejected', why end
        elseif (cmd_type == 'npc.drive_to' or cmd_type == 'npc.wait_for_player' or (cmd_type == 'npc.escort_follow' and not aboard))
            and not entry.has_vehicle then
            return 'rejected', 'no_vehicle'
        end
        if (cmd_type == 'npc.patrol' or cmd_type == 'npc.stop_target') and not entry.has_vehicle then
            return 'rejected', 'no_vehicle'
        end
        -- Escolta: o líder precisa estar no mundo com carro (senão não há o que seguir).
        if cmd_type == 'npc.escort_follow' then
            local leader = entries[p.leader_citizen_id]
            if not leader or not Fsm.has_entity(leader.state) or not leader.has_vehicle then
                return 'rejected', 'leader_not_materialized'
            end
        end
        -- Abordagem de um cidadão: ele precisa estar no mundo (senão não há quem abordar).
        if cmd_type == 'npc.stop_target' and p.target_citizen_id then
            local t = entries[p.target_citizen_id]
            if not t or not Fsm.has_entity(t.state) or not Spawn.exists(t.ped) then
                return 'rejected', 'target_not_materialized'
            end
        end
        -- Briga (capacidade confront): NPC a pé, alvo online no mesmo bucket e a até max_distance_m.
        if cmd_type == 'npc.confront' then
            local src, why = Confronts.precheck(C, entry, p)
            if not src then return 'rejected', why end
            p.target_src = src
        end
        -- Jogador dentro do carro (bug 18: "cancela"/"para aqui" a bordo): nunca apaga com ele dentro,
        -- mas PARA o carro com segurança e espera ele sair (run_dematerialize); com o jogador ainda
        -- dentro no prazo, responde failed passenger_aboard.

        supersede(entry)
        entry.task_id = p.task_id
        entry.last_cmd_id = cmd.id
        entry.state = d.next_state
        -- sem tarefa de direção no novo estado: o detector de stuck desliga
        if entry.health and not Fsm.is_moving(d.next_state) then entry.health:stop_drive() end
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
                -- SPAWNING sem zumbi nem entidade largada; failed bridge_internal_error com data.error
                RunError.handle(entry, job, e, { delete = function(ped, veh) Spawn.delete(ped, veh, entry.crew) end, drop_entry = drop_entry, finish = finish })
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
        -- a pé na abordagem (extensão patrol) não é "saiu do carro": sem a checagem do banco do motorista
        ped_in_driver = (ped_exists and veh_exists and not entry.on_foot) and (GetPedInVehicleSeat(entry.veh, -1) == entry.ped) or nil,
        active = entry.job ~= nil and not entry.job.done and not entry.job.internal,
    }
    local main = veh_exists and entry.veh or (ped_exists and entry.ped or nil)
    if main then
        s.owner = NetworkGetEntityOwner(main)
        s.speed = GetEntitySpeed(main)
        if (entry.state == Fsm.S.DRIVING or entry.state == Fsm.S.CARRYING or entry.state == Fsm.S.PATROLLING
            or entry.state == Fsm.S.STOPPING) and entry.drive_dest then
            local c = GetEntityCoords(main)
            s.dist_to_dest = geo.dist({ x = c.x, y = c.y, z = c.z }, entry.drive_dest)
        end
    end
    if veh_exists then
        local burst = 0
        for wheel = 0, 5 do
            if IsVehicleTyreBurst(entry.veh, wheel, false) then burst = burst + 1 end
        end
        s.tyres_burst = burst
    end
    s.owner_reports_dead = entry.owner_reports_dead == true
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
                        if v.state == 'stuck' then
                            Drive.on_stuck(C, entry) -- escada: rev++, ré, salto sem testemunha, desistir
                        else
                            apply_event(entry, v.state, v.detail)
                        end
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
    -- Só apaga entidade cuja marca E net id estão no registro do servidor. Marca fora do registro
    -- (ou com net id que não bate) é ignorada: um cliente pode marcar o carro de outro jogador.
    local to_delete, ignored = Registry.cleanup_plan(Spawn.scan_tagged(), known)
    local deleted = 0
    for _, e in ipairs(to_delete) do
        if DoesEntityExist(e) then DeleteEntity(e); deleted = deleted + 1 end
    end
    if ignored > 0 then
        log('warn', ('%d entidade(s) com marca lw:citizen_id fora do registro do servidor: ignoradas (não apagadas)'):format(ignored))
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
-- Sondas do cliente dono (aceitas só se source for o dono atual da entidade)
---------------------------------------------------------------------------
local function entry_by_owned_ped(src, ped_net)
    ped_net = math.tointeger(tonumber(ped_net))
    if not ped_net then return nil end
    for _, entry in pairs(entries) do
        if Spawn.exists(entry.ped) and NetworkGetNetworkIdFromEntity(entry.ped) == ped_net then
            if NetworkGetEntityOwner(entry.ped) == src then return entry end
            return nil
        end
    end
    return nil
end

C = {
    set_drive = set_drive, apply_event = apply_event, finish = finish, stale = stale,
    emit_state = emit_state, deadline_passed = deadline_passed, player_coords = player_coords,
    client_call = client_call, nobody_near = nobody_near, visible_to_someone = visible_to_someone,
    get_source = function(cid) return deps.get_source(cid) end,
    entry_of = function(cid) return entries[cid] end,
    -- todos os NPCs da ponte (só leitura: testemunhas da briga)
    entries = function() return entries end,
    -- comboio do governador: carros de escolta em escorting presos a este líder (com carro no mundo)
    convoy_of = function(leader_cid)
        local out = {}
        for _, e in pairs(entries) do
            -- carros da formação e o segurança do banco do passageiro do oficial (position 'aboard')
            if e.convoy and e.convoy.leader == leader_cid and e.state == Fsm.S.ESCORTING
                and ((e.has_vehicle and Spawn.exists(e.veh)) or (e.convoy.position == 'aboard' and Spawn.exists(e.ped))) then
                out[#out + 1] = e
            end
        end
        return out
    end,
    -- nome do NPC no diretório (legenda do segurança, Task E); nil sem diretório
    name_of = function(cid) return deps.name_of and deps.name_of(cid) or nil end,
    log = function(level, msg) log(level, msg) end,
    players_in_bucket = function(bucket) return players_in_bucket(bucket) end,
    -- C.cfg é preenchido em M.start (config física: raios de spawn, timeout da sonda)
}

---------------------------------------------------------------------------
-- Consulta para a conversa presencial (server/talk.lua)
---------------------------------------------------------------------------
---NPCs com ped vivo: { citizen_id, coords, vehicle } (vehicle = carro em que o ped está, 0 a pé).
function M.npcs()
    local out = {}
    for cid, entry in pairs(entries) do
        local ped = entry.ped
        if ped and DoesEntityExist(ped) then
            local c = GetEntityCoords(ped)
            out[#out + 1] = { citizen_id = cid, coords = { x = c.x, y = c.y, z = c.z }, vehicle = GetVehiclePedIsIn(ped, false) or 0 }
        end
    end
    return out
end

---Net id do ped do NPC (nil se não está materializado).
---@param citizen_id string
---@return integer?
function M.ped_net_of(citizen_id)
    local entry = entries[citizen_id]
    if entry and entry.ped and DoesEntityExist(entry.ped) then return NetworkGetNetworkIdFromEntity(entry.ped) end
    return nil
end

---------------------------------------------------------------------------
-- Início
---------------------------------------------------------------------------
---@param d { dispatcher: table, emit: function, log: function, store: table, get_source: fun(cid: string): integer?, get_citizenid: fun(src: integer): string?, position_interval_ms: integer, name_of?: fun(cid: string): string? }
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

    C.position_interval_ms = d.position_interval_ms
    C.cfg = cfg
    CreateThread(monitor)
    -- briga no mundo e player.health_state (escuta do qbx_medical só por eventos e state bags)
    Confronts.start({ emit = d.emit, log = d.log, store = d.store, get_citizenid = d.get_citizenid })

    -- IsPedDeadOrDying só existe no cliente: o dono avisa; só vale vindo do dono atual do ped.
    RegisterNetEvent('lw_bridge:physical:ped_dead', function(ped_net)
        local entry = entry_by_owned_ped(source, ped_net)
        if entry then entry.owner_reports_dead = true end
    end)
    -- Rota: CalculateTravelDistanceBetweenPoints no dono (sem rota -> route_blocked após 3 seguidas).
    RegisterNetEvent('lw_bridge:physical:route', function(ped_net, ok)
        local entry = entry_by_owned_ped(source, ped_net)
        if entry then Drive.on_route_probe(C, entry, ok == true) end
    end)

    AddEventHandler('playerDropped', function()
        local src = source
        for _, entry in pairs(entries) do
            if entry.relevant_src == src or entry.target_src == src or entry.passenger_src == src
                or entry.wait_src == src then
                apply_event(entry, 'player_dropped')
            end
        end
    end)

    -- Ao parar o recurso: apaga o que existe; o registro persistido fica para o próximo start
    -- avisar o motor (bridge_restart).
    AddEventHandler('onResourceStop', function(res)
        if res ~= GetCurrentResourceName() then return end
        for _, entry in pairs(entries) do Spawn.delete(entry.ped, entry.veh, entry.crew) end
    end)
end

---B3 da revisão do #133: a ponte passou a conhecer o jogador (login ou ressincronização).
M.on_player_known = function(src) Confronts.on_player_known(src) end

return M
