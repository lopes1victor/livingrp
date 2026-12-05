-- lw_bridge (cliente): cenas da história (capacidade story; prólogo "A Posse", roteiro v1 §4).
-- O servidor manda a cena já validada e preparada (server/story.lua); o cliente confirma na hora e roda as
-- operações em ordem, uma cena por vez. Cena velha da mesma tentativa (seq menor) é descartada; o passo
-- seguinte espera a cena que está rodando terminar, e só outra tentativa ou uma cena cut (pulo do admin,
-- retomada) a interrompe (modules/story/actors.lua, Queue). A cena que chega ao fim avisa o servidor
-- (lw_bridge:story:done -> story.signal scene_done): o motor espera por ele para avançar pela posição.
--  * fade: tela escura/clara; teleport: leva o jogador (fora do carro) e espera o chão carregar;
--  * outfit: veste os componentes pelo illenium-appearance (exports) e tira máscara, mochila, colete,
--    decalques e chapéu. backup: antes, guarda a roupa atual como outfit "Roupa anterior" e avisa; persist:
--    grava a aparência pelo evento do próprio illenium. Sem illenium, SetPedComponentVariation (não salva);
--  * actors: peds de cena LOCAIS (não vão para a rede), no chão achado perto do ponto; nascem com a tela
--    escura ou, sem ela, perto o bastante para ter chão e fora da vista; o que não pôde nascer na hora
--    nasce em segundo plano (a cena não espera). A vaia (boo, protest) grita de tempos em tempos;
--  * set_piece: cenário montado (posto sem combustível, obra parada, van da rádio) num ponto ou à frente
--    do jogador na beira da estrada, com uma fala opcional quando ele passa perto;
--  * ambient: menos pedestres e carros comuns durante a cena, pelo export SetDensity do qbx_density
--    quando ele roda (senão um laço próprio; nunca os dois), e limpa a área da praça apagando só o que é do
--    ambiente do GTA (nunca o carro do Carlos, a escolta, os peds de cena nem um carro com jogador);
--  * clear: apaga os peds de cena já (now) ou quando o jogador não os vê (when_hidden);
--  * line: legenda e boca pela fila da conversa presencial (client/talk.lua, evento local);
--  * walk: o ped de cena anda até um ponto; objective: texto na tela e rota no mapa; prompt: menu do
--    ox_lib com as opções, a escolha vai ao servidor; wait: pausa.
-- Antes da primeira operação, espera a criação do personagem terminar (apartamento e illenium) e a tela
-- ficar livre de NUI por alguns segundos seguidos (Gate).
local Scene = require 'modules.story.actors'

local SPAWN_GIVE_UP_MS = 60000

local actors = {} -- id -> ped
local held = {} -- id -> objeto na mão do ped (placa da vaia)
local jeering = {} -- id -> próximo grito (ms)
local hiding = {} -- id -> true (some quando ninguém vê)
local pieces = {} -- id -> { entities = {}, origin = vec, done = bool }
local ambient = { peds = 1.0, vehicles = 1.0 }
local queue = Scene.Queue.new()
local gate = Scene.Gate.new()
local running = false
local objective = { blip = nil, shown = false }

local function delete_entity(e)
    if e and DoesEntityExist(e) then
        SetEntityAsMissionEntity(e, true, true)
        DeleteEntity(e)
    end
end

local function delete_piece(id)
    local p = pieces[id]
    pieces[id] = nil
    hiding[id] = nil
    if not p then return end
    p.cancelled = true
    for _, e in ipairs(p.entities) do delete_entity(e) end
end

local function delete_ped(id)
    if pieces[id] then return delete_piece(id) end
    local ped = actors[id]
    actors[id] = nil
    hiding[id] = nil
    jeering[id] = nil
    delete_entity(held[id])
    held[id] = nil
    if ped and DoesEntityExist(ped) then
        SetEntityAsMissionEntity(ped, true, true)
        DeletePed(ped)
    end
end

-- Chão perto do ponto (a coordenada do lugar é aproximada): o ped não flutua nem afunda.
local function ground_z(c)
    RequestCollisionAtCoord(c.x, c.y, c.z)
    local found, z = GetGroundZFor_3dCoord(c.x, c.y, c.z + 2.0, false)
    return Scene.spawn_z(found, z, c.z)
end

