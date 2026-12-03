-- lw_bridge: ponte FiveM/Qbox <-> motor Living World (docs/CONTRACT.md v0).
-- A ponte não decide nada de negócio: executa, mede e reporta.
-- Nunca executa código recebido do motor e nunca loga o token.
-- O recurso continua funcionando (e enfileirando) com o motor desligado.
local Config = require 'modules.config'
local uuid = require 'modules.uuid'
local Time = require 'modules.time'
local backoff = require 'modules.backoff'
local EventQueue = require 'modules.event_queue'
local Ledger = require 'modules.command_ledger'
local Dispatcher = require 'modules.dispatcher'
local Throttle = require 'modules.throttle'
local MoneyService = require 'modules.money_service'
local Http = require 'server.http'
local Qbox = require 'server.qbox'

local cfg = Config.load(GetConvar, GetConvarInt)

local function log(level, msg)
    if level == 'debug' and not cfg.debug then return end
    local color = ({ error = '^1', warn = '^3', info = '^2', debug = '^5' })[level] or '^7'
    print(('%s[lw_bridge] [%s]^7 %s'):format(color, level, msg))
end

log('info', 'iniciando: ' .. Config.describe(cfg))
if cfg.token == '' then
    log('warn', 'lw_engine_token não definido: o motor vai responder 401. Veja lw_secrets.cfg.example.')
end

local http = Http.new(cfg.engine_url, cfg.token)
local queue = EventQueue.new({
    max = cfg.event_queue_max,
    batch_size = cfg.event_batch_size,
    base_ms = cfg.backoff_base_ms,
    max_backoff_ms = cfg.backoff_max_ms,
})
local ledger = Ledger.new({ base_ms = cfg.backoff_base_ms, max_backoff_ms = cfg.backoff_max_ms })
local dispatcher = Dispatcher.new({ ledger = ledger, now = os.time, log = log })

-- Estado da ligação com o motor: loga só nas transições (sem spam com o motor desligado).
local link_up = nil
local function set_link(up, why)
    if link_up == up then return end
    link_up = up
    if up then
        log('info', 'motor conectado em ' .. cfg.engine_url)
    else
        log('warn', ('motor indisponível (%s); a ponte segue rodando e vai tentar de novo'):format(why))
    end
end

local function describe_status(status, err)
    if status == 0 then return 'sem resposta: ' .. tostring(err or 'erro de rede') end
    if status == 401 then return 'HTTP 401: token recusado, confira lw_engine_token' end
    return 'HTTP ' .. tostring(status)
end

---------------------------------------------------------------------------
-- Eventos (ponte -> motor)
---------------------------------------------------------------------------
local last_drop_warn = 0
local function emit(ev_type, payload, coalesce_key)
    local ev = { id = uuid.v4(), type = ev_type, occurred_at = Time.iso_utc(), payload = payload }
    local dropped = queue:push(ev, coalesce_key)
    if dropped and GetGameTimer() - last_drop_warn > 30000 then
        last_drop_warn = GetGameTimer()
        log('warn', ('fila de eventos cheia (%d); descartando os mais antigos (total descartado: %d)')
            :format(cfg.event_queue_max, queue.dropped))
    end
    log('debug', ('evento %s %s'):format(ev_type, ev.id))
end

CreateThread(function()
    while true do
        if queue:ready(GetGameTimer()) then
            local batch = queue:take_batch()
            local status, body, err = http:request('POST', '/v1/bridge/events', { events = batch }, { timeout_ms = 15000 })
            if status == 200 and type(body) == 'table' then
                local removed, rejected = queue:ack(body, GetGameTimer())
                for _, r in ipairs(rejected) do
                    log('warn', ('motor rejeitou evento %s: %s'):format(tostring(r.id), tostring(r.reason)))
                end
                if removed > 0 then set_link(true) end
            else
                local d = queue:fail(GetGameTimer())
                set_link(false, describe_status(status, err))
                log('debug', ('reenvio de eventos em %dms'):format(d))
            end
        else
            Wait(200)
        end
    end
end)

---------------------------------------------------------------------------
-- Identidade e presença dos jogadores
---------------------------------------------------------------------------
local online = {} -- source -> citizenid
local position_throttle = Throttle.new(cfg.position_interval_ms)

local function on_player_loaded(player)
    local id = Qbox.identity(player)
    if not id or not id.source then return end
    online[id.source] = id.citizenid
    local coords, heading = Qbox.position(id.source)
    emit('player.loaded', {
        citizenid = id.citizenid,
        name = id.name,
        phone_number = id.phone_number,
        coords = coords or { x = 0.0, y = 0.0, z = 0.0 },
        heading = heading or 0.0,
    })
end

local function on_player_gone(src, reason)
    src = tonumber(src)
    local citizenid = src and online[src]
    if not citizenid then return end
    online[src] = nil
    position_throttle:forget(citizenid)
    emit('player.dropped', { citizenid = citizenid, reason = tostring(reason or 'desconhecido'):sub(1, 200) })
end

