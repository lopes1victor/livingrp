-- Criação e remoção das entidades físicas no SERVIDOR (ADR 0002 §3.1, com as correções da revisão):
--  * veículo com CreateVehicleServerSetter (existe no servidor mesmo sem cliente);
--  * ped com CreatePed e SetPedIntoVehicle: são RPC natives (rpc_spec_natives.lua) e só rodam
--    quando há cliente com a entidade no escopo -> confirmamos com timeout e, se não confirmar,
--    apagamos o que foi criado e devolvemos 'spawn_error';
--  * NÃO usa qbx.spawnVehicle (o handler de initVehicle do qbx_core apaga o ped motorista);
--  * routing bucket do jogador relevante, SetEntityOrphanMode(2) (a limpeza é nossa),
--    state bags lw:citizen_id / lw:task_id / lw:command_id (usados no bridge_restart);
--  * combustível pelo state bag 'fuel' (interface do ox_fuel), sessionId do qbx_core e
--    tranca explícita pelo qbx_vehiclekeys (evita o sorteio de tranca do cliente).
-- NÃO ligar sv_protectServerEntities: quebra recursos instalados que apagam veículos no cliente.
local M = {}

local PED_TYPE_CIVMALE = 4

local function wait_until(pred, timeout_ms, alive)
    local t0 = GetGameTimer()
    while GetGameTimer() - t0 < timeout_ms do
        if alive and not alive() then return false end
        if pred() then return true end
        Wait(50)
    end
    return pred()
end

local function exists(e)
    return e and e ~= 0 and DoesEntityExist(e)
end
M.exists = exists

---Aplica o routing bucket assim que a entidade existe e confirma (para usar dentro de wait_until).
local function in_bucket(e, bucket)
    if not exists(e) then return false end
    if GetEntityRoutingBucket(e) ~= bucket then
        SetEntityRoutingBucket(e, bucket)
        return GetEntityRoutingBucket(e) == bucket
    end
    return true
end

local function tag(ent, o)
    local st = Entity(ent).state
    st:set('lw:citizen_id', o.citizen_id, true)
    st:set('lw:task_id', o.task_id, false)
    st:set('lw:command_id', o.command_id, false)
end

---Atualiza task_id/command_id gravados na entidade (para o evento de bridge_restart).
function M.retag(ent, task_id, command_id)
    if not exists(ent) then return end
    Entity(ent).state:set('lw:task_id', task_id, false)
    Entity(ent).state:set('lw:command_id', command_id, false)
end

---Apaga ped, ocupantes (crew: { { ped } }) e veículo (o que existir).
function M.delete(ped, veh, crew)
    if exists(ped) then DeleteEntity(ped) end
    for _, c in ipairs(crew or {}) do
        if exists(c.ped) then DeleteEntity(c.ped) end
    end
    if exists(veh) then DeleteEntity(veh) end
end

---Senta o ped no banco (RPC com 1 nova tentativa; depois a alternativa 'lw:seat' do cliente dono).
---@return string? err nil = sentado
local function seat_ped(ped, veh, seat, alive)
    local function lost()
        if not exists(ped) then return 'spawn_error:ped' end
        if not exists(veh) then return 'spawn_error:vehicle' end
        return nil
    end
    local seated = function() return lost() == nil and GetPedInVehicleSeat(veh, seat) == ped end
    for _ = 1, 2 do
        if lost() then return lost() end
        SetPedIntoVehicle(ped, veh, seat)
        if wait_until(seated, 3000, alive) then return nil end
        if not alive() then return 'cancelled' end
    end
    if lost() then return lost() end
    Entity(ped).state:set('lw:seat', { veh = NetworkGetNetworkIdFromEntity(veh), seat = seat }, true)
    local done = wait_until(seated, 3000, alive)
    if not alive() then return 'cancelled' end
    if lost() then return lost() end
    if not done then return 'spawn_error:seat' end
    Entity(ped).state:set('lw:seat', nil, true)
    return nil
end
M.seat_ped = seat_ped

