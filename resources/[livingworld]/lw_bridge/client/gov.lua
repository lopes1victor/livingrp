-- lw_bridge (cliente): painel do governador (ADR 0011 §5.1). `/governo` (e tecla configurável em
-- Configurações > Teclas > FiveM) pede a visão inicial ao servidor. O cliente não manda quem é: o
-- servidor resolve pelo source.
--
-- Desenho: tela própria em NUI (html/, `lw_gov_ui` = 'nui', padrão) ou o menu do ox_lib
-- (`setr lw_gov_ui menu`, reserva). Nos dois, o fluxo é o mesmo: o `gov.panel` chega por
-- 'lw_bridge:gov:panel', o clique volta como 'lw_bridge:gov:action' com a ação e os params DA OPÇÃO
-- do painel (a NUI só devolve o índice da opção e os valores digitados).
local Menu = require 'modules.gov.menu'
local View = require 'modules.gov.view'

local function send(action, params)
    TriggerServerEvent('lw_bridge:gov:action', action, params or {})
end

local function use_nui()
    return GetConvar('lw_gov_ui', 'nui') ~= 'menu'
end

-----------------------------------------------------------------------------
-- Reserva: menu do ox_lib
-----------------------------------------------------------------------------

local function choose(option)
    local params = {}
    for k, v in pairs(option.params or {}) do params[k] = v end
    if option.inputs and #option.inputs > 0 then
        local values = lib.inputDialog(option.label, Menu.dialog_rows(option.inputs))
        if not values then return end
        local merged = Menu.collect(option.inputs, values, params)
        if not merged then
            lib.notify({ title = 'Governo', description = 'Valor inválido.', type = 'error' })
            return
        end
        params = merged
    end
    send(option.action, params)
end

local function show_menu(panel)
    local main, subs = Menu.context(panel)
    for _, sub in ipairs(subs) do lib.registerContext(sub) end
    for _, opt in ipairs(main.options) do
        local idx = opt.option_index
        if idx then
            opt.option_index = nil
            opt.onSelect = function() choose(panel.options[idx]) end
        end
    end
    lib.registerContext(main)
    lib.showContext(main.id)
    if type(panel.notice) == 'table' and panel.notice.code ~= 'ok' then
        lib.notify({ title = 'Governo', description = panel.notice.text, type = 'inform' })
    end
end

-----------------------------------------------------------------------------
-- Tela própria (NUI)
-----------------------------------------------------------------------------

-- Estado puro (modules/gov/view.lua): painel atual, serial, aberta/pedida. A ação e os params saem
-- sempre do painel atual; um clique com serial velho é recusado.
local screen = View.Screen.new()
local nui_ready = false  -- o app.js avisou que carregou
local nui_failed = false -- a página não carregou ou o desenho falhou: daqui em diante, o menu

local function release()
    SetNuiFocus(false, false)
    SendNUIMessage({ type = 'lw_gov:close' })
end

-- Uma tela por vez (modules/screens.lua): abrir o painel fecha as notícias, e vice-versa.
LwScreens = LwScreens or require('modules.screens').new()
LwScreens:register('gov', function() return screen.open end, function()
    screen:close()
    release()
end)

local function notify(text, kind)
    lib.notify({ title = 'Governo', description = text, type = kind or 'inform' })
end

-- Cai no menu do ox_lib com o painel atual (sem foco preso na NUI).
local function fallback(reason)
    nui_failed = true
    local panel = screen.current
    screen:close()
    release()
    print(('[lw_bridge] painel do governo: NUI indisponível (%s); usando o menu do ox_lib'):format(reason))
    if panel then show_menu(panel) end
end

---@return boolean shown
local function show_nui(panel)
    local what, vm = screen:panel(panel)
    if what == 'notify' then
        -- O jogador fechou a tela: a resposta só avisa (não rouba o foco).
        if type(panel.notice) == 'table' then
            notify(panel.notice.text, panel.notice.code == 'ok' and 'success' or 'error')
        end
        return false
    end
    if what == 'open' then LwScreens:opening('gov') end
    SendNUIMessage({ type = 'lw_gov:open', vm = vm })
    if what == 'open' then
        if nui_ready then
            SetNuiFocus(true, true)
        else
            CreateThread(function()
                -- O app.js repete o ready por até ~5 s (10 x 500 ms).
                local deadline = GetGameTimer() + 6000
                while not nui_ready and GetGameTimer() < deadline do Wait(100) end
                if not screen.open then return end -- fechou enquanto esperava
                if nui_ready then
                    -- A mensagem de abrir pode ter se perdido antes de a página carregar: manda de novo.
                    SendNUIMessage({ type = 'lw_gov:open', vm = View.build(screen.current, screen.serial) })
                    SetNuiFocus(true, true)
                else
                    fallback('sem ready em 6 s')
                end
            end)
        end
    end
    return true
end

RegisterNUICallback('ready', function(_, cb)
    nui_ready = true
    cb({ ok = true })
end)

-- O app.js não conseguiu desenhar o painel.
RegisterNUICallback('fail', function(data, cb)
    cb({ ok = true })
    fallback(type(data) == 'table' and tostring(data.error) or 'erro no desenho')
end)

-- Clique numa aba ou ação: { serial, index, values? } -> gov.action com a ação/params da opção.
RegisterNUICallback('action', function(data, cb)
    local option, err = screen:resolve(data)
    if not option then
        cb({ ok = false, error = err })
        return
    end
    local params = {}
    for k, v in pairs(option.params or {}) do params[k] = v end
    if option.inputs and #option.inputs > 0 then
        local merged = Menu.collect(option.inputs, View.values_from_form(option.inputs, data.values), params)
        if not merged then
            cb({ ok = false, error = 'Valor inválido: confira os campos.' })
            return
        end
        params = merged
    end
    send(option.action, params)
    cb({ ok = true })
end)

RegisterNUICallback('close', function(_, cb)
    screen:close()
    release()
    cb({ ok = true })
end)

AddEventHandler('onResourceStop', function(name)
    if name == GetCurrentResourceName() and screen.open then SetNuiFocus(false, false) end
end)

-----------------------------------------------------------------------------
-- Entrada
-----------------------------------------------------------------------------

local function nui_on() return use_nui() and not nui_failed end

RegisterNetEvent('lw_bridge:gov:panel', function(token, panel)
    local ok, shown = false, false
    if type(panel) == 'table' then ok, shown = pcall(nui_on() and show_nui or show_menu, panel) end
    TriggerServerEvent('lw_bridge:gov:panelAck', token, ok == true and shown ~= false)
end)

-- Aviso do servidor (painel desligado, limite de taxa): dentro da tela, se ela estiver aberta.
RegisterNetEvent('lw_bridge:gov:notice', function(text)
    if type(text) ~= 'string' then return end
    if nui_on() and screen.open then
        SendNUIMessage({ type = 'lw_gov:notice', text = text })
    else
        notify(text, 'error')
    end
end)

local function open_panel()
    screen:request()
    send('panel.view')
end

RegisterCommand('governo', open_panel, false)
-- Evento local: a mesa do gabinete (client/places.lua) abre o mesmo painel.
AddEventHandler('lw_bridge:gov:open', open_panel)
RegisterKeyMapping('governo', 'Abrir o painel do governo', 'keyboard', '')
