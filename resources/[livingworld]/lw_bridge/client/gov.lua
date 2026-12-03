-- lw_bridge (cliente): painel do governador (ADR 0011 §5.1). `/governo` (e tecla configurável em
-- Configurações > Teclas > FiveM) pede a visão inicial ao servidor; o menu é o do ox_lib
-- (lib.registerContext / lib.inputDialog). O cliente não manda quem é: o servidor resolve pelo source.
local Menu = require 'modules.gov.menu'

local function send(action, params)
    TriggerServerEvent('lw_bridge:gov:action', action, params or {})
end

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

local function show(panel)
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

RegisterNetEvent('lw_bridge:gov:panel', function(token, panel)
    local ok = type(panel) == 'table' and pcall(show, panel)
    TriggerServerEvent('lw_bridge:gov:panelAck', token, ok == true)
end)

RegisterCommand('governo', function() send('panel.view') end, false)
RegisterKeyMapping('governo', 'Abrir o painel do governo', 'keyboard', '')
