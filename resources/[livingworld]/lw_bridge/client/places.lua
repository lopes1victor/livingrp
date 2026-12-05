-- lw_bridge (cliente): locais do governo. Residência oficial (interior por IPL/entity sets do bob74_ipl,
-- seguranças em postos fixos e viatura da PM na porta, materializados por proximidade) e palácio
-- (entrada pela fachada da prefeitura, gabinete num escritório executivo, equipe trabalhando).
-- Só com `setr lw_places_enabled 1`. A lógica de escolha fica em modules/places/ (testada com busted);
-- aqui só natives. Os peds e a viatura são LOCAIS do cliente do governador (não rede): ninguém mais os
-- vê e não sobra entidade quando ele sai. Decisões do motor/Qbox vêm do servidor (server/places.lua).
-- Interações com ox_target (só por export), com texto [E] se o recurso não existir.
if GetConvarInt('lw_places_enabled', 0) ~= 1 then return end

local Config = require 'modules.places.config'
local Home = require 'modules.places.home'
local Materializer = require 'modules.places.materialize'

local LOS_FLAGS = 1 | 16 | 256 -- mundo + objetos + vegetação
local TICK_MS = 1000

local state = { governor = false, guards = {} }
local residence = nil        -- entrada de Config.RESIDENCES escolhida pelo build
local facade, office = nil, nil
local entities = {}          -- [post_id] = { ped?, veh? }
local office_staff = {}      -- peds da equipe do gabinete (só existem com o governador lá dentro)
local in_palace = false
local busy = false           -- fade/teleporte em curso
local residence_styled = false
local zones = {}
local mat = Materializer.new()
local step_posts -- definida mais abaixo (fade_move chama com a tela apagada)

local function log(msg) print(('[lw_bridge:places] %s'):format(msg)) end
local function notify(desc, kind) lib.notify({ title = 'Governo', description = desc, type = kind or 'inform' }) end
local function vec(p) return vec3(p.x + 0.0, p.y + 0.0, p.z + 0.0) end

---------------------------------------------------------------------------
-- bob74_ipl (só por export; recurso de terceiros, nada é editado)
---------------------------------------------------------------------------
local function bob(export_name)
    if GetResourceState('bob74_ipl') ~= 'started' then return nil end
    local ok, obj = pcall(function() return exports['bob74_ipl'][export_name](exports['bob74_ipl']) end)
    if ok and type(obj) == 'table' then return obj end
    return nil
end

local function apply_residence_style()
    if residence_styled or not residence then return end
    local ok = pcall(function()
        if residence.key == 'richman' then
            local o = bob('GetMansion2')
            if not o then error('bob74_ipl sem GetMansion2') end
            o.Ipl.Exterior.Load()
            o.Style.Set(o.Style.holly, false) -- Regency: sóbrio e luxuoso
            o.Wallpaper.Set(o.Wallpaper.subtle, false)
            o.Assistant.Set(o.Assistant.haviland, false)
            RefreshInterior(o.interiorId)
        else
            local o = bob('GetMichaelObject')
            if not o then error('bob74_ipl sem GetMichaelObject') end
            o.Style.Set(o.Style.normal, true) -- casa arrumada
        end
    end)
    if ok then
        residence_styled = true
    else
        log(('não consegui aplicar o interior de %s (bob74_ipl iniciado? veja docs/residencia-palacio.md)'):format(residence.key))
    end
end

local function apply_office_style()
    if not office then return end
    local ok = pcall(function()
        local o = bob(office.export)
        if not o then error('bob74_ipl sem ' .. office.export) end
        -- Style.Set limpa o "swag" (bebidas, charutos, etc.) antes de ligar o tema; só as cadeiras ficam.
        o.Style.Set(o.Style.Theme[office.theme], true)
        o.Chairs.Set(o.Chairs.on, true)
    end)
    if not ok then log(('não consegui aplicar o gabinete %s'):format(office.key)) end
end

