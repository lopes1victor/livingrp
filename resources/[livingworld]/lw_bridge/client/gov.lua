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

-- Último painel recebido: a fonte das ações e params (a NUI nunca manda ação por conta própria).
local current = nil
local open = false

local function close_nui()
    open = false
    SetNuiFocus(false, false)
    SendNUIMessage({ type = 'lw_gov:close' })
end

local function show_nui(panel)
    local vm = View.build(panel)
    current = panel
    SendNUIMessage({ type = 'lw_gov:open', vm = vm })
    if not open then
        open = true
        SetNuiFocus(true, true)
    end
end

-- Clique numa aba ou ação: { index, values? } -> gov.action com a ação/params da opção.
RegisterNUICallback('action', function(data, cb)
    data = type(data) == 'table' and data or {}
    local option = View.option_at(current, data.index)
    if not option then
        cb({ ok = false, error = 'Opção indisponível. Abra o painel de novo.' })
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
    close_nui()
    cb({ ok = true })
end)

AddEventHandler('onResourceStop', function(name)
    if name == GetCurrentResourceName() and open then SetNuiFocus(false, false) end
end)

-----------------------------------------------------------------------------
-- Entrada
-----------------------------------------------------------------------------

RegisterNetEvent('lw_bridge:gov:panel', function(token, panel)
    local ok = type(panel) == 'table' and pcall(use_nui() and show_nui or show_menu, panel)
    TriggerServerEvent('lw_bridge:gov:panelAck', token, ok == true)
end)

RegisterCommand('governo', function() send('panel.view') end, false)
RegisterKeyMapping('governo', 'Abrir o painel do governo', 'keyboard', '')
