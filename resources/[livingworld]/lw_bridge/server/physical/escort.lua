-- Escolta em comboio (F5-18 etapa 2; CONTRACT.md, extensão escort): npc.escort_follow.
-- O carro de escolta segue o carro logo à frente (follow_citizen_id: o líder ou a escolta anterior)
-- com TaskVehicleEscort no cliente dono, a distance_m. Se o carro da frente sumir ou sair do
-- comboio, segue o líder. Se ficar para trás, a tarefa é republicada com velocidade de alcance
-- (modules/physical/convoy.lua). Fim:
--   * líder sumiu (desmaterializado, apagado)        -> ok   leader_gone (para onde está)
--   * longe do carro da frente por tempo demais      -> failed escort_lost
--   * timeout_s / deadline                           -> failed deadline
--   * morte/destruição, jogador caiu, supersede      -> como nos outros comandos físicos
-- Desfazer a comitiva fora de vista é o npc.dematerialize de sempre (when_hidden), mandado pelo motor.
-- Capacidade guards (Task E): com protect_citizenid, o segurança desce quando o governador anda a pé
-- perto do carro, segue ao lado dele e volta ao volante quando ele embarca (server/physical/guards.lua).
-- Fora do carro, o comboio não é observado (nem escort_lost).
-- Formação (fase B): com position = 'ahead' o carro vai NA FRENTE do líder (viatura da PM e SUV da
-- frente): vai para o destino do líder com a velocidade que mantém distance_m à frente dele e para
-- quando ele para (modules/physical/formation.lua). lights = giroflex ligado com a sirene muda.
-- Recebe do orquestrador o contexto C (ver drive.lua) mais C.entry_of(citizen_id).
local Convoy = require 'modules.physical.convoy'
local Style = require 'modules.physical.style'
local Fsm = require 'modules.physical.fsm'
local geo = require 'modules.physical.geo'
local Spawn = require 'server.physical.spawn'
local Guard = require 'modules.physical.guard'
local Guards = require 'server.physical.guards'
local Formation = require 'modules.physical.formation'
local Park = require 'modules.physical.park'
local Drive = require 'server.physical.drive'

local M = {}

local function round3(c)
    return { x = geo.round(c.x), y = geo.round(c.y), z = geo.round(c.z) }
end

---Entrada com carro vivo no mundo?
local function has_car(e)
    return e ~= nil and Fsm.has_entity(e.state) and e.has_vehicle == true and Spawn.exists(e.veh)
end

---Carro a seguir: o da frente enquanto ele estiver em comboio; senão o líder. nil = líder sumiu.
---@return table? target, table? leader
function M.target_of(C, entry, p)
    local leader = C.entry_of(p.leader_citizen_id)
    if not has_car(leader) then return nil, nil end
    if p.follow_citizen_id ~= p.leader_citizen_id then
        local front = C.entry_of(p.follow_citizen_id)
        if front ~= entry and has_car(front) and front.state == Fsm.S.ESCORTING then return front, leader end
    end
    return leader, leader
end

local function publish(C, entry, target, p, speed)
    local st = Style.resolve('normal')
    C.set_drive(entry, {
        op = 'escort', target = NetworkGetNetworkIdFromEntity(target.veh), mode = -1, -- -1 = atrás
        distance = p.distance_m, speed = speed, flags = st.flags,
        ability = st.ability, aggressiveness = 0.5, lights = p.lights or nil,
    })
end

---Carro à frente do líder: intenção de Formation.ahead em op do lw:drive.
local function publish_ahead(C, entry, p, plan)
    local st = Style.resolve('normal')
    local intent
    if plan.op == 'hold' then
        intent = { op = 'stop', hazard = false }
    elseif plan.op == 'creep' then
        intent = { op = 'park', x = plan.x, y = plan.y, z = plan.z, speed = plan.speed, stop_range = 4.0 }
    else
        intent = { op = 'longrange', x = plan.x, y = plan.y, z = plan.z, speed = plan.speed, flags = st.flags,
            stop_range = 8.0, ability = st.ability, aggressiveness = 0.5 }
    end
    intent.lights = p.lights or nil
    C.set_drive(entry, intent)