---------------------------------------------------------------------------
-- Fade e teleporte
---------------------------------------------------------------------------
local function wait_faded(out)
    local t = GetGameTimer() + 4000
    if out then
        while not IsScreenFadedOut() and GetGameTimer() < t do Wait(10) end
    else
        while not IsScreenFadedIn() and GetGameTimer() < t do Wait(10) end
    end
end

---Teleporta com fade: tira a tela, prepara (`before`), move, espera interior e colisão, `after` e devolve a tela.
local function fade_move(pos, before, after)
    if busy then return end
    busy = true
    DoScreenFadeOut(600)
    wait_faded(true)
    local ped = PlayerPedId()
    FreezeEntityPosition(ped, true)
    if before then pcall(before) end
    RequestCollisionAtCoord(pos.x + 0.0, pos.y + 0.0, pos.z + 0.0)
    SetEntityCoordsNoOffset(ped, pos.x + 0.0, pos.y + 0.0, pos.z + 0.0, false, false, false)
    SetEntityHeading(ped, (pos.h or 0.0) + 0.0)
    local interior = GetInteriorAtCoords(pos.x + 0.0, pos.y + 0.0, pos.z + 0.0)
    if interior ~= 0 then
        PinInteriorInMemory(interior)
        local t = GetGameTimer() + 8000
        while not IsInteriorReady(interior) and GetGameTimer() < t do Wait(50) end
    end
    local t = GetGameTimer() + 5000
    while not HasCollisionLoadedAroundEntity(ped) and GetGameTimer() < t do Wait(50) end
    FreezeEntityPosition(ped, false)
    if after then pcall(after) end
    DoScreenFadeIn(600)
    wait_faded(false)
    busy = false
end

---------------------------------------------------------------------------
-- Entidades locais (peds e viatura)
---------------------------------------------------------------------------
local function load_model(model)
    local hash = type(model) == 'number' and model or joaat(model)
    if not IsModelInCdimage(hash) then return nil end
    RequestModel(hash)
    local t = GetGameTimer() + 5000
    while not HasModelLoaded(hash) and GetGameTimer() < t do Wait(10) end
    if not HasModelLoaded(hash) then return nil end
    return hash
end

local function ground_z(p)
    RequestCollisionAtCoord(p.x + 0.0, p.y + 0.0, p.z + 0.0)
    local ok, z = GetGroundZFor_3dCoord(p.x + 0.0, p.y + 0.0, p.z + 2.0, false)
    if ok and math.abs(z - p.z) < 6.0 then return z end
    return p.z + 0.0
end

local function setup_ped(ped, scenario, armed)
    SetEntityAsMissionEntity(ped, true, true)
    SetBlockingOfNonTemporaryEvents(ped, true)
    SetPedFleeAttributes(ped, 0, false)
    SetPedCombatAttributes(ped, 46, true)
    SetPedRelationshipGroupHash(ped, GetPedRelationshipGroupHash(PlayerPedId()))
    SetPedArmour(ped, 100)
    if armed then GiveWeaponToPed(ped, joaat('WEAPON_PISTOL'), 100, false, false) end
    if scenario then TaskStartScenarioInPlace(ped, scenario, 0, true) end
    SetPedKeepTask(ped, true)
end

local function make_ped(model, pos, scenario, armed)
    local hash = load_model(model)
    if not hash then return nil end
    local z = ground_z(pos)
    local ped = CreatePed(4, hash, pos.x + 0.0, pos.y + 0.0, z, (pos.h or 0.0) + 0.0, false, false)
    SetModelAsNoLongerNeeded(hash)
    if not ped or ped == 0 then return nil end
    setup_ped(ped, scenario, armed)
    return ped
end

local function make_car(model, pos)
    local hash = load_model(model)
    if not hash then return nil end
    local z = ground_z(pos)
    local veh = CreateVehicle(hash, pos.x + 0.0, pos.y + 0.0, z, (pos.h or 0.0) + 0.0, false, false)
    SetModelAsNoLongerNeeded(hash)
    if not veh or veh == 0 then return nil end
    SetEntityAsMissionEntity(veh, true, true)
    SetVehicleOnGroundProperly(veh)
    SetVehicleEngineOn(veh, false, true, true)
    SetVehicleHandbrake(veh, true)
    SetVehicleDoorsLocked(veh, 2)
    SetVehicleSiren(veh, true) -- giroflex ligado, sirene muda: viatura "de plantão" na porta
    SetVehicleHasMutedSirens(veh, true)
    return veh