local function play_anim(ped, id, anim)
    local a = Scene.anim_for(anim, id)
    if type(a) == 'string' then
        TaskStartScenarioInPlace(ped, a, 0, true)
    elseif type(a) == 'table' then
        lib.requestAnimDict(a.dict, 5000)
        TaskPlayAnim(ped, a.dict, a.clip, 8.0, -8.0, -1, 1, 0.0, false, false, false)
        if a.prop then
            local m = joaat(a.prop.model)
            if IsModelInCdimage(m) then
                lib.requestModel(m, 5000)
                local c = GetEntityCoords(ped)
                local obj = CreateObject(m, c.x, c.y, c.z, false, false, false)
                SetModelAsNoLongerNeeded(m)
                AttachEntityToEntity(obj, ped, GetPedBoneIndex(ped, a.prop.bone), a.prop.pos[1], a.prop.pos[2], a.prop.pos[3],
                    a.prop.rot[1], a.prop.rot[2], a.prop.rot[3], true, true, false, true, 1, true)
                held[id] = obj
            end
        end
        if a.jeer then jeering[id] = GetGameTimer() + math.random(Scene.JEER_MIN_MS, Scene.JEER_MAX_MS) end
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
    local ped = CreatePed(4, model, a.coords.x, a.coords.y, ground_z(a.coords), a.heading, false, true)
    SetModelAsNoLongerNeeded(model)
    if not ped or ped == 0 then return end
    SetEntityAsMissionEntity(ped, true, true)
    SetBlockingOfNonTemporaryEvents(ped, true)
    SetPedFleeAttributes(ped, 0, false)
    SetPedCanRagdoll(ped, false)
    SetEntityInvincible(ped, true)
    SetPedKeepTask(ped, true)
    actors[a.id] = ped
    play_anim(ped, a.id, a.anim)
end

-- Uma passada: cria os que podem nascer agora; devolve os que ficaram.
local function spawn_pass(pending)
    local faded = IsScreenFadedOut()
    for i = #pending, 1, -1 do
        local a = pending[i]
        local visible = IsSphereVisible(a.coords.x, a.coords.y, a.coords.z, 1.0)
        if Scene.may_spawn(faded, visible, dist_to_player(a.coords)) then
            spawn_actor(a)
            table.remove(pending, i)
        end
    end
    return pending
end

