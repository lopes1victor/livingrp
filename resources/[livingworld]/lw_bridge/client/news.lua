-- lw_bridge (cliente): tela de Notícias (capacidade press_feed; ADR 0016 §2.6). `/noticias` (e tecla
-- configurável em Configurações > Teclas > FiveM) pede a primeira página do feed ao servidor; "Mais
-- notícias" pede a seguinte. A tela é a NUI do próprio lw_bridge, num script separado do painel do
-- governo (html/news.js, mensagens lw_news:*). O cliente não fala com o motor e não manda nada além do
-- pedido da página (o servidor saneia o feed em modules/news/feed.lua).
-- Convar replicada: lw_press_feed_enabled (0; `setr`).
local ready = false   -- o news.js avisou que carregou
local open = false
local waiting = false -- pediu uma página e ainda não chegou

local function enabled()
    return GetConvarInt('lw_press_feed_enabled', 0) == 1
end

local function release()
    open = false
    waiting = false
    SetNuiFocus(false, false)
    SendNUIMessage({ type = 'lw_news:close' })
end

local function fetch(before)
    if waiting then return end
    waiting = true
    TriggerServerEvent('lw_bridge:news:fetch', before)
    -- Sem resposta em 8 s (servidor parado, pedido barrado pelo limite): destrava o botão.
    SetTimeout(8000, function()
        if waiting then
            waiting = false
            if open then SendNUIMessage({ type = 'lw_news:error', text = 'Sem resposta da redação. Tente de novo.' }) end
        end
    end)
end

local function show(msg)
    SendNUIMessage(msg)
    if not open then
        open = true
        SetNuiFocus(true, true)
    end
end

RegisterNetEvent('lw_bridge:news:feed', function(feed)
    waiting = false
    if type(feed) ~= 'table' or type(feed.items) ~= 'table' then return end
    if feed.append and not open then return end -- fechou antes de a página seguinte chegar
    if not ready then
        lib.notify({ title = 'Notícias', description = 'A tela de notícias ainda está carregando.', type = 'inform' })
        return
    end
    show({ type = 'lw_news:open', feed = feed })
end)

RegisterNetEvent('lw_bridge:news:error', function(text)
    waiting = false
    if type(text) ~= 'string' then return end
    if open then
        SendNUIMessage({ type = 'lw_news:error', text = text })
    else
        lib.notify({ title = 'Notícias', description = text, type = 'error' })
    end
end)

RegisterNUICallback('news_ready', function(_, cb)
    ready = true
    cb({ ok = true })
end)

-- "Mais notícias": a página depois da última matéria mostrada.
RegisterNUICallback('news_more', function(data, cb)
    cb({ ok = true })
    if open and type(data) == 'table' and type(data.before) == 'string' then fetch(data.before) end
end)

RegisterNUICallback('news_close', function(_, cb)
    release()
    cb({ ok = true })
end)

AddEventHandler('onResourceStop', function(name)
    if name == GetCurrentResourceName() and open then SetNuiFocus(false, false) end
end)

RegisterCommand('noticias', function()
    if not enabled() then
        lib.notify({ title = 'Notícias', description = 'As notícias não estão disponíveis neste servidor.', type = 'error' })
        return
    end
    fetch(nil)
end, false)
RegisterKeyMapping('noticias', 'Abrir as notícias', 'keyboard', '')
