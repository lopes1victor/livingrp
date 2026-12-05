-- Locais do governo (residência oficial e palácio), lado servidor. O motor é a autoridade de quem é o
-- governador e de quem são os seguranças da residência (GET /v1/bridge/residence); aqui só se pergunta,
-- guarda 30 s em cache e responde ao cliente. Sem o motor (ou sem LW_GOV_RESIDENCE_ENABLED), ninguém é
-- governador, exceto quem estiver em `lw_places_force_governors` (teste sem motor).
-- Convars: lw_places_enabled (0), lw_places_spawn ('first'|'always'|'off'), lw_places_palace_gov_only (0),
-- lw_places_force_governors (''). Lógica pura em modules/places/.
local Home = require 'modules.places.home'
local Remote = require 'modules.places.remote'
local Throttle = require 'modules.throttle'

local M = {}

---@param deps { http: table, log: fun(level: string, msg: string), get_citizenid: fun(src: integer): string? }
function M.start(deps)
    if GetConvarInt('lw_places_enabled', 0) ~= 1 then
        deps.log('info', 'locais do governo (residência e palácio): desligado (lw_places_enabled 0)')
        return
    end
    local cache = {} -- [citizenid] = { at, state }
    local throttle = Throttle.new(1500)

    local function citizenid_of(src)
        local cid = deps.get_citizenid(src)
        if cid then return cid end
        -- logo depois do loadCharacter o mapa da ponte pode ainda não ter o jogador; o Qbox já tem
        local ok, player = pcall(function() return exports.qbx_core:GetPlayer(src) end)
        if ok and type(player) == 'table' and player.PlayerData then return player.PlayerData.citizenid end
        return nil
    end

    local function state_of(citizenid)
        local forced = Remote.forced(GetConvar('lw_places_force_governors', ''), citizenid)
        local hit = cache[citizenid]
        local now = GetGameTimer()
        if hit and now - hit.at < Remote.CACHE_MS then
            return { ok = hit.state.ok, governor = hit.state.governor or forced, guards = hit.state.guards }
        end
        local status, body = deps.http:request('GET', '/v1/bridge/residence?citizenid=' .. citizenid, nil,
            { timeout_ms = Remote.HTTP_TIMEOUT_MS })
        local st = Remote.parse(status, body)
        if not st.ok and status ~= 404 and status ~= 0 then
            deps.log('warn', ('residência: motor respondeu HTTP %s'):format(tostring(status)))
        end
        cache[citizenid] = { at = now, state = st }
        return { ok = st.ok, governor = st.governor or forced, guards = st.guards }
    end

    lib.callback.register('lw_bridge:places:state', function(src)
        if not throttle:allow(src, GetGameTimer()) then return nil end
        local cid = citizenid_of(src)
        if not cid then return { governor = false, guards = {} } end
        local st = state_of(cid)
        return { governor = st.governor, guards = st.governor and st.guards or {} }
    end)

    -- Palácio: aberto a todos por padrão; com lw_places_palace_gov_only 1, só o governador entra.
    lib.callback.register('lw_bridge:places:palace_enter', function(src)
        if GetConvarInt('lw_places_palace_gov_only', 0) ~= 1 then return true end
        local cid = citizenid_of(src)
        return cid ~= nil and state_of(cid).governor == true
    end)

    -- Lar: o cliente pergunta ao carregar o personagem se deve nascer na residência oficial.
    -- 'first' marca o metadata do Qbox (`lw_home_set`) para valer só na primeira entrada.
    lib.callback.register('lw_bridge:places:home_spawn', function(src)
        local mode = Home.normalize_mode(GetConvar('lw_places_spawn', Home.DEFAULT_MODE))
        if mode == 'off' then return false end
        local cid = citizenid_of(src)
        if not cid then return false end
        local governor = state_of(cid).governor == true
        local housed = false
        local ok, v = pcall(function() return exports.qbx_core:GetMetadata(src, 'lw_home_set') end)
        if ok and v == true then housed = true end
        local want = Home.should_spawn_home(mode, governor, housed)
        if want and mode == 'first' then
            pcall(function() exports.qbx_core:SetMetadata(src, 'lw_home_set', true) end)
        end
        return want
    end)

    AddEventHandler('playerDropped', function()
        throttle:forget(source)
    end)

    deps.log('info', ('locais do governo: ligado (spawn %s, palácio %s)'):format(
        Home.normalize_mode(GetConvar('lw_places_spawn', Home.DEFAULT_MODE)),
        GetConvarInt('lw_places_palace_gov_only', 0) == 1 and 'só governador' or 'aberto'))
end

return M
