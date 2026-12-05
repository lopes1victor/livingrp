-- Direção do NPC (ADR 0002 §3.3/§3.4; F2-09): npc.drive_to (com estacionar e CARRYING),
-- npc.wait_for_player e a escada de recuperação de stuck (rev++, ré, salto sem testemunha).
-- Recebe do orquestrador (server/physical/main.lua) um contexto C com os ajudantes:
--   C.set_drive, C.apply_event, C.finish, C.stale, C.emit_state, C.deadline_passed,
--   C.player_coords, C.client_call, C.nobody_near, C.visible_to_someone, C.get_source,
--   C.position_interval_ms, C.log, C.cfg, C.players_in_bucket
-- A ponte só executa e reporta; o motor decide o que fazer com cada resultado.
local Style = require 'modules.physical.style'
local Park = require 'modules.physical.park'
local Recovery = require 'modules.physical.recovery'
local Fsm = require 'modules.physical.fsm'
local geo = require 'modules.physical.geo'
local Spawn = require 'server.physical.spawn'
local Arrival = require 'modules.physical.arrival'
local Drift = require 'modules.physical.drift'
local SpawnPick = require 'modules.physical.spawnpick'
local Formation = require 'modules.physical.formation'
local Walk = require 'modules.physical.walk'

local M = {}

local OWNER_TIMEOUT_MS = 2000

local function round3(c)
    return { x = geo.round(c.x), y = geo.round(c.y), z = geo.round(c.z) }
end

---Fonte (server id) do cliente dono do veículo/ped, ou nil.
local function owner_src(entry)
    local e = entry.veh or entry.ped
    if not Spawn.exists(e) then return nil end
    local o = NetworkGetEntityOwner(e)
    if not o or o == -1 then return nil end
    return o
end

---Publica a tarefa de direção (e guarda para reaplicar na escada de stuck).
local function publish(C, entry, dest, st, arrive_radius_m, avoid_highways)
    entry.drive_intent = {
        op = 'longrange', x = dest.x, y = dest.y, z = dest.z,
        speed = st.speed, flags = avoid_highways and Style.avoid_highways(st.flags) or st.flags,
        stop_range = Style.stop_range(arrive_radius_m, st.name),
        ability = st.ability, aggressiveness = st.aggressiveness,
    }
    C.set_drive(entry, entry.drive_intent)
end

---Reaplica a última intenção de direção com rev nova (degrau 1 da escada).
local function republish(C, entry)
    if not entry.drive_intent then return end
    local copy = {}
    for k, v in pairs(entry.drive_intent) do copy[k] = v end
    C.set_drive(entry, copy)
end

