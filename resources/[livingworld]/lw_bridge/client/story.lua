-- lw_bridge (cliente): cenas da história (capacidade story; prólogo "A Posse", roteiro v1 §4).
-- O servidor manda a cena já validada e preparada (server/story.lua); o cliente confirma na hora e roda as
-- operações em ordem, uma cena por vez:
--  * fade: tela escura/clara; teleport: leva o jogador (fora do carro) e espera o chão carregar;
--  * outfit: veste os componentes pelo illenium-appearance (exports) e salva a aparência pelo evento do
--    próprio illenium; sem ele, SetPedComponentVariation (não salva);
--  * actors: peds de cena LOCAIS (não vão para a rede); nascem só com a tela escura ou fora da vista;
--  * clear: apaga os peds de cena já (now) ou quando o jogador não os vê (when_hidden);
--  * line: legenda e boca pela fila da conversa presencial (client/talk.lua, evento local);
--  * walk: o ped de cena anda até um ponto; objective: texto na tela e rota no mapa; prompt: menu do
--    ox_lib com as opções, a escolha vai ao servidor; wait: pausa.
-- Antes da primeira operação, espera qualquer tela de NUI fechar (criação de personagem, roupa).
local Scene = require 'modules.story.actors'

local SPAWN_GIVE_UP_MS = 60000
local NUI_WAIT_MAX_MS = 180000

local actors = {} -- id -> ped
local hiding = {} -- id -> true (some quando ninguém vê)
local queue = {}
local running = false
local objective = { blip = nil, shown = false }

local function delete_ped(id)
    local ped = actors[id]
    actors[id] = nil
    hiding[id] = nil
    if ped and DoesEntityExist(ped) then
        SetEntityAsMissionEntity(ped, true, true)
        DeletePed(ped)
    end
end

local function dist_to_player(c)
    local p = GetEntityCoords(PlayerPedId())
    return #(vector3(c.x, c.y, c.z) - p)
end

local function spawn_actor(a)
    if actors[a.id] then delete_ped(a.id) end
    local model = joaat(a.model)
    if not IsModelInCdimage(model) then return end
    lib.requestModel(model, 10000)
    local ped = CreatePed(4, model, a.coords.x, a.coords.y, a.coords.z - 1.0, a.heading, false, true)
    SetModelAsNoLongerNeeded(model)
    if not ped or ped == 0 then return end
    SetEntityAsMissionEntity(ped, true, true)
    SetBlockingOfNonTemporaryEvents(ped, true)
    SetPedFleeAttributes(ped, 0, false)
    SetPedCanRagdoll(ped, false)
    SetEntityInvincible(ped, true)
    SetPedKeepTask(ped, true)
    local scenario = Scene.ANIMS[a.anim or 'idle']
    if scenario then TaskStartScenarioInPlace(ped, scenario, 0, true) end
    actors[a.id] = ped
end

