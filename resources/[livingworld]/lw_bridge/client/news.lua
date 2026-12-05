-- lw_bridge (cliente): tela de Notícias (capacidade press_feed; ADR 0016 §2.6). `/noticias` (e tecla
-- configurável em Configurações > Teclas > FiveM) pede a primeira página do feed ao servidor; "Mais
-- notícias" pede a seguinte. A tela é a NUI do próprio lw_bridge, num script separado do painel do
-- governo (html/news.js, mensagens lw_news:*). O cliente não fala com o motor e não manda nada além do
-- pedido da página (o servidor saneia o feed em modules/news/feed.lua).
-- Convar replicada: lw_press_feed_enabled (0; `setr`); com ela desligada, o /noticias nem existe.
-- Uma tela por vez (modules/screens.lua): abrir as notícias fecha o painel do governo, e vice-versa.
local Feed = require 'modules.news.feed'

local ready = false   -- o news.js avisou que carregou
local open = false
local pending = Feed.pending() -- a página pedida e ainda não chegada (com número)

local function enabled()
    return GetConvarInt('lw_press_feed_enabled', 0) == 1
end

local function release()
    open = false
    Feed.pending_done(pending)
    SetNuiFocus(false, false)
    SendNUIMessage({ type = 'lw_news:close' })
end

LwScreens = LwScreens or require('modules.screens').new()
LwScreens:register('news', function() return open end, release)

local function fetch(before)
    local id = Feed.pending_start(pending)
    if not id then return end
    TriggerServerEvent('lw_bridge:news:fetch', before)
    -- Sem resposta no prazo (servidor parado): destrava o botão. Só vale para ESTE pedido.
    SetTimeout(Feed.CLIENT_TIMEOUT_MS, function()
        if Feed.pending_expired(pending, id) and open then
            SendNUIMessage({ type = 'lw_news:error', text = 'Sem resposta da redação. Tente de novo.' })
        end
    end)
end

local function show(msg)
    if not open then LwScreens:opening('news') end
    SendNUIMessage(msg)
    if not open then
        open = true
        SetNuiFocus(true, true)
    end
end

RegisterNetEvent('lw_bridge:news:feed', function(feed)
    Feed.pending_done(pending)
    if type(feed) ~= 'table' or type(feed.items) ~= 'table' then return end
    if feed.append and not open then return end -- fechou antes de a página seguinte chegar
    if not ready then
        lib.notify({ title = 'Notícias', description = 'A tela de notícias ainda está carregando.', type = 'inform' })
        return
    end
    show({ type = 'lw_news:open', feed = feed })
end)

RegisterNetEvent('lw_bridge:news:error', function(text)
    Feed.pending_done(pending)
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

-- Só com a convar ligada: desligada, nenhum comando novo (zero diferença para o servidor).
if enabled() then
    RegisterCommand('noticias', function() fetch(nil) end, false)
    RegisterKeyMapping('noticias', 'Abrir as notícias', 'keyboard', '')
end
