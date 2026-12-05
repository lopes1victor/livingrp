-- lw_bridge (cliente): sondas de spawn/visibilidade e aplicação da direção do NPC (ADR 0002).
-- O cliente só MEDE (nós de estrada, câmera, linha de visão) e APLICA a intenção publicada pelo
-- servidor no state bag 'lw:drive' quando é o dono do ped. Não decide nada e não cria entidades.
-- Tudo o que ele devolve é revalidado no servidor (distâncias, limites do mapa).

local MAX_NODES = 60 -- a ponte pede 30 e, ao ampliar o raio antes de desistir, 60
-- GetNthClosestVehicleNodeWithHeading: nodeFlags 4 = sem slip lanes; sem a flag 1, nós desligados
-- (trilhas, vias fechadas) ficam de fora (revisão do ADR: 1 = INCLUDE_SWITCHED_OFF_NODES).
local NODE_FLAGS = 4
local LOS_FLAGS = 1 | 16 | 256 -- mundo + objetos + vegetação
local NO_ROUTE = 100000.0 -- CalculateTravelDistanceBetweenPoints: sem rota (ou nós não carregados)
local DEST_NODES = 8      -- nós mais próximos examinados para o destino (pula rodovia e outro nível)

local RoadNode = require 'modules.physical.roadnode'
local Guard = require 'modules.physical.guard'
local Door = require 'modules.physical.door'

---Flags do nó de estrada mais próximo do ponto (GET_VEHICLE_NODE_PROPERTIES; nil = não carregado).
local function node_flags(pos)
    local found, _, flags = GetVehicleNodeProperties(pos.x + 0.0, pos.y + 0.0, pos.z + 0.0)
    if not found then return nil end
    return flags
end