-- Peds de cena nascem fora da vista: com a tela escura, todos já; senão, cada um quando o ponto dele sai
-- da tela (até SPAWN_GIVE_UP_MS; depois disso, desiste daquele ped).
local function spawn_actors(list)
    local pending = {}
    for _, a in ipairs(list) do pending[#pending + 1] = a end
    local started = GetGameTimer()
    while #pending > 0 and GetGameTimer() - started < SPAWN_GIVE_UP_MS do
        local faded = IsScreenFadedOut()
        for i = #pending, 1, -1 do
            local a = pending[i]
            local visible = IsSphereVisible(a.coords.x, a.coords.y, a.coords.z, 1.0)
            if Scene.may_spawn(faded, visible, dist_to_player(a.coords)) then
                spawn_actor(a)
                table.remove(pending, i)
            end
        end
        if #pending > 0 then Wait(250) end
    end
end

local function clear(op)
    local ids = op.ids
    if not ids then
        ids = {}
        for id in pairs(actors) do ids[#ids + 1] = id end
    end
    for _, id in ipairs(ids) do
        if op.mode == 'now' then delete_ped(id) else hiding[id] = true end
    end
end

-- Apaga os peds marcados quando o jogador não os vê.
CreateThread(function()
    while true do
        local any = false
        for id in pairs(hiding) do
            any = true
            local ped = actors[id]
            if not ped or not DoesEntityExist(ped) then
                actors[id], hiding[id] = nil, nil
            elseif Scene.may_despawn(IsEntityOnScreen(ped), #(GetEntityCoords(ped) - GetEntityCoords(PlayerPedId()))) then
                delete_ped(id)
            end
        end
        Wait(any and 500 or 2000)
    end
end)

local function wait_fade(out, ms)
    local limit = GetGameTimer() + ms + 2000
    while GetGameTimer() < limit do
        if out and IsScreenFadedOut() then return end
        if not out and IsScreenFadedIn() then return end
        Wait(50)
    end
end

local function teleport(op)
    local ped = PlayerPedId()
    if IsPedInAnyVehicle(ped, false) then
        TaskLeaveVehicle(ped, GetVehiclePedIsIn(ped, false), 16)
        Wait(300)
    end
    local c = op.coords
    RequestCollisionAtCoord(c.x, c.y, c.z)
    SetEntityCoordsNoOffset(ped, c.x, c.y, c.z, false, false, false)
    SetEntityHeading(ped, op.heading)
    local limit = GetGameTimer() + 5000
    while not HasCollisionLoadedAroundEntity(ped) and GetGameTimer() < limit do
        RequestCollisionAtCoord(c.x, c.y, c.z)
        Wait(50)
    end
end

local function outfit(op)
    local ped = PlayerPedId()
    local female = GetEntityModel(ped) == joaat('mp_f_freemode_01')
    local comps = op.components and (female and op.components.f or op.components.m)
    if type(comps) ~= 'table' then return end
    if GetResourceState('illenium-appearance') == 'started' then
        local list = {}
        for _, c in ipairs(comps) do list[#list + 1] = { component_id = c[1], drawable = c[2], texture = c[3] } end
        local ok = pcall(function() exports['illenium-appearance']:setPedComponents(ped, list) end)
        if ok then
            local okA, appearance = pcall(function() return exports['illenium-appearance']:getPedAppearance(ped) end)
            -- Salva pelo próprio evento do illenium: a roupa fica no personagem.
            if okA and appearance then TriggerServerEvent('illenium-appearance:server:saveAppearance', appearance) end
            return
        end
    end
    for _, c in ipairs(comps) do SetPedComponentVariation(ped, c[1], c[2], c[3], 0) end
end

local function set_objective(op)
    if objective.blip and DoesBlipExist(objective.blip) then RemoveBlip(objective.blip) end
    objective.blip = nil
    if objective.shown then lib.hideTextUI() end
    objective.shown = false
    if not op.text then return end
    lib.showTextUI(op.text, { position = 'top-center' })
    objective.shown = true
    if op.coords then
        local b = AddBlipForCoord(op.coords.x, op.coords.y, op.coords.z)
        SetBlipSprite(b, 1)
        SetBlipColour(b, 5)
        SetBlipRoute(b, true)
        SetBlipRouteColour(b, 5)
        objective.blip = b
    end
end

local function walk(op)
    local ped = actors[op.actor]
    if not ped or not DoesEntityExist(ped) then return end
    ClearPedTasks(ped)
    TaskGoStraightToCoord(ped, op.coords.x, op.coords.y, op.coords.z, 1.0, -1, 0.0, 0.5)
end

local function prompt(run_id, op)
    local id = ('lw_story_%s'):format(op.prompt_id)
    local options = {}
    for _, opt in ipairs(op.options) do
        options[#options + 1] = {
            title = opt.label,
            onSelect = function() TriggerServerEvent('lw_bridge:story:choice', run_id, op.prompt_id, opt.id) end,
        }
    end
    lib.registerContext({ id = id, title = op.title, description = op.text, canClose = false, options = options })
    lib.showContext(id)
end

local function line(op)
    TriggerEvent('lw_bridge:talk:say_local', {
        ped_local = op.actor and actors[op.actor] or nil,
        parts = op.parts,
        speech = op.speech,
        tone = op.tone,
    })
end

local RUN = {
    fade = function(_, op)
        if op.dir == 'out' then
            DoScreenFadeOut(op.ms)
            wait_fade(true, op.ms)
        else
            DoScreenFadeIn(op.ms)
            wait_fade(false, op.ms)
        end
    end,
    teleport = function(_, op) teleport(op) end,
    outfit = function(_, op) outfit(op) end,
    actors = function(_, op) spawn_actors(op.actors) end,
    clear = function(_, op) clear(op) end,
    line = function(_, op) line(op) end,
    walk = function(_, op) walk(op) end,
    objective = function(_, op) set_objective(op) end,
    prompt = function(scene, op) prompt(scene.run_id, op) end,
    wait = function(_, op) Wait(op.ms) end,
}

local function wait_ready()
    local limit = GetGameTimer() + NUI_WAIT_MAX_MS
    while (IsNuiFocused() or not DoesEntityExist(PlayerPedId())) and GetGameTimer() < limit do Wait(250) end
end

local function play(scene)
    wait_ready()
    for _, op in ipairs(scene.ops) do
        local f = RUN[op.op]
        if f then
            local ok, err = pcall(f, scene, op)
            if not ok then print(('[lw_bridge] cena %s/%s: %s falhou: %s'):format(scene.story, scene.step, op.op, tostring(err))) end
        end
    end
    -- Nenhuma cena deixa a tela escura.
    if IsScreenFadedOut() or IsScreenFadingOut() then DoScreenFadeIn(500) end
end

RegisterNetEvent('lw_bridge:story:scene', function(token, scene)
    if type(scene) ~= 'table' or type(scene.ops) ~= 'table' then return end
    TriggerServerEvent('lw_bridge:story:ack', token, true)
    queue[#queue + 1] = scene
    if running then return end
    running = true
    CreateThread(function()
        while #queue > 0 do
            local s = table.remove(queue, 1)
            play(s)
        end
        running = false
    end)
end)

AddEventHandler('onResourceStop', function(name)
    if name ~= GetCurrentResourceName() then return end
    for id in pairs(actors) do delete_ped(id) end
    if objective.blip and DoesBlipExist(objective.blip) then RemoveBlip(objective.blip) end
    if objective.shown then lib.hideTextUI() end
end)
