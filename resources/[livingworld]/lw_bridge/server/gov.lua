-- Painel do governador (ADR 0011 §5.1; CONTRACT.md v0.5): evento `gov.action` e comando `gov.panel`.
-- A lógica fica em modules/gov/service.lua; aqui só natives, net events e ox_lib.
-- Convars: lw_gov_enabled (0), lw_gov_action_rate ('5/10s'), lw_gov_view_rate ('30/10s'),
-- lw_gov_panel_timeout_ms (10000).
local GovService = require 'modules.gov.service'
local Acks = require 'modules.phone.acks'
local uuid = require 'modules.uuid'

local M = {}

---@param deps { emit: fun(type: string, payload: table), dispatcher: table, log: fun(level: string, msg: string), get_citizenid: fun(src: integer): string?, get_source: fun(citizenid: string): integer? }
function M.start(deps)
    local cfg = GovService.load_config(GetConvar, GetConvarInt)
    local acks = Acks.new(uuid.v4)

    -- Ida e volta ao cliente: mostra o menu e espera o ack do MESMO source (ou o prazo).
    local function show(src, panel, cb)
        local token = acks:open(src, function(shown) cb(shown == true) end)
        SetTimeout(cfg.panel_timeout_ms, function()
            if acks:cancel(token) then cb(nil) end
        end)
        TriggerClientEvent('lw_bridge:gov:panel', src, token, panel)
    end

    local service = GovService.new({
        cfg = cfg,
        emit = deps.emit,
        get_citizenid = deps.get_citizenid,
        get_source = deps.get_source,
        now_ms = GetGameTimer,
        show = show,
        notify = function(src, text)
            -- O cliente mostra dentro da tela do painel, se aberta; senão, no lib.notify.
            TriggerClientEvent('lw_bridge:gov:notice', src, text)
        end,
        log = deps.log,
    })

    -- Clique no menu. O cliente manda só a ação e os parâmetros; quem age é resolvido pelo source.
    RegisterNetEvent('lw_bridge:gov:action', function(action, params)
        local src = source
        local ok, err = pcall(function() service:on_client_action(src, action, params) end)
        if not ok then deps.log('error', 'gov.action falhou: ' .. tostring(err)) end
    end)

    RegisterNetEvent('lw_bridge:gov:panelAck', function(token, shown)
        acks:resolve(token, source, shown == true)
    end)

    -- Sem o painel ligado o comando nem é registrado: o dispatcher responde rejected not_implemented.
    if cfg.enabled then
        deps.dispatcher:register_async('gov.panel', function(cmd, complete) return service:panel_command(cmd, complete) end)
    end

    deps.log('info', ('painel do governo: %s (ações %d/%ds, leitura %d/%ds)'):format(
        cfg.enabled and 'ligado' or 'desligado', cfg.action_rate.max, cfg.action_rate.window_ms // 1000,
        cfg.view_rate.max, cfg.view_rate.window_ms // 1000))
    return service
end

return M