end

---Plano de quem vai à frente (nil = sem leitura do líder ou do próprio carro neste segundo).
local function ahead_plan(entry, leader, p)
    local me = Spawn.snapshot(entry.ped, entry.veh)
    local them = Spawn.snapshot(leader.ped, leader.veh)
    if not me or not them then return nil, nil end
    return Formation.ahead({ leader = them, dest = leader.drive_dest, me = me, gap_m = p.distance_m }),
        geo.dist(me.coords, them.coords)
end

M.CURB_FAR_M = 30.0      -- mais longe que isto do lugar na fila: vai mais depressa até ele
M.CURB_FAR_SPEED = 12.0

---Intenção da parada em fila (fase C): o lugar do carro na fila do líder parado, encostado no nó de
---acostamento mais perto (Formation.curb_plan); sem nó ou com o líder em fila dupla, para onde está
---com o pisca-alerta. A 2ª SUV da fila antiga (segue a 1ª) fica duas distâncias atrás.
function M.curb_intent(C, entry, leader, p)
    local L = Spawn.snapshot(leader.ped, leader.veh)
    if not L then return nil end
    local gap = p.distance_m
    if p.position ~= 'ahead' and p.follow_citizen_id ~= p.leader_citizen_id then gap = gap * 2 end
    local me = Spawn.snapshot(entry.ped, entry.veh)
    -- o lugar nunca fica atrás do carro (B2 da revisão do #129: ninguém dá meia-volta)
    local slot = Formation.curb_slot(p.position, L.coords, L.heading, gap, me and me.coords or nil)
    local curb = nil
    local src = Drive.owner_src(entry)
    local parked = leader.curb and leader.curb.parked
    if parked then
        local node = src and C.client_call('lw_bridge:physical:park_node', src, 2000, slot) or nil
        -- a fila inteira encosta à direita da direção do oficial (B1)
        curb = Park.curb_point(Park.aligned(node, L.heading))
    end
    local intent = Formation.curb_plan({ parked = parked, slot = slot, curb = curb, leader = L.coords, heading = L.heading })
    if intent.op == 'stop' and p.position == 'ahead' and me and src then
        -- fila dupla: quem vai à frente não para no cruzamento; avança até um trecho reto (R6)
        local clear = C.client_call('lw_bridge:physical:clear_node', src, 2000, {
            x = me.coords.x, y = me.coords.y, z = me.coords.z, heading = L.heading, steps = Formation.CLEAR_STEPS_M })
        intent = Formation.double_park_plan(clear, L.heading)
    end
    if intent.op == 'park' then
        local me = Spawn.snapshot(entry.ped, entry.veh)
        if me and geo.dist2d(me.coords, intent) > M.CURB_FAR_M then intent.speed = M.CURB_FAR_SPEED end
    end
    intent.lights = p.lights or nil
    return intent
end

local function result_data(entry, dist)
    local snap = Spawn.snapshot(entry.ped, entry.veh)
    local c = (snap and snap.coords) or entry.last_coords or { x = 0.0, y = 0.0, z = 0.0 }
    local data = {
        coords = round3(c),
        heading = geo.round((snap and snap.heading) or entry.last_heading or 0.0, 1),
    }
    if dist then data.distance_m = geo.round(dist, 1) end
    return data
end

function M.run_escort(C, entry, job, p)
    -- sem detector de stuck: parar atrás do líder (embarque, semáforo) é normal na escolta
    if entry.health then entry.health:stop_drive() end
    entry.drive_dest = nil
    local target = M.target_of(C, entry, p)
    if not target then
        C.apply_event(entry, 'escort_ended')
        return C.finish(entry, job, 'ok', 'leader_gone', result_data(entry))
    end
    local convoy = Convoy.new(nil, GetGameTimer())
    local ahead = p.position == 'ahead'
    -- o líder lê a formação pelas entradas em escorting (C.convoy_of): posição e vão deste carro
    entry.convoy = { leader = p.leader_citizen_id, position = p.position or 'behind', gap = p.distance_m,
        protect = p.protect_citizenid ~= nil }
    local last_plan = nil
    local curb_id = nil -- chegada do líder em que este carro já parou em fila (fase C)
    -- escolta renovada com o segurança a pé: ele continua ao lado do governador (sem republicar o comboio)
    local guard = p.protect_citizenid and Guard.new(GetGameTimer(), entry.on_foot == true) or nil
    if not (guard and guard:busy()) and not ahead then publish(C, entry, target, p, convoy:speed()) end
    local timeout_at = GetGameTimer() + p.timeout_s * 1000
    local last_emit, last_dist = -math.huge, nil

    while not C.stale(job) do
        Wait(1000)
        if C.stale(job) then return end
        local now = GetGameTimer()
        if C.deadline_passed(job) or now >= timeout_at then
            return C.apply_event(entry, 'deadline')
        end
        local t = M.target_of(C, entry, p)
        if not t then
            C.apply_event(entry, 'escort_ended')
            return C.finish(entry, job, 'ok', 'leader_gone', result_data(entry, last_dist))
        end
        if guard and Guards.tick(C, entry, p, guard, now) then
            -- de volta ao volante: comboio do zero atrás do carro de agora (ou no lugar dele à frente)
            target, convoy, last_plan, curb_id = t, Convoy.new(nil, now), nil, nil
            if not ahead then publish(C, entry, target, p, convoy:speed()) end
        end
        local on_foot = guard ~= nil and guard:busy()
        local verdict
        -- Fase C: o líder chegou e encostou (drive.lua, leader.curb): para em fila no meio-fio, no lugar
        -- da formação; sai da fila quando o líder parte de novo (curb some).
        local leader = C.entry_of(p.leader_citizen_id)
        local curb = (not on_foot) and leader and leader.curb or nil
        if curb then
            if curb.id ~= curb_id then
                curb_id = curb.id
                local intent = M.curb_intent(C, entry, leader, p)
                if intent then C.set_drive(entry, intent) end
                last_plan = nil
            end
        elseif curb_id then
            curb_id, convoy, last_plan = nil, Convoy.new(nil, now), nil
            if not on_foot and not ahead then publish(C, entry, t, p, convoy:speed()) end
        end
        if curb then
            -- parado em fila: nada de comboio nem de "perdido" (o líder está parado ao lado)
        elseif ahead then
            -- à frente do líder: a velocidade vem do vão; perdido só pela distância (sem 'regroup')
            local plan, dist = nil, nil
            if not on_foot then plan, dist = ahead_plan(entry, t, p) end
            if dist then
                last_dist = dist
                if convoy:observe(now, dist) == 'lost' then verdict = 'lost' end
            end
            if plan and Formation.changed(last_plan, plan) then
                last_plan = plan
                publish_ahead(C, entry, p, plan)
            end
        else
            local me = (not on_foot) and Spawn.snapshot(entry.ped, entry.veh) or nil
            local them = Spawn.snapshot(t.ped, t.veh)
            if me and them then
                last_dist = geo.dist(me.coords, them.coords)
                verdict = convoy:observe(now, last_dist)
            end
        end
        if verdict == 'lost' then
            C.apply_event(entry, 'escort_ended')
            C.log('info', ('%s: escolta perdida (%.0fm do carro seguido)'):format(entry.citizen_id, last_dist))
            return C.finish(entry, job, 'failed', 'escort_lost')
        end
        -- carro da frente mudou (saiu do comboio -> líder) ou reagrupar/voltou: republica (rev++)
        if not on_foot and not curb and not ahead and (t ~= target or verdict == 'regroup' or verdict == 'regrouped') then
            target = t
            publish(C, entry, target, p, convoy:speed())
        end
        if not on_foot and last_dist and now - last_emit >= C.position_interval_ms then
            last_emit = now
            C.emit_state(entry, 'en_route', nil, { distance_remaining_m = geo.round(last_dist, 1) })
        end
    end
end

return M