---------------------------------------------------------------------------
-- Estacionar
---------------------------------------------------------------------------
---Fase de estacionar: pede ao dono o nó mais próximo do destino, encosta 3 m à direita e
---espera parar. Devolve 'parked' | 'timeout' | nil (job encerrado de fora).
local function park(C, entry, job, dest)
    local target
    local src = owner_src(entry)
    if src then
        local node = C.client_call('lw_bridge:physical:park_node', src, OWNER_TIMEOUT_MS, dest)
        -- à direita da direção do próprio carro (o nó pode ser o da mão contrária; revisão do #129, B1)
        local me = Spawn.snapshot(entry.ped, entry.veh)
        target = Park.curb_point(Park.aligned(node, me and me.heading or nil))
        if target and geo.dist2d(target, dest) > 60.0 then target = nil end -- nó longe demais
    end
    if C.stale(job) then return nil end
    if not target then return 'timeout' end -- sem nó: para onde está (double_parked)
    C.set_drive(entry, { op = 'park', x = target.x, y = target.y, z = target.z, heading = target.heading,
        speed = 5.0, stop_range = 3.0 })
    local tracker = Park.new(GetGameTimer())
    while not C.stale(job) do
        if C.deadline_passed(job) then
            C.apply_event(entry, 'deadline')
            return nil
        end
        local snap = Spawn.snapshot(entry.ped, entry.veh)
        if snap then
            local r = tracker:observe(GetGameTimer(), snap.speed, geo.dist2d(snap.coords, target))
            if r then return r end
        end
        Wait(500)
    end
    return nil
end

---Ponto de via mais próximo do destino (bug 17: o destino pode ser a porta de um prédio, fora da
---via; o NPC rodaria em círculo). Devolve o nó se houver dono e ele estiver a <= 80 m; senão o destino.
local function snap_to_road(C, entry, dest)
    local src = owner_src(entry)
    if not src then return dest end
    local node = C.client_call('lw_bridge:physical:park_node', src, OWNER_TIMEOUT_MS, dest)
    local c = type(node) == 'table' and geo.coords(node) or nil
    if c and geo.dist2d(c, dest) <= 80.0 then return { x = c.x, y = c.y, z = c.z } end
    return dest
end

---Move carro (ou ped) para `to` e confirma em 2 s (SetEntityCoords é context RPC: só roda com dono).
local function teleport(entry, to, heading)
    local main = entry.veh or entry.ped
    if not Spawn.exists(main) then return false end
    SetEntityCoords(main, to.x, to.y, to.z + 0.5, false, false, false, false)
    SetEntityHeading(main, heading or 0.0)
    local t0 = GetGameTimer()
    while GetGameTimer() - t0 < 2000 do
        Wait(200)
        if not Spawn.exists(main) then return false end
        local c = GetEntityCoords(main)
        if geo.dist2d({ x = c.x, y = c.y }, to) < 5.0 then return true end
    end
    return false
end

---Busca do jogador que se afasta dele (bug do Carlos, 04/12): sem ninguém vendo o carro, sonda nós
---escondidos entre o carro e o jogador (mesmas regras do npc.materialize: fora da visão, sem rodovia,
---sem rota longa) e põe o carro no melhor, mais perto do jogador. Devolve { from, to, distance_m } ou nil.
---O carro fica FREADO durante a sonda (op 'stop'; quem chama republica a direção, com ou sem
---reposicionamento) e a posição de onde ele sai é conferida de novo logo antes do teleporte: a sonda e
---as checagens de visão levam segundos, e um carro andando podia entrar na vista de alguém nesse meio.
local function reposition_locked(C, entry, job, src)
    local cfg = C.cfg
    local snap = Spawn.snapshot(entry.ped, entry.veh)
    local me = C.player_coords(src)
    if not cfg or not snap or not me then return nil end
    -- ninguém perto nem vendo o carro onde ele está (nunca some à vista)
    if not C.nobody_near(entry, snap.coords) or C.visible_to_someone(entry, snap.coords) then return nil end
    if C.stale(job) then return nil end
    if entry.health then entry.health:stop_drive() end
    C.set_drive(entry, { op = 'stop' })
    local anchor = SpawnPick.push_anchor(snap.coords, me, cfg.min_spawn_m + 10.0, cfg.min_spawn_m + 80.0)
    local raw = C.client_call('lw_bridge:physical:probe', src, cfg.probe_timeout_ms, { anchor = anchor, n = 30 })
    if C.stale(job) or type(raw) ~= 'table' then return nil end
    me = C.player_coords(src) or me
    local others, positions = {}, {}
    for _, pl in ipairs(C.players_in_bucket(entry.bucket or 0)) do
        positions[#positions + 1] = pl.coords
        if pl.src ~= src then others[#others + 1] = pl.coords end
    end
    local picks = SpawnPick.pick(raw, {
        player = me, anchor = anchor, others = others,
        min_spawn_m = cfg.min_spawn_m, max_spawn_m = cfg.max_spawn_m, max_snap_m = cfg.max_snap_m,
    })
    local cur = geo.dist(snap.coords, me)
    local checked = 0
    for _, pick in ipairs(picks) do
        if pick.dist_player_m < cur - 50.0 and SpawnPick.still_hidden(pick.coords, positions, cfg.min_spawn_m) then
            checked = checked + 1
            if checked > 3 then break end
            if not C.visible_to_someone(entry, pick.coords) then
                if C.stale(job) then return nil end
                -- origem conferida de novo, com a posição de agora (o carro pode ter andado até frear)
                local now_snap = Spawn.snapshot(entry.ped, entry.veh)
                if not now_snap or not C.nobody_near(entry, now_snap.coords)
                    or C.visible_to_someone(entry, now_snap.coords) then
                    return nil
                end
                if C.stale(job) then return nil end
                if not teleport(entry, pick.coords, pick.heading) then return nil end
                return { from = round3(now_snap.coords), to = round3(pick.coords),
                    distance_m = geo.round(geo.dist(now_snap.coords, pick.coords), 1) }
            end
        end
    end
    return nil
end

---Reposicionamento com exclusão mútua com a escada de stuck (entry.recovering): os dois teleportam.
function M.reposition(C, entry, job, src)
    if entry.recovering then return nil end
    entry.recovering = true
    local ok, r = pcall(reposition_locked, C, entry, job, src)
    entry.recovering = false
    if not ok then error(r, 0) end
    return r
end

---------------------------------------------------------------------------
-- npc.drive_to
---------------------------------------------------------------------------
---Busca do jogador: vai até ele na rua (target_citizenid) SEM ninguém a bordo. Corrida com passageiro
---(e o rush dela) mantém a rota de sempre, inclusive pela via expressa.
---@param p table payload normalizado do npc.drive_to
---@return boolean
function M.is_pickup(p)
    return p.target_citizenid ~= nil and p.passenger_citizenid == nil
end

---Flags da tarefa longrange do drive_to (busca: evita rodovias).
---@param p table
---@return integer
function M.drive_flags(p)
    local st = Style.resolve(p.driving_style)
    return M.is_pickup(p) and Style.avoid_highways(st.flags) or st.flags
end

---Leitura da formação do comboio deste líder (C.convoy_of): um item por carro de escolta no mundo.
local function formation_view(C, entry, snap)
    local list = {}
    if not C.convoy_of or not snap then return list end
    for _, e in ipairs(C.convoy_of(entry.citizen_id)) do
        if e.convoy.position == 'aboard' then
            -- segurança do banco do passageiro deste carro (fase C): no lugar = sentado nele
            list[#list + 1] = { position = 'aboard', gap = 0, along = 0, dist = 0,
                seated = Spawn.exists(e.ped) and GetVehiclePedIsIn(e.ped, false) == entry.veh }
        else
            local s = Spawn.snapshot(e.ped, e.veh)
            if s then
                list[#list + 1] = {
                    position = e.convoy.position, gap = e.convoy.gap,
                    along = Formation.along(snap.coords, snap.heading, s.coords),
                    dist = geo.dist(snap.coords, s.coords),
                    -- motorista e ocupantes vivos sentados (fase C: voltam do cerco ao governador)
                    seated = Spawn.exists(e.veh) and GetPedInVehicleSeat(e.veh, -1) == e.ped and M.crew_seated(e),
                }
            end
        end
    end
    return list
end

---Ocupantes vivos do carro de escolta sentados nele (sem ocupantes: true). Quem ficou para trás
---(c.left, server/physical/guards.lua) não segura a partida.
function M.crew_seated(e)
    for _, c in ipairs(e.crew or {}) do
        if not c.left and Spawn.exists(c.ped) and GetEntityHealth(c.ped) > 0 and GetVehiclePedIsIn(c.ped, false) ~= e.veh then return false end
    end
    return true
end

-- Chegada (fase C): o carro oficial parou no destino. Os carros da formação param em fila no meio-fio
-- (escort.lua) e, com o governador a bordo, o segurança do banco do passageiro abre a porta para ele
-- descer (rider.lua). Cada chegada tem id próprio (o ritual acontece uma vez por chegada).
local curb_seq = 0
local function mark_curb(entry, parked, passenger)
    curb_seq = curb_seq + 1
    entry.curb = { id = curb_seq, parked = parked == true, passenger = passenger }
end

---O carro oficial só parte com a formação montada (Formation.depart): parado no lugar, sem
---pisca-alerta, até todos estarem no lugar ou o teto da espera vencer. false = job encerrado.
local function wait_formation(C, entry, job)
    local t0 = GetGameTimer()
    local held = false
    while not C.stale(job) do
        local snap = Spawn.snapshot(entry.ped, entry.veh)
        local view = formation_view(C, entry, snap)
        if #view == 0 or Formation.depart(view, GetGameTimer() - t0) == 'go' then
            if held then C.log('info', ('%s: comboio montado; partindo (%.0f s)'):format(entry.citizen_id, (GetGameTimer() - t0) / 1000)) end
            return true
        end
        if not held then
            held = true
            C.set_drive(entry, { op = 'stop', hazard = false })
        end
        Wait(500)
    end
    return false
end

function M.run_drive(C, entry, job, p)
    local st = Style.resolve(p.driving_style)
    local dest = p.destination
    local do_park = p.park
    if do_park == nil then do_park = p.target_citizenid ~= nil end

    -- carro destrancado para o passageiro durante a corrida (volta a trancar ao ele sair)
    if p.target_citizenid or p.passenger_citizenid then Spawn.set_locked(entry.veh, false) end
    local requested_dest = dest
    dest = snap_to_road(C, entry, dest)
    -- O snap faz ida e volta ao cliente (até 2 s): se o comando foi superado nesse meio tempo (ex.: "para
    -- aqui" com o dematerialize freando), não publica o destino velho por cima da parada.
    if C.stale(job) then return end
    local arrival = Arrival.new()
    entry.curb = nil -- partindo: a fila parada se desfaz e a formação monta de novo
    -- comboio do governador: espera a formação montar antes de sair (teto curto)
    if not wait_formation(C, entry, job) then return end

    entry.recovery = entry.recovery or Recovery.new()
    entry.recovery:reset_drive() -- novo comando: escada, sondas e saltos do zero
    -- busca do jogador (alvo na rua, sem passageiro): a rota evita a via expressa e o carro que se
    -- afasta do jogador é reposicionado sem testemunha antes de sair do escopo (bug do Carlos, 04/12)
    local pickup = M.is_pickup(p)
    local drift = pickup and Drift.new() or nil
    publish(C, entry, dest, st, p.arrive_radius_m, pickup)
    entry.health:start_drive(GetGameTimer(), st.stuck_window_ms)
    entry.stuck_window_ms = st.stuck_window_ms
    entry.drive_dest = dest
    entry.target_src = p.target_citizenid and C.get_source(p.target_citizenid) or nil
    entry.passenger_src = p.passenger_citizenid and C.get_source(p.passenger_citizenid) or nil
    if (p.target_citizenid and not entry.target_src) or (p.passenger_citizenid and not entry.passenger_src) then
        return C.apply_event(entry, 'player_dropped')
    end
    local timeout_at = p.timeout_s and (GetGameTimer() + p.timeout_s * 1000) or nil
    local last_emit, last_follow = -math.huge, GetGameTimer()
    local last_pace = GetGameTimer()

    while not C.stale(job) do
        local now = GetGameTimer()
        if C.deadline_passed(job) or (timeout_at and now >= timeout_at) then
            return C.apply_event(entry, 'deadline')
        end
        -- seguir o jogador-alvo: destino atualizado a cada 5 s se ele andou > 30 m
        if entry.target_src and now - last_follow >= 5000 then
            last_follow = now
            local c = C.player_coords(entry.target_src)
            if c and geo.dist(c, requested_dest) > 30.0 then
                requested_dest = c
                dest = snap_to_road(C, entry, c)
                if C.stale(job) then return end
                entry.drive_dest = dest
                publish(C, entry, dest, st, p.arrive_radius_m, pickup)
            end
        end
        local snap = Spawn.snapshot(entry.ped, entry.veh)
        if drift and snap and not entry.recovering and entry.target_src then
            local pc = C.player_coords(entry.target_src)
            if pc and drift:observe(now, geo.dist2d(snap.coords, pc)) == 'drifting' then
                local moved = M.reposition(C, entry, job, entry.target_src)
                if C.stale(job) then return end
                snap = Spawn.snapshot(entry.ped, entry.veh) or snap
                drift:repositioned(geo.dist2d(snap.coords, C.player_coords(entry.target_src) or pc))
                if moved then
                    C.log('info', ('%s: afastava-se do jogador; reposicionado sem testemunha (%.0f m)')
                        :format(entry.citizen_id, moved.distance_m))
                    entry.recovery:reset_ladder()
                else
                    C.log('info', ('%s: afastava-se do jogador; sem ponto escondido para reposicionar'):format(entry.citizen_id))
                end
                -- o reposicionamento freia o carro durante a sonda: volta a dirigir nos dois casos
                if Fsm.is_moving(entry.state) then
                    publish(C, entry, dest, st, p.arrive_radius_m, pickup)
                    if entry.health then entry.health:start_drive(GetGameTimer(), st.stuck_window_ms) end
                end
            end
        end
        if snap and not entry.recovering then
            local remaining = geo.dist(snap.coords, dest)
            if remaining <= p.arrive_radius_m then
                entry.health:stop_drive()
                local parked, detail = false, nil
                if do_park then
                    C.apply_event(entry, 'near_destination')
                    local r = park(C, entry, job, dest)
                    if r == nil then return end -- encerrado de fora (supersede/falha/prazo)
                    parked = r == 'parked'
                    detail = parked and nil or 'double_parked'
                    snap = Spawn.snapshot(entry.ped, entry.veh) or snap
                    remaining = geo.dist(snap.coords, dest)
                end
                C.set_drive(entry, { op = 'stop' }) -- para e liga o pisca-alerta
                mark_curb(entry, parked, p.passenger_citizenid)
                C.apply_event(entry, 'arrived', detail, { distance_remaining_m = geo.round(remaining, 1) })
                entry.recovery:reset_ladder()
                return C.finish(entry, job, 'ok', detail, {
                    coords = round3(snap.coords),
                    heading = geo.round(snap.heading, 1),
                    parked = parked,
                    distance_m = geo.round(remaining, 1),
                })
            end
            -- Não chega nunca (bug 17): voltas, tempo demais perto ou batidas -> para onde está.
            local why = arrival:observe(now, remaining, snap.vehicle_condition and snap.vehicle_condition.body_health)
            if why then
                entry.health:stop_drive()
                C.set_drive(entry, { op = 'stop' })
                mark_curb(entry, false, p.passenger_citizenid)
                C.apply_event(entry, 'arrived', 'double_parked', { distance_remaining_m = geo.round(remaining, 1) })
                entry.recovery:reset_ladder()
                C.log('info', ('%s: chegada forçada perto do destino (%s, %.0f m)'):format(entry.citizen_id, why, remaining))
                return C.finish(entry, job, 'ok', 'double_parked', {
                    coords = round3(snap.coords),
                    heading = geo.round(snap.heading, 1),
                    parked = false,
                    distance_m = geo.round(remaining, 1),
                })
            end
            if now - last_emit >= C.position_interval_ms then
                last_emit = now
                C.emit_state(entry, 'en_route', nil, { distance_remaining_m = geo.round(remaining, 1) })
            end
            -- comboio: o líder alivia quando um carro sai do lugar (o servidor dita o vão de cada um)
            if now - last_pace >= 2000 and entry.drive_intent then
                last_pace = now
                local view = formation_view(C, entry, snap)
                local want = #view > 0 and Formation.leader_speed(st.speed, view) or st.speed
                if want ~= entry.drive_intent.speed then
                    entry.drive_intent.speed = want
                    republish(C, entry)
                end
            end
        end
        Wait(1000)
    end
end

---------------------------------------------------------------------------
-- npc.drive_to a pé (on_foot, extensão confront; ADR 0015 §6.3, DIR-05)
---------------------------------------------------------------------------
---O ped sem carro anda até o destino ou, com target_citizenid, atrás do jogador: o cliente dono segue a
---entidade dele (op 'walk') e o servidor renova o destino a cada 5 s se ele andou. Chega a
---arrive_radius_m (do jogador vivo, ou do ponto), para encarando e responde ok como o drive_to sem
---estacionar. O jogador seguido saindo do servidor falha com player_dropped; o prazo, com deadline.
function M.run_walk(C, entry, job, p)
    local src = p.target_citizenid and C.get_source(p.target_citizenid) or nil
    if p.target_citizenid and not src then return C.apply_event(entry, 'player_dropped') end
    entry.target_src = src
    local function target_net()
        if not src then return nil end
        local tped = GetPlayerPed(src)
        if not tped or tped == 0 or not DoesEntityExist(tped) then return nil end
        return NetworkGetNetworkIdFromEntity(tped)
    end
    local dest = p.destination
    C.set_drive(entry, Walk.intent(dest, target_net(), p.arrive_radius_m))
    local timeout_at = p.timeout_s and (GetGameTimer() + p.timeout_s * 1000) or nil
    local last_emit, last_follow = -math.huge, GetGameTimer()
    while not C.stale(job) do
        local now = GetGameTimer()
        if C.deadline_passed(job) or (timeout_at and now >= timeout_at) then
            return C.apply_event(entry, 'deadline')
        end
        local goal = dest
        if src then
            if C.get_source(p.target_citizenid) ~= src then return C.apply_event(entry, 'player_dropped') end
            local c = C.player_coords(src)
            if c then
                goal = c
                if now - last_follow >= Walk.FOLLOW_EVERY_MS and Walk.moved(dest, c) then
                    last_follow = now
                    dest = c
                    C.set_drive(entry, Walk.intent(dest, target_net(), p.arrive_radius_m))
                end
            end
        end
        local snap = Spawn.snapshot(entry.ped, nil)
        if snap then
            local remaining = geo.dist(snap.coords, goal)
            if Walk.arrived(remaining, p.arrive_radius_m) then
                C.apply_event(entry, 'arrived', nil, { distance_remaining_m = geo.round(remaining, 1) })
                C.set_drive(entry, Walk.halt(target_net(), snap.coords))
                return C.finish(entry, job, 'ok', nil, {
                    coords = round3(snap.coords),
                    heading = geo.round(snap.heading, 1),
                    parked = false,
                    distance_m = geo.round(remaining, 1),
                })
            end
            if now - last_emit >= C.position_interval_ms then
                last_emit = now
                C.emit_state(entry, 'en_route', nil, { distance_remaining_m = geo.round(remaining, 1) })
            end
        end
        Wait(1000)
    end
end

---------------------------------------------------------------------------
-- npc.wait_for_player
---------------------------------------------------------------------------
---Destranca, marca o carro para a opção do ox_target e espera o jogador sentar num banco
---de passageiro. Timeout -> ok {entered:false} (não é falha física; o motor decide).
function M.run_wait(C, entry, job, p, has_seat)
    local src = C.get_source(p.citizenid)
    if not src then return C.apply_event(entry, 'player_dropped') end
    entry.wait_src = src
    C.set_drive(entry, { op = 'stop' })
    Spawn.set_locked(entry.veh, false)
    if Spawn.exists(entry.veh) then
        Entity(entry.veh).state:set('lw:waiting', { citizenid = p.citizenid, seats = p.seats }, true)
    end
    local function done_waiting(relock)
        if Spawn.exists(entry.veh) then Entity(entry.veh).state:set('lw:waiting', nil, true) end
        if relock then Spawn.set_locked(entry.veh, true) end
        entry.wait_src = nil
    end
    local deadline_at = GetGameTimer() + p.timeout_s * 1000
    while not C.stale(job) do
        if C.deadline_passed(job) then
            done_waiting(true)
            return C.apply_event(entry, 'deadline')
        end
        local seat = has_seat(entry, src)
        if seat and seat ~= -1 then
            done_waiting(false) -- fica destrancado durante a viagem
            C.apply_event(entry, 'player_entered')
            return C.finish(entry, job, 'ok', nil, { entered = true, seat = seat })
        end
        if GetGameTimer() >= deadline_at then
            done_waiting(true)
            C.apply_event(entry, 'wait_timeout')
            return C.finish(entry, job, 'ok', nil, { entered = false })
        end
        Wait(500)
    end
    -- encerrado de fora: se não for seguir viagem (ped morto, jogador caiu...), tranca de novo
    done_waiting(entry.state ~= Fsm.S.CARRYING and entry.state ~= Fsm.S.DRIVING and entry.state ~= Fsm.S.WAITING)
end

---------------------------------------------------------------------------
-- Escada de recuperação de stuck (chamada pelo monitor numa thread própria)
---------------------------------------------------------------------------
---Tenta o salto sem testemunha. Devolve { from, to, distance_m } ou nil.
local function try_jump(C, entry)
    local snap = Spawn.snapshot(entry.ped, entry.veh)
    if not snap or not entry.drive_dest then return nil end
    -- ninguém perto nem vendo a posição atual
    if not C.nobody_near(entry, snap.coords) or C.visible_to_someone(entry, snap.coords) then return nil end
    local src = owner_src(entry)
    if not src then return nil end
    local proposal = C.client_call('lw_bridge:physical:jump_node', src, OWNER_TIMEOUT_MS,
        { from = snap.coords, dest = entry.drive_dest, min_m = 40.0, max_m = 80.0 })
    local to = entry.recovery:validate_jump(snap.coords, proposal, entry.drive_dest)
    if not to then return nil end
    -- ninguém perto nem vendo o ponto de chegada
    if not C.nobody_near(entry, to) or C.visible_to_someone(entry, to) then return nil end
    if not teleport(entry, to, to.heading) then return nil end
    return { from = round3(snap.coords), to = round3(to), distance_m = geo.round(geo.dist(snap.coords, to), 1) }
end

---Veredito `stuck` do monitor: sobe um degrau da escada.
function M.on_stuck(C, entry)
    if entry.recovering or not Fsm.is_moving(entry.state) or entry.state == Fsm.S.PARKING then return end
    local snap = Spawn.snapshot(entry.ped, entry.veh)
    if not snap then return end
    entry.recovery = entry.recovery or Recovery.new()
    local action, step = entry.recovery:on_stuck(GetGameTimer(), snap.coords)
    if action == 'route_blocked' then return C.apply_event(entry, 'route_blocked') end
    if action == 'give_up' then return C.apply_event(entry, 'stuck') end
    entry.recovering = true
    CreateThread(function()
        local ok, err = pcall(function()
            local detail = 'recover:' .. step
            if action == 'reapply' then
                C.emit_state(entry, 'stuck', detail)
                republish(C, entry)
            elseif action == 'reverse' then
                C.emit_state(entry, 'stuck', detail)
                C.set_drive(entry, { op = 'reverse', ms = 2000 })
                Wait(2500)
                if Fsm.is_moving(entry.state) then republish(C, entry) end
            elseif action == 'jump' then
                local jump = try_jump(C, entry)
                if jump then
                    C.emit_state(entry, 'stuck', detail, { jump = jump })
                    entry.recovery:jumped()
                    entry.recovery:reset_ladder() -- outra posição: próxima parada é escada nova
                else
                    -- com testemunha (ou salto não confirmado): o degrau falhou; o próximo é desistir
                    C.emit_state(entry, 'stuck', detail .. ':skipped')
                end
                if Fsm.is_moving(entry.state) then republish(C, entry) end
            end
            if Fsm.is_moving(entry.state) and entry.health then
                entry.health:start_drive(GetGameTimer(), entry.stuck_window_ms) -- rearma o detector
            end
        end)
        entry.recovering = false
        if not ok then C.log('error', 'recuperação de stuck falhou: ' .. tostring(err)) end
    end)
end

---Sonda de rota do dono (CalculateTravelDistanceBetweenPoints); já validada (source = dono).
function M.on_route_probe(C, entry, ok)
    if not Fsm.is_moving(entry.state) then return end
    entry.recovery = entry.recovery or Recovery.new()
    -- 100000 em viagem longa = desconhecido: a recovery só conta perto do destino ou em escada
    local snap = entry.drive_dest and Spawn.snapshot(entry.ped, entry.veh)
    local dist = snap and geo.dist(snap.coords, entry.drive_dest) or math.huge
    if entry.recovery:on_route_probe(ok, GetGameTimer(), dist) == 'route_blocked' then
        C.apply_event(entry, 'route_blocked')
    end
end

M.owner_src = owner_src

return M