-- qbx_core: TriggerEvent('QBCore:Server:PlayerLoaded', self) em server/player.lua:1090
AddEventHandler('QBCore:Server:PlayerLoaded', on_player_loaded)
-- qbx_core: TriggerEvent('QBCore:Server:OnPlayerUnload', source) em server/player.lua:765 (logout/troca de personagem)
AddEventHandler('QBCore:Server:OnPlayerUnload', function(src) on_player_gone(src, 'logout') end)
-- Desconexão: usamos nosso próprio mapa source->citizenid, sem depender da ordem dos handlers do qbx_core.
AddEventHandler('playerDropped', function(reason) on_player_gone(source, reason) end)

-- Reinício da ponte com jogadores já em jogo: reemite player.loaded para ressincronizar o motor.
CreateThread(function()
    Wait(1000)
    for _, player in ipairs(Qbox.loaded_players()) do
        on_player_loaded(player)
    end
end)

-- player.position: no máximo 1 a cada lw_position_interval_ms por jogador; com o motor fora,
-- a fila mantém só a posição mais recente de cada jogador (coalescência).
CreateThread(function()
    while true do
        Wait(250)
        local now = GetGameTimer()
        for src, citizenid in pairs(online) do
            if position_throttle:allow(citizenid, now) then
                local coords, heading, net_id = Qbox.position(src)
                if coords then
                    emit('player.position', {
                        citizenid = citizenid,
                        coords = coords,
                        heading = heading,
                        in_vehicle_net_id = net_id,
                    }, 'pos:' .. citizenid)
                end
            end
        end
    end
end)

---------------------------------------------------------------------------
-- Comandos (motor -> ponte)
---------------------------------------------------------------------------
local kvp_store = {
    get = function(key)
        local raw = GetResourceKvpString(key)
        if not raw or raw == '' then return nil end
        local ok, v = pcall(json.decode, raw)
        return ok and type(v) == 'table' and v or nil
    end,
    set = function(key, value) SetResourceKvp(key, json.encode(value)) end,
    delete = function(key) DeleteResourceKvp(key) end,
}

local money = MoneyService.new({
    store = kvp_store,
    players = {
        get_source = Qbox.get_source,
        get_balance = Qbox.get_balance,
        remove = Qbox.remove,
        add = Qbox.add,
        statement = cfg.bank_statement and Qbox.statement or nil,
    },
    max_cents = cfg.money_max_cents,
    now_iso = Time.iso_utc,
    log = log,
})

dispatcher:register('money.charge_player', function(cmd) return money:execute('charge', cmd) end)
dispatcher:register('money.pay_player', function(cmd) return money:execute('pay', cmd) end)
-- Demais tipos do contrato (npc.*, phone.send_message) respondem 'rejected' / 'não implementado'
-- até as tarefas B4/C6.

-- Long-poll de comandos.
CreateThread(function()
    Wait(500)
    local failures = 0
    while true do
        local path = ('/v1/bridge/commands?after=%d&wait=%d'):format(ledger.max_seq, cfg.poll_wait_s)
        local status, body, err = http:request('GET', path, nil, { timeout_ms = (cfg.poll_wait_s + 10) * 1000 })
        if status == 200 and type(body) == 'table' and type(body.commands) == 'table' then
            failures = 0
            set_link(true)
            for _, cmd in ipairs(Dispatcher.sort(body.commands)) do
                local action, result = dispatcher:process(cmd)
                if action ~= 'skip' then
                    log('debug', ('comando %s %s -> %s (%s)'):format(tostring(cmd.type), tostring(cmd.id),
                        tostring(result.status), tostring(result.detail or '')))
                end
            end
            Wait(50)
        else
            failures = failures + 1
            set_link(false, describe_status(status, err))
            Wait(backoff.delay(failures, cfg.backoff_base_ms, cfg.backoff_max_ms))
        end
    end
end)

-- Envio dos resultados (com reenvio e backoff por comando).
CreateThread(function()
    while true do
        local due = ledger:due(GetGameTimer())
        for _, id in ipairs(due) do
            local rec = ledger:get(id)
            if rec then
                -- reported_at fixo por comando: reenvios mandam exatamente o mesmo resultado.
                rec.reported_at = rec.reported_at or Time.iso_utc()
                local body = {
                    status = rec.result.status,
                    detail = rec.result.detail,
                    data = rec.result.data,
                    reported_at = rec.reported_at,
                }
                local status, _, err = http:request('POST', '/v1/bridge/commands/' .. id .. '/result', body, { timeout_ms = 15000 })
                if status == 200 then
                    ledger:mark_reported(id)
                elseif status == 409 or status == 400 or status == 404 then
                    log('warn', ('motor recusou resultado do comando %s (HTTP %d); descartado'):format(id, status))
                    ledger:mark_reported(id)
                else
                    ledger:report_failed(id, GetGameTimer())
                    set_link(false, describe_status(status, err))
                end
            end
        end
        if #due == 0 then Wait(200) end
    end
end)

---------------------------------------------------------------------------
-- Saúde
---------------------------------------------------------------------------
CreateThread(function()
    local status, body, err = http:request('GET', '/v1/health', nil, { auth = false, timeout_ms = 5000 })
    if status == 200 and type(body) == 'table' and body.ok then
        log('info', ('motor ok (versão %s, tempo virtual %s)'):format(tostring(body.version), tostring(body.virtual_time)))
        set_link(true)
    else
        log('warn', ('health do motor falhou em %s (%s); a ponte segue rodando e enfileirando eventos')
            :format(cfg.engine_url, describe_status(status, err)))
        link_up = false
    end
end)