end

local function drop(post_id)
    local e = entities[post_id]
    if not e then return end
    if e.ped and DoesEntityExist(e.ped) then DeleteEntity(e.ped) end
    if e.veh and DoesEntityExist(e.veh) then DeleteEntity(e.veh) end
    entities[post_id] = nil
end

local function exists(post_id)
    local e = entities[post_id]
    if not e then return false end
    local h = e.ped or e.veh
    if not h or not DoesEntityExist(h) then return false end
    if e.ped and IsPedDeadOrDying(e.ped, true) then return false end
    return true
end

---------------------------------------------------------------------------
-- Postos da residência: seguranças + viatura da PM com 2 policiais
---------------------------------------------------------------------------
local function build_posts()
    if not residence then return {} end
    local posts = {}
    for _, p in ipairs(Config.assign_posts(residence, state.guards)) do
        posts[#posts + 1] = { id = p.id, pos = p.pos, kind = 'guard', scenario = p.scenario }
    end
    local pol = residence.police
    posts[#posts + 1] = { id = residence.key .. ':pm_viatura', pos = pol.car, kind = 'car', model = pol.model }
    for i, o in ipairs(pol.officers) do
        posts[#posts + 1] = { id = ('%s:pm_%d'):format(residence.key, i), pos = o.pos, kind = 'cop', scenario = o.scenario }
    end
    return posts
end

---Escondido = fora da tela, ou com parede/objeto no meio (sonda de linha de visão síncrona, só sob demanda).
local function is_hidden(pos)
    local x, y, z = pos.x + 0.0, pos.y + 0.0, pos.z + 1.0
    if not IsSphereVisible(x, y, z, 3.0) then return true end
    local cam = GetGameplayCamCoord()
    local h = StartExpensiveSynchronousShapeTestLosProbe(cam.x, cam.y, cam.z, x, y, z, LOS_FLAGS, PlayerPedId(), 7)
    local _, hit = GetShapeTestResult(h)
    return hit == 1 or hit == true
end

local function materialize(post)
    if post.kind == 'guard' then
        local ped = make_ped(Config.GUARD_MODEL, post.pos, post.scenario, true)
        if ped then entities[post.id] = { ped = ped } end
    elseif post.kind == 'cop' then
        local ped = make_ped(Config.COP_MODEL, post.pos, post.scenario, true)
        if ped then entities[post.id] = { ped = ped } end
    elseif post.kind == 'car' then
        local veh = make_car(post.model, post.pos)
        if veh then entities[post.id] = { veh = veh } end
    end
end

local function clear_all()
    for id in pairs(entities) do drop(id) end
    mat:reset()
end

step_posts = function()
    local posts = build_posts()
    local by_id, input = {}, {}
    for _, p in ipairs(posts) do
        by_id[p.id] = p
        input[#input + 1] = { id = p.id, pos = p.pos, present = exists(p.id), hidden = function() return is_hidden(p.pos) end }
    end
    -- entidade que morreu/sumiu: tira o resto para o respawn começar limpo
    for _, p in ipairs(input) do
        if not p.present and entities[p.id] then drop(p.id) end
    end
    local pos = nil
    if state.governor then
        local c = GetEntityCoords(PlayerPedId())
        pos = { x = c.x, y = c.y, z = c.z }
    end
    local actions = mat:step({
        now_ms = GetGameTimer(),
        pos = pos,
        faded = IsScreenFadedOut() or IsScreenFadingOut(),
        posts = input,
    })
    for _, a in ipairs(actions) do
        if a[1] == 'spawn' and by_id[a[2]] then materialize(by_id[a[2]]) end
        if a[1] == 'despawn' then drop(a[2]) end
    end
end

---------------------------------------------------------------------------
-- Palácio: equipe do gabinete (existe só com o governador lá dentro)
---------------------------------------------------------------------------
local function spawn_office_staff()
    for _, s in ipairs(office.staff) do
        local ped = make_ped(s.model, s.pos, s.scenario, false)
        if ped then office_staff[#office_staff + 1] = ped end
    end
end

local function clear_office_staff()
    for _, ped in ipairs(office_staff) do
        if DoesEntityExist(ped) then DeleteEntity(ped) end
    end
    office_staff = {}
end

local function enter_palace()
    if busy or in_palace then return end
    local ok = lib.callback.await('lw_bridge:places:palace_enter', false)
    if not ok then notify('A entrada do palácio é restrita ao governador.', 'error'); return end
    fade_move(office.entry, apply_office_style, function()
        in_palace = true
        clear_office_staff()
        spawn_office_staff()
    end)
end

local function leave_palace()
    if busy or not in_palace then return end
    fade_move(facade.pos, nil, function()
        in_palace = false
        clear_office_staff()
    end)
end

---Com a tela apagada, cria os postos à volta (até 2 por passo): o governador não vê ninguém aparecer.
local function populate_while_faded()
    if not state.governor then return end
    for _ = 1, 4 do step_posts() end
end

local function enter_residence()
    if busy or not residence then return end
    fade_move(residence.inside, apply_residence_style, populate_while_faded)
end

local function leave_residence()
    if busy or not residence then return end
    fade_move(residence.door, nil, populate_while_faded)
end

---------------------------------------------------------------------------
-- Interações (ox_target por export; senão texto + [E])
---------------------------------------------------------------------------
local function add_zone(id, pos, label, icon, on_select, can_interact)
    if GetResourceState('ox_target') == 'started' then
        local zid = exports.ox_target:addSphereZone({
            coords = vec(pos), radius = 1.6, debug = false,
            options = { { name = id, label = label, icon = icon, distance = 2.0, onSelect = on_select, canInteract = can_interact } },
        })
        zones[#zones + 1] = { kind = 'ox', id = zid }
        return
    end
    zones[#zones + 1] = { kind = 'text', pos = vec(pos), label = label, on_select = on_select, can = can_interact }
end

local function setup_zones()
    local is_gov = function() return state.governor end
    add_zone('lw_palace_enter', facade.pos, 'Entrar no palácio', 'fa-solid fa-landmark', enter_palace, function() return not in_palace and not busy end)
    add_zone('lw_palace_exit', office.entry, 'Sair do palácio', 'fa-solid fa-door-open', leave_palace, function() return in_palace and not busy end)
    add_zone('lw_palace_desk', office.desk, 'Mesa do governador (painel de governo)', 'fa-solid fa-landmark-dome', function()
        TriggerEvent('lw_bridge:gov:open')
    end, function() return in_palace and state.governor end)
    add_zone('lw_palace_reception', office.reception, 'Falar com a recepção', 'fa-solid fa-bell-concierge', function()
        notify('Recepção: "Bom dia. O governador pode seguir para a mesa; a agenda está em dia."')
    end, function() return in_palace end)
    local apart = #(vec(residence.door) - vec(residence.inside)) > 3.0
    if apart then
        add_zone('lw_home_enter', residence.door, 'Entrar na residência oficial', 'fa-solid fa-house', enter_residence, is_gov)
        add_zone('lw_home_exit', residence.inside, 'Sair da residência', 'fa-solid fa-door-open', leave_residence, is_gov)
    end
end

CreateThread(function()
    -- Sem ox_target: texto e [E] perto do ponto.
    while true do
        local sleep = 1000
        local here = GetEntityCoords(PlayerPedId())
        for _, z in ipairs(zones) do
            if z.kind == 'text' and (not z.can or z.can()) and #(here - z.pos) < 2.0 then
                sleep = 0
                lib.showTextUI(('[E] %s'):format(z.label))
                if IsControlJustReleased(0, 38) then z.on_select() end
            end
        end
        if sleep ~= 0 then lib.hideTextUI() end
        Wait(sleep)
    end
end)

---------------------------------------------------------------------------
-- Estado, lar e laço principal
---------------------------------------------------------------------------
local function refresh_state()
    local s = lib.callback.await('lw_bridge:places:state', false)
    if type(s) == 'table' then
        state.governor = s.governor == true
        state.guards = type(s.guards) == 'table' and s.guards or {}
        if not state.governor then clear_all() end
    end
end

---O Qbox dispara este evento logo antes de pôr o personagem no lugar escolhido (qbx_spawn faz
---SetEntityCoords e DoScreenFadeIn em seguida). Nossa thread roda depois, escurece e leva o
---governador para casa; para quem não é governador só reabre a tela.
AddEventHandler('QBCore:Client:OnPlayerLoaded', function()
    CreateThread(function()
        local mode = Home.normalize_mode(GetConvar('lw_places_spawn', Home.DEFAULT_MODE))
        if mode == 'off' or not residence then return end
        DoScreenFadeOut(0)
        refresh_state()
        local want = lib.callback.await('lw_bridge:places:home_spawn', false)
        if not want then
            DoScreenFadeIn(500)
            return
        end
        state.governor = true
        local at = GetConvar('lw_places_spawn_at', 'door') == 'inside' and residence.inside or residence.door
        busy = false
        fade_move(at, apply_residence_style, populate_while_faded)
        notify(('Bem-vindo à %s.'):format(residence.label))
    end)
end)

CreateThread(function()
    -- Escolhas fixas na subida; mudar convar exige restart do recurso.
    local build = GetGameBuildNumber()
    local key, reason = Config.pick_residence(build, GetConvar('lw_places_residence', 'auto'))
    residence = Config.RESIDENCES[key]
    facade = Config.pick_facade(GetConvar('lw_places_facade', 'rockford'))
    office = Config.pick_office(GetConvar('lw_places_office', 'arcadius'))
    log(('build %d: residência %s (%s), palácio %s, gabinete %s'):format(build, key, reason, facade.key, office.key))
    setup_zones()
    while not LocalPlayer.state.isLoggedIn do Wait(1000) end
    refresh_state()
    if state.governor then SetTimeout(5000, apply_residence_style) end
    -- Entrou no jogo já dentro do gabinete (saiu lá): liga o tema e a equipe, senão o chão não existe.
    local here = GetEntityCoords(PlayerPedId())
    if #(vec2(here.x, here.y) - vec2(office.entry.x, office.entry.y)) < 60.0 and here.z > office.entry.z - 15.0 then
        apply_office_style()
        in_palace = true
        spawn_office_staff()
    end
    local last_refresh = GetGameTimer()
    while true do
        if GetGameTimer() - last_refresh > 120000 then
            last_refresh = GetGameTimer()
            refresh_state()
        end
        if state.governor and not busy then
            local ok, err = pcall(step_posts)
            if not ok then log('posto falhou: ' .. tostring(err)) end
        elseif not state.governor and next(entities) then
            clear_all()
        end
        Wait(TICK_MS)
    end
end)

-- Ferramentas: /lwpos (ler coordenadas para calibrar config.lua) e /residencia (marca a casa no mapa).
RegisterCommand('lwpos', function()
    local p = PlayerPedId()
    local c = GetEntityCoords(p)
    local line = ('vec4(%.2f, %.2f, %.2f, %.1f)'):format(c.x, c.y, c.z, GetEntityHeading(p))
    print('[lw_bridge:places] ' .. line)
    lib.setClipboard(line)
    notify(line)
end, false)

RegisterCommand('residencia', function()
    if not residence or not state.governor then notify('Você não tem residência oficial.', 'error'); return end
    SetNewWaypoint(residence.door.x + 0.0, residence.door.y + 0.0)
    notify(('Marquei no mapa: %s.'):format(residence.label))
end, false)

AddEventHandler('onResourceStop', function(res)
    if res ~= GetCurrentResourceName() then return end
    clear_all()
    clear_office_staff()
    for _, z in ipairs(zones) do
        if z.kind == 'ox' and GetResourceState('ox_target') == 'started' then pcall(function() exports.ox_target:removeZone(z.id) end) end
    end
    lib.hideTextUI()
end)