---Placa já pertence a um veículo de jogador (qbx_vehicles / player_vehicles)?
---@return boolean? exists nil = não foi possível checar
function M.plate_taken(plate)
    if GetResourceState('qbx_vehicles') ~= 'started' then return nil end
    local ok, taken = pcall(function() return exports.qbx_vehicles:DoesPlayerVehiclePlateExist(plate) end)
    if not ok then return nil end
    return taken == true
end

---Tipo do veículo para CreateVehicleServerSetter, derivado do modelo como o qbx_core faz
---(exports.qbx_core:GetVehiclesByHash(joaat(model)).type). Sem tipo conhecido -> nil (a ponte recusa).
---@param model string
---@return string?
function M.vehicle_type(model)
    local ok, info = pcall(function() return exports.qbx_core:GetVehiclesByHash(joaat(model)) end)
    if ok and type(info) == 'table' and type(info.type) == 'string' and info.type ~= '' then
        return info.type
    end
    return nil
end

---Etapas da criação. `h` guarda os handles criados (para o M.create apagar se algo lançar erro).
local function create_steps(o, h)
    local function fail(detail)
        M.delete(h.ped, h.veh, h.crew)
        return nil, detail
    end
    local x, y, z, hd = o.coords.x, o.coords.y, o.coords.z, o.heading

    if o.vehicle then
        -- 1. veículo: bucket do jogador ANTES de esperar o dono (senão a posse/RPC cairia em clientes
        --    do bucket 0, onde a revalidação de "ninguém perto" não olhou); depois existe + dono (5 s).
        h.veh = CreateVehicleServerSetter(joaat(o.vehicle.model), o.vehicle_type or 'automobile', x, y, z + 0.5, hd)
        local veh = h.veh
        local ok = wait_until(function()
            return in_bucket(veh, o.bucket) and NetworkGetEntityOwner(veh) ~= -1
        end, 5000, o.alive)
        if not o.alive() then return fail('cancelled') end
        if not ok or not exists(veh) then return fail('spawn_error:vehicle') end
        SetEntityOrphanMode(veh, 2)
        -- placa e cor são RPC: confirmar (a placa é identidade e base do plate_conflict)
        local plate_ok = false
        for _ = 1, 6 do
            if not exists(veh) then return fail('spawn_error:vehicle') end
            SetVehicleNumberPlateText(veh, o.vehicle.plate)
            if wait_until(function()
                return exists(veh) and M.plate_matches(GetVehicleNumberPlateText(veh), o.vehicle.plate)
            end, 500, o.alive) then
                plate_ok = true
                break
            end
        end
        if not o.alive() then return fail('cancelled') end
        if not exists(veh) then return fail('spawn_error:vehicle') end
        if not plate_ok then return fail('spawn_error:plate') end
        if o.vehicle.color then
            local c = o.vehicle.color
            for _ = 1, 4 do -- cor é cosmética: tenta confirmar, mas não derruba o spawn
                if not exists(veh) then break end
                SetVehicleColours(veh, c.primary, c.secondary)
                if wait_until(function()
                    if not exists(veh) then return true end
                    local p1, p2 = GetVehicleColours(veh)
                    return p1 == c.primary and p2 == c.secondary
                end, 500, o.alive) then break end
            end
        end
        if not exists(veh) then return fail('spawn_error:vehicle') end
        tag(veh, o)
        local cond = o.vehicle.condition or {}
        local fuel = M.clamp_fuel(cond.fuel_pct) or 60.0
        Entity(veh).state:set('fuel', fuel, true)
        -- motor/lataria: não há setter no servidor; o cliente dono aplica min(atual, alvo)
        -- (idempotente e nunca conserta dano, mesmo reaplicado a cada migração de posse)
        if cond.engine_health or cond.body_health then
            Entity(veh).state:set('lw:condition', { engine = cond.engine_health, body = cond.body_health }, true)
        end
        pcall(function() exports.qbx_core:CreateSessionId(veh) end)
        -- tranca explícita: evita o sorteio do qbx_vehiclekeys no cliente; destranca para a viagem
        M.set_locked(veh, false)
    end

    -- 2. ped (RPC: só roda com cliente com o ponto no escopo) — 3 s
    h.ped = CreatePed(PED_TYPE_CIVMALE, joaat(o.ped_model), x, y, z + 1.0, hd, true, true)
    local ped, veh = h.ped, h.veh
    -- bucket aplicado assim que o ped existe e CONFIRMADO dentro da mesma espera (não no tick seguinte)
    local ok = wait_until(function() return in_bucket(ped, o.bucket) end, 3000, o.alive)
    if not o.alive() then return fail('cancelled') end
    if not ok or not exists(ped) then return fail('spawn_error:ped') end
    SetEntityOrphanMode(ped, 2)
    tag(ped, o)

    if o.vehicle then
        -- 3. banco do motorista: RPC com 1 nova tentativa; depois alternativa via state bag
        --    aplicada pelo cliente dono do ped (client/physical/main.lua, 'lw:seat').
        -- Ped ou carro apagados por outro recurso no meio (ex.: qbx_entitiesblacklist apaga modelos
        -- da lista dele em serverEntityCreated) viram spawn_error, não erro Lua em native de entidade
        -- inválida (bug da patrulha, 04/12: o s_m_y_cop_01 está na lista do qbx).
        local function lost()
            if not exists(ped) then return 'spawn_error:ped' end
            if not exists(veh) then return 'spawn_error:vehicle' end
            return nil
        end
        local seated = function() return lost() == nil and GetPedInVehicleSeat(veh, -1) == ped end
        local done = false
        for _ = 1, 2 do
            if lost() then return fail(lost()) end
            SetPedIntoVehicle(ped, veh, -1)
            if wait_until(seated, 3000, o.alive) then done = true break end
            if not o.alive() then return fail('cancelled') end
        end
        if not done then
            if lost() then return fail(lost()) end
            Entity(ped).state:set('lw:seat', { veh = NetworkGetNetworkIdFromEntity(veh), seat = -1 }, true)
            done = wait_until(seated, 3000, o.alive)
            if not o.alive() then return fail('cancelled') end
        end
        if lost() then return fail(lost()) end
        if not done then return fail('spawn_error:seat') end
        Entity(ped).state:set('lw:seat', nil, true)

        -- 4. ocupantes (comboio do governador, fase B): sentados desde o nascimento, nunca a pé
        for _, c in ipairs(o.crew or {}) do
            local cp = CreatePed(PED_TYPE_CIVMALE, joaat(c.ped_model), x, y, z + 1.0, hd, true, true)
            h.crew[#h.crew + 1] = { citizen_id = c.citizen_id, ped = cp, seat = c.seat }
            if not wait_until(function() return in_bucket(cp, o.bucket) end, 3000, o.alive) then
                if not o.alive() then return fail('cancelled') end
                return fail('spawn_error:crew')
            end
            SetEntityOrphanMode(cp, 2)
            tag(cp, o) -- marca do dono do carro (a limpeza do start acha pelo crew_nets do registro)
            Entity(cp).state:set('lw:crew', c.citizen_id, true)
            local serr = seat_ped(cp, veh, c.seat, o.alive)
            if serr then return fail(serr == 'cancelled' and serr or (serr == 'spawn_error:ped' and 'spawn_error:crew' or serr)) end
            -- perfil do NPC da ponte (não reage, não é arrastado, fica no banco), aplicado por qualquer dono
            M.set_drive(cp, veh, { op = 'hold' }, 1)
        end
    elseif o.board then
        -- ped sem carro, sentado no carro de outro NPC (o segurança no banco do passageiro do oficial)
        local serr = seat_ped(ped, o.board.veh, o.board.seat, o.alive)
        if serr then return fail(serr) end
    end
    if not exists(ped) then return fail('spawn_error:ped') end
    return { ped = ped, veh = exists(veh) and veh or nil, crew = h.crew }
end

---Cria veículo (+ ped no banco do motorista) em etapas confirmadas (ADR 0002 §3.1).
---Precisa rodar numa thread. Em qualquer falha apaga o que já criou — inclusive quando uma etapa
---lança erro Lua: apaga o parcial e repassa o erro (o orquestrador responde bridge_internal_error
---com o texto em data.error), para não deixar carro sem dono no mundo.
---@param o { citizen_id: string, task_id: string, command_id: string, ped_model: string, vehicle?: table, vehicle_type?: string, crew?: table[], board?: { veh: integer, seat: integer }, coords: table, heading: number, bucket: integer, alive: fun(): boolean }
---@return table? ents { ped, veh?, crew }, string? err 'spawn_error:<vehicle|plate|ped|seat|crew>' | 'cancelled'
function M.create(o)
    local h = { ped = 0, veh = 0, crew = {} }
    local ok, ents, err = pcall(create_steps, o, h)
    if not ok then
        pcall(M.delete, h.ped, h.veh, h.crew)
        error(ents, 0)
    end
    return ents, err
end

---Tranca/destranca pelo qbx_vehiclekeys (não vale para modelos noLock/shared da config dele).
function M.set_locked(veh, locked)
    if not exists(veh) or GetResourceState('qbx_vehiclekeys') ~= 'started' then return end
    pcall(function() exports.qbx_vehiclekeys:SetLockState(veh, locked and 'lock' or 'unlock') end)
end

---Jogadores dentro do veículo: { [src] = seat }.
---@param veh integer
---@param player_peds table<integer, integer> ped -> src
function M.occupants(veh, player_peds)
    local out = {}
    if not exists(veh) then return out end
    for seat = -1, 6 do
        local p = GetPedInVehicleSeat(veh, seat)
        if p and p ~= 0 and player_peds[p] then out[player_peds[p]] = seat end
    end
    return out
end
---Placa do GTA (o jogo completa com espaços até 8) bate com a pedida?
function M.plate_matches(actual, wanted)
    if type(actual) ~= 'string' then return false end
    return actual:upper():gsub('^%s+', ''):gsub('%s+$', '') == wanted:upper():gsub('^%s+', ''):gsub('%s+$', '')
end

---Combustível em % finito entre 0 e 100 (o state bag 'fuel' pode ser escrito por cliente).
---@return number?
function M.clamp_fuel(v)
    v = tonumber(v)
    if not v or v ~= v or v == math.huge or v == -math.huge then return nil end
    if v < 0 then return 0.0 end
    if v > 100 then return 100.0 end
    return v + 0.0
end

---Estado físico atual (getters de servidor funcionam com qualquer dono).
function M.snapshot(ped, veh)
    local main = exists(veh) and veh or (exists(ped) and ped or nil)
    if not main then return nil end
    local c = GetEntityCoords(main)
    local s = {
        coords = { x = c.x, y = c.y, z = c.z },
        heading = GetEntityHeading(main),
        speed = GetEntitySpeed(main),
    }
    if exists(veh) then
        s.vehicle_condition = {
            fuel_pct = M.clamp_fuel(Entity(veh).state.fuel),
            engine_health = GetVehicleEngineHealth(veh),
            body_health = GetVehicleBodyHealth(veh),
        }
    end
    return s
end


---Publica a intenção de direção no state bag do ped (aplicada pelo cliente dono).
---@param ped integer
---@param veh integer?
---@param intent table { op, x?, y?, z?, speed?, flags?, stop_range?, ability?, aggressiveness? }
---@param rev integer
function M.set_drive(ped, veh, intent, rev)
    if not exists(ped) then return end
    intent.rev = rev
    -- intent.veh já dado (net id): o carro de outro NPC (o segurança do banco do passageiro do oficial)
    if intent.veh == nil then intent.veh = exists(veh) and NetworkGetNetworkIdFromEntity(veh) or nil end
    Entity(ped).state:set('lw:drive', intent, true)
end

---Entidades marcadas com lw:citizen_id (candidatas à limpeza no start), com o net id de cada uma.
---A marca pode ter sido escrita por um cliente: quem decide apagar é Registry.cleanup_plan,
---comparando citizen_id E net id com o registro do servidor.
---@return { ent: integer, cid: string, net: integer }[]
function M.scan_tagged()
    local out = {}
    local function visit(list)
        for _, e in ipairs(list) do
            local cid = Entity(e).state['lw:citizen_id']
            if type(cid) == 'string' then
                out[#out + 1] = { ent = e, cid = cid, net = NetworkGetNetworkIdFromEntity(e) }
            end
        end
    end
    visit(GetAllVehicles())
    visit(GetAllPeds())
    return out
end

return M
