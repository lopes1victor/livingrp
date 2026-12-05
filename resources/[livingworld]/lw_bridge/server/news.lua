-- Notícias (capacidade press_feed; ADR 0016 §2.6; modules/news/feed.lua). O cliente pede uma página
-- do feed; o servidor pergunta ao motor (GET /v1/bridge/news, token da ponte) e devolve ao cliente a
-- lista já saneada. O cliente nunca fala com o motor. O feed é público (nenhum dado do jogador vai na
-- pergunta), mas só jogador logado pede, no máximo um pedido a cada 2 s.
-- Convar: lw_press_feed_enabled (0; use `setr`, o cliente também lê). No motor: LW_PRESS_FEED_ENABLED=true
-- e `press_feed` em LW_BRIDGE_CAPABILITIES.
local Feed = require 'modules.news.feed'
local Throttle = require 'modules.throttle'

local M = {}

---@param deps { http: table, log: fun(level: string, msg: string), get_citizenid: fun(src: integer): string? }
function M.start(deps)
    local enabled = GetConvarInt('lw_press_feed_enabled', 0) == 1
    local throttle = Throttle.new(Feed.SERVER_RATE_MS)
    local hold_all = 0
    local warned = false

    RegisterNetEvent('lw_bridge:news:fetch', function(before)
        local src = source
        if not enabled then return end
        if not deps.get_citizenid(src) then return end
        local now = GetGameTimer()
        if not throttle:allow(src, now) then
            -- Barrado pelo limite: responde, para o cliente não esperar o prazo dele.
            TriggerClientEvent('lw_bridge:news:error', src, Feed.THROTTLED_TEXT)
            return
        end
        if now < hold_all then
            TriggerClientEvent('lw_bridge:news:error', src, Feed.error_text(404))
            return
        end
        local path = Feed.path(before)
        CreateThread(function()
            local status, body = deps.http:request('GET', path, nil, { timeout_ms = Feed.HTTP_TIMEOUT_MS })
            local wait_ms, all = Feed.hold_for(status)
            if all then
                hold_all = GetGameTimer() + wait_ms
                if not warned then
                    warned = true
                    deps.log('warn', ('notícias: motor respondeu %s; feed suspenso por %d s'):format(tostring(status), wait_ms // 1000))
                end
            end
            local feed = status == 200 and Feed.parse(body) or nil
            if not feed then
                TriggerClientEvent('lw_bridge:news:error', src, Feed.error_text(status))
                return
            end
            warned = false
            feed.append = Feed.is_uuid(before)
            TriggerClientEvent('lw_bridge:news:feed', src, feed)
        end)
    end)

    AddEventHandler('playerDropped', function()
        throttle:forget(source)
    end)

    deps.log('info', ('notícias: %s'):format(enabled and 'ligadas' or 'desligadas'))
end

return M