-- Peds de cena: com a tela escura, todos já; os que não puderam nascer (longe, na tela) nascem em segundo
-- plano quando der (até SPAWN_GIVE_UP_MS), sem segurar a cena.
local function spawn_actors(list)
    local pending = {}
    for _, a in ipairs(list) do pending[#pending + 1] = a end
    if #spawn_pass(pending) == 0 then return end
    CreateThread(function()
        local started = GetGameTimer()
        while #pending > 0 and GetGameTimer() - started < SPAWN_GIVE_UP_MS do
            Wait(250)
            spawn_pass(pending)
        end
    end)
end

-- A vaia grita de tempos em tempos, só perto do jogador (a fala ambiente do GTA, gritada).
CreateThread(function()
    while true do
        local now, me = GetGameTimer(), GetEntityCoords(PlayerPedId())
        for id, at in pairs(jeering) do
            local ped = actors[id]
            if not ped or not DoesEntityExist(ped) then
                jeering[id] = nil
            elseif now >= at then
                if #(GetEntityCoords(ped) - me) <= Scene.JEER_RANGE_M then
                    PlayPedAmbientSpeechNative(ped, Scene.JEERS[math.random(#Scene.JEERS)], 'SPEECH_PARAMS_FORCE_SHOUTED')
                end
                jeering[id] = now + math.random(Scene.JEER_MIN_MS, Scene.JEER_MAX_MS)
            end
        end
        Wait(next(jeering) and 500 or 2000)
    end
end)

-- ---------------------------------------------------------------------------
-- Cenários montados (set_piece)
-- ---------------------------------------------------------------------------
local PIECE_GIVE_UP_MS = 180000
local PIECE_BUILD_M = 200.0
local PIECE_PEDS_M = 110.0
local PIECE_SAY_M = 40.0

-- Ponto da beira da estrada à frente do jogador (ou do carro dele) e o heading do cenário.
local function ahead_of_player(meters)
    local ped = PlayerPedId()
    local veh = GetVehiclePedIsIn(ped, false)
    local e = veh ~= 0 and veh or ped
    local c, h = GetEntityCoords(e), GetEntityHeading(e)
    local r = math.rad(h)
    local x, y = c.x - math.sin(r) * meters, c.y + math.cos(r) * meters
    local ok, node, node_h = GetClosestVehicleNodeWithHeading(x, y, c.z, 1, 3.0, 0)
    if not ok then return vector3(x, y, c.z), h end
    return node, Scene.road_heading(node_h, h)
end

local function spawn_static(kind, p)
    local m = joaat(p.model)
    if not IsModelInCdimage(m) then return nil end
    lib.requestModel(m, 10000)
    local e
    if kind == 'vehicle' then
        e = CreateVehicle(m, p.coords.x, p.coords.y, p.coords.z, p.heading, false, false)
        if e ~= 0 then
            SetVehicleOnGroundProperly(e)
            SetVehicleDoorsLocked(e, 2)
            SetVehicleEngineOn(e, false, true, true)
            SetEntityInvincible(e, true)
        end
    else
        e = CreateObject(m, p.coords.x, p.coords.y, p.coords.z, false, false, false)
        if e ~= 0 then
            SetEntityHeading(e, p.heading)
            PlaceObjectOnGroundProperly(e)
        end
    end
    SetModelAsNoLongerNeeded(m)
    if not e or e == 0 then return nil end
    FreezeEntityPosition(e, true)
    return e
end

local function spawn_piece_ped(p)
    local m = joaat(p.model)
    if not IsModelInCdimage(m) then return nil end
    lib.requestModel(m, 10000)
    local ped = CreatePed(4, m, p.coords.x, p.coords.y, ground_z(p.coords), p.heading, false, true)
    SetModelAsNoLongerNeeded(m)
    if not ped or ped == 0 then return nil end
    SetEntityAsMissionEntity(ped, true, true)
    SetBlockingOfNonTemporaryEvents(ped, true)
    SetEntityInvincible(ped, true)
    SetPedKeepTask(ped, true)
    if p.scenario then TaskStartScenarioInPlace(ped, p.scenario, 0, true) end
    return ped
end

-- Monta o cenário em segundo plano: objetos e carros quando o ponto está a até PIECE_BUILD_M e fora da
-- vista (ou já longe), peds a até PIECE_PEDS_M (com chão), e a fala quando o jogador passa perto.
local function set_piece(op, say_line)
    if pieces[op.id] then delete_piece(op.id) end
    local origin, h
    if op.coords then
        origin, h = vector3(op.coords.x, op.coords.y, op.coords.z), op.heading
    else
        origin, h = ahead_of_player(op.ahead_m)
    end
    local layout = Scene.kit_layout(op.kit, { x = origin.x, y = origin.y, z = origin.z }, h)
    if not layout then return end
    local piece = { entities = {}, origin = origin }
    pieces[op.id] = piece
    CreateThread(function()
        local started = GetGameTimer()
        local built, peds, said = false, false, op.say == nil
        while not piece.cancelled and GetGameTimer() - started < PIECE_GIVE_UP_MS and not (built and peds and said) do
            local d = #(GetEntityCoords(PlayerPedId()) - origin)
            if not built and d <= PIECE_BUILD_M and (IsScreenFadedOut() or not IsSphereVisible(origin.x, origin.y, origin.z, 8.0) or d >= 120.0) then
                for _, p in ipairs(layout) do
                    if p.kind ~= 'ped' then piece.entities[#piece.entities + 1] = spawn_static(p.kind, p) end
                end
                built = true
            end
            if not peds and d <= PIECE_PEDS_M then
                for _, p in ipairs(layout) do
                    if p.kind == 'ped' then piece.entities[#piece.entities + 1] = spawn_piece_ped(p) end
                end
                peds = true
            end
            if not said and d <= PIECE_SAY_M then
                say_line(op.say)
                said = true
            end
            Wait(250)
        end
    end)
end

-- Densidade do ambiente: pelo qbx_density (export) quando ele roda; senão, os multiplicadores valem a
-- cada quadro num laço próprio enquanto a cena pede menos gente.
local ambient_running = false
local ambient_loop = false

local function density_io()
    return {
        state = GetResourceState('qbx_density'),
        base = Scene.density_base(GetConvar('lw_ambient_density_base', tostring(Scene.DENSITY_BASE_DEFAULT))),
        set = function(k, v) pcall(function() exports.qbx_density:SetDensity(k, v) end) end,
    }
end

-- Sem jogador e sem ped fora do ambiente em algum banco (o motorista do carro oficial, os seguranças).
local function seats_keep(veh)
    for seat = -1, GetVehicleMaxNumberOfPassengers(veh) - 1 do
        local p = GetPedInVehicleSeat(veh, seat)
        if p ~= 0 and (IsPedAPlayer(p) or not Scene.CLEAR_POP_TYPES[GetEntityPopulationType(p)]) then return true end
    end
    return false
end

local function clear_ambient_area(clear_op)
    local c = vector3(clear_op.coords.x, clear_op.coords.y, clear_op.coords.z)
    local r = clear_op.radius_m + 0.0
    for _, veh in ipairs(GetGamePool('CVehicle')) do
        local e = { pop = GetEntityPopulationType(veh), dist = #(GetEntityCoords(veh) - c), keep_seat = seats_keep(veh) }
        if Scene.may_clear(e, r) then
            for seat = -1, GetVehicleMaxNumberOfPassengers(veh) - 1 do delete_entity(GetPedInVehicleSeat(veh, seat)) end
            delete_entity(veh)
        end
    end
    for _, ped in ipairs(GetGamePool('CPed')) do
        local veh = GetVehiclePedIsIn(ped, false)
        local e = { pop = GetEntityPopulationType(ped), dist = #(GetEntityCoords(ped) - c), player = IsPedAPlayer(ped), keep_seat = veh ~= 0 and seats_keep(veh) }
        if Scene.may_clear(e, r) then delete_entity(ped) end
    end
end

local function set_ambient(op)
    ambient.peds, ambient.vehicles = op.peds, op.vehicles
    if op.clear then clear_ambient_area(op.clear) end
    if Scene.apply_density(ambient, density_io()) == 'qbx' then
        ambient_loop = false
        return
    end
    ambient_loop = true
    if ambient_running or not Scene.ambient_active(ambient) then return end
    ambient_running = true
    CreateThread(function()
        while ambient_loop and Scene.ambient_active(ambient) do
            SetPedDensityMultiplierThisFrame(ambient.peds)
            SetScenarioPedDensityMultiplierThisFrame(ambient.peds, ambient.peds)
            SetVehicleDensityMultiplierThisFrame(ambient.vehicles)
            SetRandomVehicleDensityMultiplierThisFrame(ambient.vehicles)
            SetParkedVehicleDensityMultiplierThisFrame(ambient.vehicles)
            Wait(0)
        end
        ambient_running = false
    end)
end

local function clear(op)
    local ids = op.ids
    if not ids then
        ids = {}
        for id in pairs(actors) do ids[#ids + 1] = id end
        for id in pairs(pieces) do ids[#ids + 1] = id end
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
            local piece = pieces[id]
            if piece then
                local o = piece.origin
                if Scene.may_despawn(IsSphereVisible(o.x, o.y, o.z, 8.0), #(o - GetEntityCoords(PlayerPedId()))) then delete_piece(id) end
            elseif not ped or not DoesEntityExist(ped) then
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

local function clear_props(ped)
    for _, p in ipairs(Scene.CLEAR_PROPS) do ClearPedProp(ped, p) end
end

-- Guarda a roupa atual como outfit do illenium ("Roupa anterior"), se ela não for já a da cena.
local function backup_outfit(ill, ped, comps)
    local okC, current = pcall(function() return ill:getPedComponents(ped) end)
    if not okC or Scene.wearing(current, comps) then return end
    local okP, props = pcall(function() return ill:getPedProps(ped) end)
    local okM, model = pcall(function() return ill:getPedModel(ped) end)
    if not okP or not okM or not model then return end
    TriggerServerEvent('illenium-appearance:server:saveOutfit', Scene.BACKUP_NAME, model, current, props)
    lib.notify({
        title = 'Roupa guardada',
        description = ('Sua roupa de antes ficou salva como "%s" no guarda-roupa.'):format(Scene.BACKUP_NAME),
        type = 'inform',
        duration = 8000,
    })
end

local function outfit(op)
    local ped = PlayerPedId()
    local female = GetEntityModel(ped) == joaat('mp_f_freemode_01')
    local comps = op.components and (female and op.components.f or op.components.m)
    if type(comps) ~= 'table' then return end
    local list = Scene.outfit_components(comps)
    if GetResourceState('illenium-appearance') == 'started' then
        local ill = exports['illenium-appearance']
        if op.backup then backup_outfit(ill, ped, comps) end
        local ok = pcall(function() ill:setPedComponents(ped, list) end)
        if ok then
            clear_props(ped)
            if op.persist then
                -- Grava pelo próprio evento do illenium (uma vez por tentativa; na retomada só veste).
                local okA, appearance = pcall(function() return ill:getPedAppearance(ped) end)
                if okA and appearance then TriggerServerEvent('illenium-appearance:server:saveAppearance', appearance) end
            end
            return
        end
    end
    for _, c in ipairs(list) do SetPedComponentVariation(ped, c.component_id, c.drawable, c.texture, 0) end
    clear_props(ped)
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

-- Voz (convar lw_voice_enabled, a mesma de client/voice.lua): as falas da cena vêm do servidor com
-- áudio (lw_bridge:story:line) e a escolha abre também para o microfone (lw_voice:prompt_open).
local voice_on = GetConvarInt('lw_voice_enabled', 0) == 1
-- Último NPC com nome que falou na história: é quem confirma a escolha por voz ("O senhor quer dizer...?").
local speaker = nil
-- A escolha aberta (menu e voz): a primeira resposta (clique ou voz) vale; a outra é ignorada.
local open_prompt = nil

local function prompt(run_id, op)
    local id = ('lw_story_%s'):format(op.prompt_id)
    local current = { run_id = run_id, prompt_id = op.prompt_id, ctx = id, ids = {}, done = false }
    function current.choose(option_id)
        if current.done or not current.ids[option_id] then return end
        current.done = true
        if open_prompt == current then open_prompt = nil end
        TriggerEvent('lw_voice:prompt_close', op.prompt_id)
        TriggerServerEvent('lw_bridge:story:choice', run_id, op.prompt_id, option_id)
    end
    local options, spoken = {}, {}
    for _, opt in ipairs(op.options) do
        current.ids[opt.id] = true
        spoken[#spoken + 1] = { id = opt.id, label = opt.label }
        options[#options + 1] = { title = opt.label, onSelect = function() current.choose(opt.id) end }
    end
    open_prompt = current
    lib.registerContext({ id = id, title = op.title, description = op.text, canClose = false, options = options })
    lib.showContext(id)
    if voice_on and speaker then
        local ped = speaker.ped
        if ped and not DoesEntityExist(ped) then ped = nil end
        TriggerEvent('lw_voice:prompt_open', {
            prompt_id = op.prompt_id,
            run_id = run_id,
            title = op.title,
            options = spoken,
            confirm_by = { name = speaker.name, ped = ped },
        })
    end
end

-- A escolha por voz casada (client/voice.lua): fecha o menu e aplica como o clique.
AddEventHandler('lw_voice:choice', function(c)
    local p = open_prompt
    if type(c) ~= 'table' or not p or c.prompt_id ~= p.prompt_id then return end
    if c.run_id ~= nil and c.run_id ~= p.run_id then return end
    if not p.ids[c.option] then return end
    if lib.getOpenContextMenu() == p.ctx then lib.hideContext(false) end
    p.choose(c.option)
end)

---@param scene table? a cena (com voz, a fala é pedida ao servidor pelo índice dela)
---@param index integer? o índice do op em scene.ops
local function line(op, scene, index)
    local ped = op.actor and actors[op.actor] or nil
    if type(op.name) == 'string' and op.name ~= '' and ped then speaker = { name = op.name, ped = ped, run_id = scene and scene.run_id } end
    if voice_on and scene and index and type(op.text) == 'string' then
        if LwTalkExpect then LwTalkExpect() end
        TriggerServerEvent('lw_bridge:story:line', scene.run_id, scene.seq, index, ped)
        return
    end
    TriggerEvent('lw_bridge:talk:say_local', {
        ped_local = ped,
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
    line = function(scene, op, i) line(op, scene, i) end,
    walk = function(_, op) walk(op) end,
    objective = function(_, op) set_objective(op) end,
    prompt = function(scene, op) prompt(scene.run_id, op) end,
    wait = function(_, op) Wait(op.ms) end,
    -- Até a fila de falas (client/talk.lua) esvaziar, ou max_ms; uma cena mais nova corta a espera.
    wait_lines = function(scene, op)
        local deadline = GetGameTimer() + op.max_ms
        Wait(0)
        while LwTalkIdle and not LwTalkIdle() and GetGameTimer() < deadline and not queue:stale(scene) do
            Wait(200)
        end
    end,
    set_piece = function(scene, op, i)
        set_piece(op, function(say)
            line({ actor = nil, text = say.text, parts = say.parts, speech = say.speech, tone = say.tone }, scene, i)
        end)
    end,
    ambient = function(_, op) set_ambient(op) end,
    -- Fim do prólogo: entra no gabinete pelo fluxo de client/places.lua (recurso opcional; sem ele, nada).
    enter_palace = function() if LwPlacesEnterPalace then LwPlacesEnterPalace() end end,
}

-- Espera a criação do personagem e a tela livre; false se a cena ficou velha enquanto esperava.
local function wait_ready(scene)
    while not gate:ready(GetGameTimer(), IsNuiFocused(), DoesEntityExist(PlayerPedId())) do
        if queue:stale(scene) then return false end
        Wait(250)
    end
    return not queue:stale(scene)
end

local function play(scene)
    if not wait_ready(scene) then return end
    -- Um fade/teleporte de client/places.lua em curso termina antes (dois fades juntos deixam a tela presa).
    local t = GetGameTimer() + 15000
    while LwPlacesBusy and LwPlacesBusy() and GetGameTimer() < t do Wait(100) end
    -- Avisa client/places.lua: enquanto a cena posiciona o jogador, nenhum teleporte de lar por cima dela.
    LocalPlayer.state:set('lwStoryScene', true, false)
    local cut = false
    if speaker and speaker.run_id ~= scene.run_id then speaker = nil end
    for i, op in ipairs(scene.ops) do
        -- Chegou outra tentativa ou uma cena cut: o resto desta cena não vale mais.
        if queue:stale(scene) then
            cut = true
            break
        end
        local f = RUN[op.op]
        if f then
            local ok, err = pcall(f, scene, op, i)
            if not ok then print(('[lw_bridge] cena %s/%s: %s falhou: %s'):format(scene.story, scene.step, op.op, tostring(err))) end
        end
    end
    -- Nenhuma cena deixa a tela escura.
    if IsScreenFadedOut() or IsScreenFadingOut() then DoScreenFadeIn(500) end
    LocalPlayer.state:set('lwStoryScene', false, false)
    if not cut then TriggerServerEvent('lw_bridge:story:done', scene.run_id, scene.seq) end
end

RegisterNetEvent('lw_bridge:story:scene', function(token, scene)
    if type(scene) ~= 'table' or type(scene.ops) ~= 'table' then return end
    TriggerServerEvent('lw_bridge:story:ack', token, true)
    if type(scene.seq) ~= 'number' or not queue:push(scene) then return end
    if running then return end
    running = true
    CreateThread(function()
        local s = queue:pop()
        while s do
            play(s)
            s = queue:pop()
        end
        running = false
    end)
end)

-- Criação do personagem: começa na escolha do apartamento (qbx_properties) ou na tela do illenium e
-- termina quando o illenium devolve o routing bucket (o servidor avisa: server/story.lua).
local function creating(on) gate:creating(on, GetGameTimer()) end
RegisterNetEvent('apartments:client:setupSpawnUI', function() creating(true) end)
RegisterNetEvent('qb-clothes:client:CreateFirstCharacter', function() creating(true) end)
RegisterNetEvent('lw_bridge:story:creating', function(on) creating(on == true) end)

-- O state bag é do jogador e sobrevive ao restart do recurso: quem sobe zera o que a cena anterior deixou.
LocalPlayer.state:set('lwStoryScene', false, false)

AddEventHandler('onResourceStop', function(name)
    if name ~= GetCurrentResourceName() then return end
    LocalPlayer.state:set('lwStoryScene', false, false)
    for id in pairs(actors) do delete_ped(id) end
    for id in pairs(pieces) do delete_piece(id) end
    ambient.peds, ambient.vehicles = 1.0, 1.0
    ambient_loop = false
    Scene.apply_density(ambient, density_io())
    if objective.blip and DoesBlipExist(objective.blip) then RemoveBlip(objective.blip) end
    if objective.shown then lib.hideTextUI() end
end)
