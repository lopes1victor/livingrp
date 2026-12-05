-- Locais do governo (residência oficial e palácio), lado servidor. O motor é a autoridade de quem é o
-- governador e de quem são os seguranças da residência (GET /v1/bridge/residence); aqui só se pergunta,
-- guarda 30 s em cache e responde ao cliente. Sem o motor (ou sem LW_GOV_RESIDENCE_ENABLED), ninguém é
-- governador, exceto quem estiver em `lw_places_force_governors` (teste sem motor).
-- Convars: lw_places_enabled (0), lw_places_spawn ('first'|'always'|'off'), lw_places_palace_gov_only (1:
-- só o governador entra no gabinete), lw_places_force_governors (''). Lógica pura em modules/places/.
local Home = require 'modules.places.home'
local Remote = require 'modules.places.remote'
local Rules = require 'modules.places.rules'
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
            return { ok = hit.state.ok, governor = hit.state.governor or forced, home_spawn_hold = hit.state.home_spawn_hold == true, guards = hit.state.guards }
        end
        local status, body = deps.http:request('GET', '/v1/bridge/residence?citizenid=' .. citizenid, nil,
            { timeout_ms = Remote.HTTP_TIMEOUT_MS })
        local fresh = Remote.parse(status, body)
        if not fresh.ok and status ~= 404 and status ~= 0 then
            deps.log('warn', ('residência: motor respondeu HTTP %s'):format(tostring(status)))
        end
        -- Falha do motor (fora do ar, timeout, 500) NÃO vira "deixou de ser governador": guarda o último
        -- estado bom, senão a casa inteira some na cara do jogador.
        local st = Rules.keep_last_good(hit and hit.state or nil, fresh)
        cache[citizenid] = { at = now, state = st }
        return { ok = st.ok, governor = st.governor or forced, home_spawn_hold = st.home_spawn_hold == true, guards = st.guards }
    end

    lib.callback.register('lw_bridge:places:state', function(src)
        if not throttle:allow(src, GetGameTimer()) then return nil end
        local cid = citizenid_of(src)
        if not cid then return { governor = false, guards = {} } end
        local st = state_of(cid)
        return { governor = st.governor, guards = st.governor and st.guards or {}, stale = not st.ok }
    end)

    -- Palácio: aberto a todos por padrão; com lw_places_palace_gov_only 1, só o governador entra.
    lib.callback.register('lw_bridge:places:palace_enter', function(src)
        if GetConvarInt('lw_places_palace_gov_only', 1) ~= 1 then return true end
        local cid = citizenid_of(src)
        return cid ~= nil and state_of(cid).governor == true
    end)

    -- Lar: o cliente pergunta ao carregar o personagem se deve nascer na residência oficial. NÃO marca nada
    -- aqui: o metadata `lw_home_set` só é gravado quando o cliente CHEGA em casa (evento abaixo), senão uma
    -- cena que o leva embora (o prólogo) gastaria a "primeira vez". Enquanto o motor segura (história em
    -- curso), a resposta é "não".
    lib.callback.register('lw_bridge:places:home_spawn', function(src)
        local mode = Home.normalize_mode(GetConvar('lw_places_spawn', Home.DEFAULT_MODE))
        if mode == 'off' then return false end
        local cid = citizenid_of(src)
        if not cid then return false end
        local st = state_of(cid)
        if st.home_spawn_hold then return false end
        local housed = false
        local ok, v = pcall(function() return exports.qbx_core:GetMetadata(src, 'lw_home_set') end)
        if ok and v == true then housed = true end
        return Home.should_spawn_home(mode, st.governor == true, housed)
    end)

    RegisterNetEvent('lw_bridge:places:home_done', function()
        local src = source
        if Home.normalize_mode(GetConvar('lw_places_spawn', Home.DEFAULT_MODE)) ~= 'first' then return end
        local cid = citizenid_of(src)
        if not cid or state_of(cid).governor ~= true then return end
        pcall(function() exports.qbx_core:SetMetadata(src, 'lw_home_set', true) end)
    end)

    AddEventHandler('playerDropped', function()
        throttle:forget(source)
    end)

    deps.log('info', ('locais do governo: ligado (spawn %s, palácio %s)'):format(
        Home.normalize_mode(GetConvar('lw_places_spawn', Home.DEFAULT_MODE)),
        GetConvarInt('lw_places_palace_gov_only', 1) == 1 and 'só governador' or 'aberto'))
end

return M