---Nó de estrada para um destino: entre os DEST_NODES mais próximos, o primeiro que não é via
---expressa nem está em outro nível (viaduto) — RoadNode.pick_dest. nil se não há nó carregado.
local function dest_node(x, y, z)
    local nodes = {}
    for i = 1, DEST_NODES do
        local found, pos, heading = GetNthClosestVehicleNodeWithHeading(x + 0.0, y + 0.0, z + 0.0, i, NODE_FLAGS, 3.0, 0.0)
        if found and pos then
            nodes[#nodes + 1] = { x = pos.x, y = pos.y, z = pos.z, heading = heading, flags = node_flags(pos) }
        end
    end
    local n = RoadNode.pick_dest(nodes, { x = x, y = y, z = z })
    if not n then return nil end
    return { x = n.x, y = n.y, z = n.z, heading = n.heading, flags = n.flags }
end

local function cam_forward()
    local r = GetGameplayCamRot(2)
    local rx, rz = math.rad(r.x), math.rad(r.z)
    local c = math.abs(math.cos(rx))
    return vector3(-math.sin(rz) * c, math.cos(rz) * c, math.sin(rx))
end

local function angle_deg(a, b)
    local la, lb = #a, #b
    if la == 0 or lb == 0 then return 0.0 end
    local d = (a.x * b.x + a.y * b.y + a.z * b.z) / (la * lb)
    if d > 1 then d = 1 elseif d < -1 then d = -1 end
    return math.deg(math.acos(d))
end

local function los_blocked(from, to)
    local h = StartShapeTestLosProbe(from.x, from.y, from.z, to.x, to.y, to.z, LOS_FLAGS, cache.ped, 7)
    for _ = 1, 50 do
        local status, hit = GetShapeTestResult(h)
        if status ~= 1 then return hit == 1 or hit == true end
        Wait(0)
    end
    return false -- sem resposta: conservador (não bloqueado = visível)
end

---Mede o ponto do ponto de vista da câmera deste jogador.
local function measure(pt)
    local cam = GetGameplayCamCoord()
    local target = vector3(pt.x, pt.y, pt.z + 1.5)
    return {
        cam_angle_deg = angle_deg(cam_forward(), target - cam),
        fov_deg = GetGameplayCamFov(),
        los_blocked = los_blocked(cam, target),
        sphere_visible = IsSphereVisible(pt.x, pt.y, pt.z + 1.0, 3.0),
    }
end

-- Mesmo critério de SpawnPick.hidden (margem 20°): só nó que pode ser aceito paga a consulta de rota.
local function maybe_hidden(m)
    if m.cam_angle_deg > m.fov_deg / 2 + 20.0 then return true end
    return m.los_blocked == true and m.sphere_visible == false
end

-- Candidatos de spawn ao redor da âncora (o servidor filtra com modules/physical/spawnpick.lua).
lib.callback.register('lw_bridge:physical:probe', function(req)
    if type(req) ~= 'table' or type(req.anchor) ~= 'table' then return {} end
    local a = req.anchor
    local n = math.min(tonumber(req.n) or MAX_NODES, MAX_NODES)
    local out, seen = {}, {}
    local me = GetEntityCoords(cache.ped)
    -- altura de referência para o desnível: nó de rua do jogador (não o ped: interior, morro, viaduto)
    local ref = dest_node(me.x, me.y, me.z)
    local ref_z = ref and ref.z or nil
    local routed = 0
    for i = 1, n do
        local found, pos, heading = GetNthClosestVehicleNodeWithHeading(a.x + 0.0, a.y + 0.0, a.z + 0.0, i, NODE_FLAGS, 3.0, 0.0)
        if found and pos then
            local key = ('%d:%d'):format(math.floor(pos.x / 5), math.floor(pos.y / 5))
            if not seen[key] then
                seen[key] = true
                local m = measure(pos)
                m.x, m.y, m.z, m.heading = pos.x, pos.y, pos.z, heading
                m.occupied = IsPositionOccupied(pos.x, pos.y, pos.z, 6.0, false, true, true, false, false, 0, false)
                m.ref_z = ref_z
                -- via expressa (flag HIGHWAY) e a volta pela malha do nó até este jogador: o servidor
                -- recusa rodovia e rota longa demais (bug do Carlos, 04/12)
                m.highway = RoadNode.is_highway(node_flags(pos))
                -- CalculateTravelDistanceBetweenPoints é pathfinding síncrono: só para nó escondido e livre,
                -- e um frame de folga a cada 4 consultas (não travar o frame do jogador)
                if not m.occupied and maybe_hidden(m) then
                    local route = CalculateTravelDistanceBetweenPoints(pos.x, pos.y, pos.z, me.x, me.y, me.z)
                    if route and route < NO_ROUTE then m.route_m = route end
                    routed = routed + 1
                    if routed % 4 == 0 then Wait(0) end
                end
                out[#out + 1] = m
            end
        end
    end
    return out
end)

-- Algum dos pontos está visível para este jogador? (desmaterialização "when_hidden")
lib.callback.register('lw_bridge:physical:visible', function(points)
    if type(points) ~= 'table' then return true end
    for _, pt in ipairs(points) do
        if type(pt) == 'table' and pt.x and pt.y and pt.z then
            local m = measure(pt)
            local out_of_cone = m.cam_angle_deg > m.fov_deg / 2 + 20.0
            local hidden = out_of_cone or (m.los_blocked and not m.sphere_visible)
            if not hidden then return true end
        end
    end
    return false
end)

---------------------------------------------------------------------------
-- Direção: o dono do ped aplica 'lw:drive' (reaplica quando a posse migra ou rev muda)
---------------------------------------------------------------------------
local tracked = {} -- net id do ped -> true
local applied = {} -- net id do ped -> rev aplicada por este cliente

local function entity_from_net(net)
    if not net or not NetworkDoesEntityExistWithNetworkId(net) then return 0 end
    return NetworkGetEntityFromNetworkId(net)
end


---Motor/lataria pedidos pelo motor (state bag 'lw:condition'): aplica min(atual, alvo).
---Idempotente e nunca conserta dano, então pode rodar a cada nova posse.
local function apply_condition(veh)
    local c = Entity(veh).state['lw:condition']
    if type(c) ~= 'table' then return end
    local e, b = tonumber(c.engine), tonumber(c.body)
    if e then SetVehicleEngineHealth(veh, math.min(GetVehicleEngineHealth(veh), e + 0.0)) end
    if b then SetVehicleBodyHealth(veh, math.min(GetVehicleBodyHealth(veh), b + 0.0)) end
end

local function hazard(veh, on)
    SetVehicleIndicatorLights(veh, 0, on)
    SetVehicleIndicatorLights(veh, 1, on)
end

local radio_off = {} -- net id do veículo -> true (já forçado a OFF por este cliente)

-- Segurança a pé (capacidade guards, Task E): grupo do jogador e relationship group LW_GUARDS
-- (modules/physical/guard.lua, Guard.Group, com as natives reais).
local guard_group = Guard.Group.new(_G)

local function ungroup(ped)
    guard_group:leave(ped, GetPedGroupIndex(cache.ped))
end

---Segurança ao lado do governador: segue a entidade dele com deslocamento (lado pelo carro da escolta).
---Nunca no grupo do jogador: o jogo embarcaria o segurança no carro do governador (porta da frente do
---oficial). Governador (jogador local) já num veículo ou entrando: fica parado.
local function bodyguard(ped, target, side, ring, boarding)
    guard_group:protect(ped) -- LW_GUARDS: respeito a jogadores e à polícia
    local seated = Guard.should_ungroup(IsPedInAnyVehicle(cache.ped, false), GetVehiclePedIsTryingToEnter(cache.ped) ~= 0)
    local plan = Guard.follow_plan(target == cache.ped, side, seated, ring, boarding)
    if plan.mode == 'hold' then
        ungroup(ped)
        TaskStandStill(ped, 2000)
    else
        ungroup(ped)
        TaskFollowToOffsetOfEntity(ped, target, plan.x, plan.y, 0.0, 2.0, -1, 1.0, true)
    end
end

---------------------------------------------------------------------------
-- Segurança abre a porta do carro oficial (capacidade guards; modules/physical/door.lua). Local ao
-- dono do segurança: o servidor só informa o carro (door_veh) e o governador (gov_cid) no bodyguard.
-- Só com intenção de embarcar (lw:waiting do carro para o governador), armado por histerese (10 m).
-- Nunca bloqueia o embarque: qualquer falha solta o segurança de volta ao bodyguard, sem teleporte.
---------------------------------------------------------------------------
local DOOR_DICT, DOOR_ANIM = 'anim@mp_player_intmenu@key_fob@', 'fob_click'
local door_cer = {}       -- net do segurança -> { m, veh, door, stand }
local door_last_end = {}  -- net do segurança -> GetGameTimer do fim da última cerimônia
local door_armed = {}     -- net do segurança -> false depois de uma cerimônia, até o governador se afastar
local door_bad_model = {} -- hash do modelo -> true (sem porta traseira válida)
local door_alight_rev = {} -- net do segurança -> rev do op alight já atendido (uma cerimônia por intenção)

---Carro deste cliente: porta de carro de outro dono só vale local (a sincronização sobrescreve).
local function door_control(veh)
    if NetworkGetEntityOwner(veh) == PlayerId() then return true end
    NetworkRequestControlOfEntity(veh)
    return false
end

local function door_end(net, ped)
    local c = door_cer[net]
    if not c then return end
    if c.m:needs_close() and DoesEntityExist(c.veh) then
        door_control(c.veh)
        SetVehicleDoorShut(c.veh, c.door.index, false)
    end
    RemoveAnimDict(DOOR_DICT)
    door_cer[net] = nil
    door_last_end[net] = GetGameTimer()
    door_armed[net] = false
    applied[net] = nil -- reaplica a intenção vigente (bodyguard, ou o enter do servidor)
end

local function door_start(net, ped, veh, gov, mode)
    local vc = GetEntityCoords(veh)
    local door = Door.choose({ x = vc.x, y = vc.y }, GetEntityHeading(veh), GetEntityCoords(gov))
    local bone = GetEntityBoneIndexByName(veh, door.bone)
    local valid = bone ~= -1 and GetIsDoorValid(veh, door.index)
    if not valid then door_bad_model[GetEntityModel(veh)] = true end
    local stand
    local dist
    if valid then
        local dp = GetWorldPositionOfEntityBone(veh, bone)
        stand = Door.stand_point({ x = dp.x, y = dp.y, z = dp.z }, { x = vc.x, y = vc.y })
        dist = #(GetEntityCoords(ped) - vector3(stand.x, stand.y, stand.z))
        ungroup(ped) -- membro do grupo seguiria o governador em vez de ir à porta
        RequestAnimDict(DOOR_DICT)
    end
    door_cer[net] = { m = Door.new(GetGameTimer(), valid, dist, mode), veh = veh, door = door, stand = stand }
end

local function door_act(net, ped, c, a)
    local k = a[1]
    if k == 'go' then
        TaskFollowNavMeshToCoord(ped, c.stand.x + 0.0, c.stand.y + 0.0, c.stand.z + 0.0, 2.0, -1, 0.5, 0, 0.0)
    elseif k == 'face' then
        TaskTurnPedToFaceEntity(ped, c.veh, 1000)
    elseif k == 'open' then
        door_control(c.veh)
        if HasAnimDictLoaded(DOOR_DICT) then TaskPlayAnim(ped, DOOR_DICT, DOOR_ANIM, 4.0, -4.0, 800, 48, 0.0, false, false, false) end
        SetVehicleDoorOpen(c.veh, c.door.index, false, false)
    elseif k == 'close' then
        door_control(c.veh)
        SetVehicleDoorShut(c.veh, c.door.index, false)
    elseif k == 'release' then
        door_end(net, ped)
    end
end

CreateThread(function()
    while true do
        Wait(next(door_cer) and 250 or 500)
        local now = GetGameTimer()
        for net in pairs(door_last_end) do
            if not tracked[net] then door_last_end[net], door_armed[net], door_alight_rev[net] = nil, nil, nil end
        end
        for net in pairs(tracked) do
            local ped = entity_from_net(net)
            local mine = ped ~= 0 and DoesEntityExist(ped) and NetworkGetEntityOwner(ped) == PlayerId()
            local c = door_cer[net]
            if c and not mine then
                door_end(net, ped)
            elseif c then
                local st = Entity(ped).state['lw:drive']
                local gov = type(st) == 'table' and entity_from_net(st.target) or 0
                local gov_ok = gov ~= 0 and DoesEntityExist(gov)
                local veh_ok = DoesEntityExist(c.veh)
                local s = { now = now, gov_present = gov_ok, veh_ok = veh_ok, guard_alive = not IsPedDeadOrDying(ped, true), gov_in_veh = false }
                if gov_ok and veh_ok then
                    local vc = GetEntityCoords(c.veh)
                    s.gov_dist_veh = #(GetEntityCoords(gov) - vc)
                    s.gov_in_veh = GetVehiclePedIsIn(gov, false) == c.veh
                    s.gov_entering = GetVehiclePedIsTryingToEnter(gov) == c.veh
                    if c.stand then
                        s.guard_dist_stand = #(GetEntityCoords(ped) - vector3(c.stand.x, c.stand.y, c.stand.z))
                    end
                end
                for _, a in ipairs(c.m:step(s)) do
                    if door_cer[net] then door_act(net, ped, c, a) end
                end
            elseif mine and type(Entity(ped).state['lw:drive']) == 'table' and Entity(ped).state['lw:drive'].op == 'alight' then
                -- fase C: o segurança do banco do passageiro desceu no destino; abre a porta do governador
                local st = Entity(ped).state['lw:drive']
                local veh = entity_from_net(st.door_veh)
                local gov = entity_from_net(st.target)
                if door_alight_rev[net] ~= st.rev and GetVehiclePedIsIn(ped, false) == 0
                    and veh ~= 0 and gov ~= 0 and DoesEntityExist(veh) and DoesEntityExist(gov) and door_control(veh) then
                    door_alight_rev[net] = st.rev
                    door_start(net, ped, veh, gov, 'alight')
                end
            elseif mine then
                local st = Entity(ped).state['lw:drive']
                local veh = type(st) == 'table' and st.op == 'bodyguard' and entity_from_net(st.door_veh) or 0
                local gov = veh ~= 0 and entity_from_net(st.target) or 0
                if veh ~= 0 and gov ~= 0 and DoesEntityExist(veh) and DoesEntityExist(gov) then
                    local vc = GetEntityCoords(veh)
                    local gdist = #(GetEntityCoords(gov) - vc)
                    door_armed[net] = Door.next_armed(door_armed[net], gdist)
                    local w = Entity(veh).state['lw:waiting']
                    local ok = Door.should_start({
                        now = now, waiting = type(w) == 'table' and w.citizenid ~= nil and w.citizenid == st.gov_cid,
                        armed = door_armed[net], gov_entering = GetVehiclePedIsTryingToEnter(gov) == veh,
                        bad_model = door_bad_model[GetEntityModel(veh)] == true,
                        gov_on_foot = GetVehiclePedIsIn(gov, false) == 0 and GetVehiclePedIsIn(ped, false) == 0,
                        gov_dist_veh = gdist, veh_speed = GetEntitySpeed(veh),
                        guard_dist_veh = #(GetEntityCoords(ped) - vc), last_end = door_last_end[net],
                    })
                    if ok and door_control(veh) then door_start(net, ped, veh, gov) end
                end
            end
        end
    end
end)

---Aplica a intenção. Devolve false quando ainda não dá (alvo da escolta fora do escopo deste
---cliente): a mesma rev é tentada de novo no próximo ciclo.
local function apply(ped, st)
    if st.op ~= 'bodyguard' then ungroup(ped) end
    local veh = entity_from_net(st.veh)
    if veh == 0 then veh = GetVehiclePedIsIn(ped, false) end
    SetBlockingOfNonTemporaryEvents(ped, true)
    SetPedKeepTask(ped, true)
    SetPedCanBeDraggedOut(ped, false)
    SetPedConfigFlag(ped, 32, false) -- não sair pelo para-brisa
    SetDriverAbility(ped, tonumber(st.ability) or 1.0)
    SetDriverAggressiveness(ped, tonumber(st.aggressiveness) or 0.0)
    -- briga no mundo (capacidade confront): as tarefas vêm de lw:combat (client/physical/confront.lua)
    if st.op == 'confront' then return end
    if st.op == 'wander_foot' then
        -- a pé e sem voltar ao carro (saída da ponte, server/physical/main.lua recall_on_foot):
        -- sai andando até ninguém ver, em vez de ficar parado ao lado do carro
        TaskWanderStandard(ped, 10.0, 10)
        -- o carro deixado sem motorista fica com o pisca-alerta (fila dupla curta) até ir para o
        -- acostamento ou sumir (R4, fase C)
        if veh ~= 0 and DoesEntityExist(veh) and GetPedInVehicleSeat(veh, -1) == 0 then hazard(veh, true) end
        return
    end
    if st.op == 'walk' then
        -- a pé, sem carro (npc.drive_to on_foot, extensão confront; modules/physical/walk.lua): atrás
        -- do ped do jogador se ele estiver no escopo deste cliente, senão até o ponto; ao chegar
        -- (st.stop), para onde está e encara o jogador
        local target = st.target and entity_from_net(st.target) or 0
        local has_target = target ~= 0 and DoesEntityExist(target)
        if st.stop then
            ClearPedTasks(ped)
            if has_target then TaskTurnPedToFaceEntity(ped, target, -1) end
        elseif has_target then
            TaskGoToEntity(ped, target, -1, (tonumber(st.distance) or 3.0) + 0.0, (tonumber(st.speed) or 1.0) + 0.0, 1073741824, 0)
        else
            TaskFollowNavMeshToCoord(ped, st.x + 0.0, st.y + 0.0, st.z + 0.0, (tonumber(st.speed) or 1.0) + 0.0, -1,
                (tonumber(st.distance) or 3.0) + 0.0, 0, 0.0)
        end
        return
    end
    if veh == 0 or not DoesEntityExist(veh) then return end
    -- Rádio do carro do NPC nasce DESLIGADO (bug 10), uma vez por carro: o passageiro pode ligar
    -- depois pela roda de rádio e a próxima intenção de direção não o desliga de novo.
    -- Chave = net id (o handle local é reaproveitado); entradas de carros que sumiram são podadas.
    for net in pairs(radio_off) do
        if not NetworkDoesNetworkIdExist(net) then radio_off[net] = nil end
    end
    local veh_net = NetworkGetNetworkIdFromEntity(veh)
    if not radio_off[veh_net] then
        radio_off[veh_net] = true
        SetVehRadioStation(veh, 'OFF')
    end
    local fuel = tonumber(Entity(veh).state.fuel)
    if fuel then SetVehicleFuelLevel(veh, fuel + 0.0) end -- combustível nativo segue o state bag (ox_fuel)
    apply_condition(veh)
    if st.op == 'longrange' then
        SetVehicleEngineOn(veh, true, true, false)
        hazard(veh, false)
        TaskVehicleDriveToCoordLongrange(ped, veh, st.x + 0.0, st.y + 0.0, st.z + 0.0, st.speed + 0.0, st.flags, st.stop_range + 0.0)
        if st.siren ~= nil then SetVehicleSiren(veh, st.siren == true) end -- viatura (extensão patrol); outros carros não mandam
    elseif st.op == 'park' then
        -- encostar no acostamento: trecho curto e devagar até o ponto (stopRange 3 m)
        SetVehicleEngineOn(veh, true, true, false)
        TaskVehicleDriveToCoord(ped, veh, st.x + 0.0, st.y + 0.0, st.z + 0.0, (st.speed or 5.0) + 0.0, 0,
            GetEntityModel(veh), 786603, (st.stop_range or 3.0) + 0.0, -1.0)
        if st.hazard == true then hazard(veh, true) end -- fila dupla fora do cruzamento (fase C)
    elseif st.op == 'reverse' then
        TaskVehicleTempAction(ped, veh, 3, tonumber(st.ms) or 2000) -- freia e dá ré (degrau 2 da escada de stuck)
    elseif st.op == 'wander' then
        SetVehicleEngineOn(veh, true, true, false)
        hazard(veh, false)
        TaskVehicleDriveWander(ped, veh, st.speed + 0.0, st.flags)
        if st.siren ~= nil then SetVehicleSiren(veh, st.siren == true) end -- dispensa da viatura (extensão patrol)
    elseif st.op == 'escort' then
        -- comboio (extensão escort): segue o carro alvo atrás (mode -1) a st.distance metros
        local target = entity_from_net(st.target)
        if target == 0 or not DoesEntityExist(target) then return false end
        SetVehicleEngineOn(veh, true, true, false)
        hazard(veh, false)
        TaskVehicleEscort(ped, veh, target, tonumber(st.mode) or -1, (tonumber(st.speed) or 24.0) + 0.0,
            tonumber(st.flags) or 786603, (tonumber(st.distance) or 12.0) + 0.0, 0, 20.0)
    elseif st.op == 'stop' then
        TaskVehicleTempAction(ped, veh, 27, 10000) -- frear até parar
        hazard(veh, st.hazard ~= false)            -- pisca-alerta (o comboio parado em fila não liga)
    -- Abordagem a pé (extensão patrol): descer, ir até o alvo (entidade se estiver no escopo, senão o ponto),
    -- virar para ele; e voltar ao volante para patrulhar de novo.
    elseif st.op == 'exit' then
        -- desce do carro em que está (o próprio ou, por engano, outro: o oficial)
        local cur = GetVehiclePedIsIn(ped, false)
        TaskLeaveVehicle(ped, cur ~= 0 and cur or veh, 0)
    elseif st.op == 'walk_to' then
        local target = entity_from_net(st.target)
        local dist = (tonumber(st.distance) or 3.0) + 0.0
        if target ~= 0 and DoesEntityExist(target) then
            TaskGoToEntity(ped, target, -1, dist, 1.0, 1073741824, 0)
        else
            TaskFollowNavMeshToCoord(ped, st.x + 0.0, st.y + 0.0, st.z + 0.0, 1.0, -1, dist, 0, 0.0)
        end
    elseif st.op == 'face' then
        local target = entity_from_net(st.target)
        if target ~= 0 and DoesEntityExist(target) then
            TaskTurnPedToFaceEntity(ped, target, -1)
        else
            TaskTurnPedToFaceCoord(ped, st.x + 0.0, st.y + 0.0, st.z + 0.0, -1)
        end
    elseif st.op == 'enter' then
        -- banco do motorista (-1) ou, na fase C, o do ocupante / do segurança do carro oficial
        -- já entrando neste carro: não recomeça a animação (a ponte repete o enter a cada 10 s)
        if GetVehiclePedIsTryingToEnter(ped) ~= veh and GetVehiclePedIsIn(ped, false) ~= veh then
            TaskEnterVehicle(ped, veh, 20000, tonumber(st.seat) or -1, 1.0, 1, 0)
        end
    elseif st.op == 'alight' then
        -- fase C: desce do banco do passageiro do oficial; a cerimônia da porta começa a pé (laço da porta)
        local cur = GetVehiclePedIsIn(ped, false)
        if cur ~= 0 then TaskLeaveVehicle(ped, cur, 0) end
    elseif st.op == 'bodyguard' then
        -- capacidade guards: ao lado do governador (st.target = ped dele; st.side = 1 ou 2)
        local target = entity_from_net(st.target)
        if target == 0 or not DoesEntityExist(target) then return false end
        bodyguard(ped, target, st.side, st.ring, st.boarding == true)
    end
    -- Viatura do comboio do governador (extensão escort, lights): giroflex ligado com a sirene muda.
    if st.lights == true and IsPedInAnyVehicle(ped, false) then
        SetVehicleHasMutedSirens(veh, true)
        SetVehicleSiren(veh, true)
    end
    -- 'hold': só o perfil do ped (recém-materializado, parado)
end

local function bag_net(bag)
    return tonumber(bag:match('^entity:(%d+)$'))
end

AddStateBagChangeHandler('lw:drive', nil, function(bag, _, value)
    local net = bag_net(bag)
    if not net then return end
    tracked[net] = value ~= nil or nil
    if value == nil then applied[net] = nil end
end)

-- Plano B do servidor para colocar o ped no banco (SetPedIntoVehicle é RPC e pode falhar).
AddStateBagChangeHandler('lw:seat', nil, function(bag, _, value)
    local net = bag_net(bag)
    if not net or type(value) ~= 'table' then return end
    local ped = entity_from_net(net)
    local veh = entity_from_net(value.veh)
    if ped ~= 0 and veh ~= 0 and NetworkGetEntityOwner(ped) == PlayerId() then
        SetPedIntoVehicle(ped, veh, tonumber(value.seat) or -1)
    end
end)

---------------------------------------------------------------------------
-- Sondas do dono (o servidor só aceita se este cliente for o dono atual do ped)
---------------------------------------------------------------------------
local reported_dead = {} -- net -> true (avisa uma vez)
local last_route = {}    -- net -> GetGameTimer da última sonda de rota

local function owner_probes(net, ped, st)
    if not reported_dead[net] and IsPedDeadOrDying(ped, true) then
        reported_dead[net] = true
        TriggerServerEvent('lw_bridge:physical:ped_dead', net)
    end
    -- rota: GenerateDirectionsToCoord parte da posição do JOGADOR local, então usamos
    -- CalculateTravelDistanceBetweenPoints (origem = carro do NPC); 100000.0 = sem rota.
    if type(st) == 'table' and st.op == 'longrange' and GetGameTimer() - (last_route[net] or 0) >= 10000 then
        last_route[net] = GetGameTimer()
        local c = GetEntityCoords(ped)
        local d = CalculateTravelDistanceBetweenPoints(c.x, c.y, c.z, st.x + 0.0, st.y + 0.0, st.z + 0.0)
        TriggerServerEvent('lw_bridge:physical:route', net, d < 100000.0)
    end
end

CreateThread(function()
    local last_scan = 0
    while true do
        Wait(500)
        local now = GetGameTimer()
        -- varredura periódica: pega peds que entraram no escopo sem disparar o handler
        if now - last_scan >= 2000 then
            last_scan = now
            for _, ped in ipairs(GetGamePool('CPed')) do
                if NetworkGetEntityIsNetworked(ped) and Entity(ped).state['lw:drive'] then
                    tracked[NetworkGetNetworkIdFromEntity(ped)] = true
                end
            end
        end
        -- governador (este jogador) entrando num veículo: os seguranças saem do grupo na hora, senão
        -- entrariam no carro dele antes de a ponte mandar cada um voltar ao próprio carro
        if guard_group:any() and Guard.should_ungroup(IsPedInAnyVehicle(cache.ped, false), GetVehiclePedIsTryingToEnter(cache.ped) ~= 0) then
            for ped in pairs(guard_group.peds) do
                ungroup(ped)
                if DoesEntityExist(ped) and NetworkGetEntityOwner(ped) == PlayerId() then TaskStandStill(ped, 2000) end
            end
        end
        -- segurança que sumiu ou saiu do grupo deste jogador (posse migrou e o novo dono tirou):
        -- esquece e, sem nenhum, restaura a formação
        guard_group:sweep(GetPedGroupIndex(cache.ped))
        for net in pairs(tracked) do
            local ped = entity_from_net(net)
            if ped == 0 or not DoesEntityExist(ped) then
                applied[net] = nil
                reported_dead[net], last_route[net] = nil, nil
            elseif NetworkGetEntityOwner(ped) == PlayerId() then
                local st = Entity(ped).state['lw:drive']
                -- ordem nova do servidor (ex.: enter, o governador embarcou) vale mais que a cerimônia da porta
                if door_cer[net] and type(st) == 'table' and st.op ~= 'bodyguard' then door_end(net, ped) end
                if type(st) == 'table' and applied[net] ~= st.rev and not door_cer[net] then
                    applied[net] = st.rev
                    if apply(ped, st) == false then applied[net] = nil end
                end
                owner_probes(net, ped, st)
            else
                applied[net] = nil -- perdeu a posse: reaplica quando voltar
            end
        end
    end
end)

---------------------------------------------------------------------------
-- Nós de estrada pedidos pelo servidor (estacionar e salto anti-stuck); o servidor valida
---------------------------------------------------------------------------
-- Nó de rua para o destino (com heading), para dirigir até ele e encostar. Não é a via expressa
-- que passa por cima nem outro nível: o GTA levaria o carro pela rodovia para longe (bug do Carlos).
lib.callback.register('lw_bridge:physical:park_node', function(dest)
    if type(dest) ~= 'table' or type(dest.x) ~= 'number' or type(dest.y) ~= 'number' or type(dest.z) ~= 'number' then
        return nil
    end
    return dest_node(dest.x, dest.y, dest.z)
end)

-- Fila dupla fora do cruzamento (revisão do #129, R6): nós ao longo do heading pedido, nas distâncias
-- de req.steps a partir do ponto; o primeiro que não é cruzamento (RoadNode.first_clear).
lib.callback.register('lw_bridge:physical:clear_node', function(req)
    if type(req) ~= 'table' or type(req.x) ~= 'number' or type(req.y) ~= 'number' or type(req.z) ~= 'number'
        or type(req.heading) ~= 'number' or type(req.steps) ~= 'table' then
        return nil
    end
    local r = math.rad(req.heading)
    local fx, fy = -math.sin(r), math.cos(r)
    local samples = {}
    for i, d in ipairs(req.steps) do
        if i > 8 or type(d) ~= 'number' then break end
        samples[#samples + 1] = { along = d, node = dest_node(req.x + fx * d, req.y + fy * d, req.z) }
    end
    return RoadNode.first_clear(samples)
end)

-- Nó de estrada 40–80 m à frente (na direção do destino), para o salto sem testemunha.
lib.callback.register('lw_bridge:physical:jump_node', function(req)
    if type(req) ~= 'table' or type(req.from) ~= 'table' or type(req.dest) ~= 'table' then return nil end
    local f, d = req.from, req.dest
    local dx, dy = d.x - f.x, d.y - f.y
    local len = math.sqrt(dx * dx + dy * dy)
    if len < 1.0 then return nil end
    local ahead = math.min(math.max(tonumber(req.min_m) or 40.0, 60.0), tonumber(req.max_m) or 80.0)
    local px, py = f.x + dx / len * ahead, f.y + dy / len * ahead
    local found, pos, heading = GetClosestVehicleNodeWithHeading(px, py, f.z + 0.0, NODE_FLAGS, 3.0, 0)
    if not found or not pos then return nil end
    return { x = pos.x, y = pos.y, z = pos.z, heading = heading }
end)

---------------------------------------------------------------------------
-- Espera (npc.wait_for_player): opção "Entrar como passageiro" no ox_target
---------------------------------------------------------------------------
-- canInteract roda a cada frame do ox_target: citizenid em cache (renovado a cada 5 s e
-- ao carregar/trocar de personagem), sem chamar o export do qbx_core por frame.
local cached_cid, cached_at = nil, -math.huge
local function my_citizenid()
    if GetGameTimer() - cached_at > 5000 then
        local ok, pd = pcall(function() return exports.qbx_core:GetPlayerData() end)
        cached_cid = ok and type(pd) == 'table' and pd.citizenid or nil
        cached_at = GetGameTimer()
    end
    return cached_cid
end
RegisterNetEvent('QBCore:Client:OnPlayerLoaded', function() cached_at = -math.huge end)
RegisterNetEvent('QBCore:Client:OnPlayerUnload', function() cached_cid, cached_at = nil, -math.huge end)

local function free_seat(veh, seats)
    -- prefere o banco livre cuja porta traseira o segurança já abriu (Door.pick_seat)
    return Door.pick_seat(seats, function(s) return IsVehicleSeatFree(veh, s) end,
        function(d) return GetVehicleDoorAngleRatio(veh, d) > Door.DOOR_OPEN_RATIO end)
end

CreateThread(function()
    if GetResourceState('ox_target') ~= 'started' then return end
    exports.ox_target:addGlobalVehicle({
        {
            name = 'lw_bridge:enter_as_passenger',
            icon = 'fa-solid fa-car-side',
            label = 'Entrar como passageiro',
            distance = 3.0,
            canInteract = function(entity)
                local w = Entity(entity).state['lw:waiting']
                return type(w) == 'table' and w.citizenid == my_citizenid() and free_seat(entity, w.seats) ~= nil
            end,
            onSelect = function(data)
                local w = Entity(data.entity).state['lw:waiting']
                local seat = type(w) == 'table' and free_seat(data.entity, w.seats)
                if seat then TaskEnterVehicle(cache.ped, data.entity, 10000, seat, 1.0, 1, 0) end
            end,
        },
    })
end)
