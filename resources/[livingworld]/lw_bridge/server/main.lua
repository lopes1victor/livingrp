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
local dispatcher = Dispatcher.new({ ledger = ledger, now = os.time, log = log, deadline_grace_s = cfg.deadline_grace_s })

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
    if status == 0 then return 'sem resposta: ' .. tostring(err or 'network_error') end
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
local online = {}         -- source -> citizenid (jogadores ativos segundo a própria ponte)
local pending_loaded = {} -- source -> true enquanto o player.loaded espera o ped existir
local position_throttle = Throttle.new(cfg.position_interval_ms)
local LOADED_PED_WAIT_MS = 15000
-- Quem quer saber que a ponte passou a conhecer um jogador (o físico: a base do player.health_state).
local player_known_hooks = {}

local function on_player_loaded(player)
    local id = Qbox.identity(player)
    if not id or not id.source then return end
    local src, citizenid = id.source, id.citizenid
    online[src] = citizenid
    for _, hook in ipairs(player_known_hooks) do
        local ok, err = pcall(hook, src)
        if not ok then log('warn', 'player conhecido: ' .. tostring(err)) end
    end
    pending_loaded[src] = true
    CreateThread(function()
        -- Não inventa posição: espera o ped existir (até 15 s). Sem ped, envia sem coords/heading
        -- (campos opcionais no contrato) em vez de {0,0,0}.
        local coords, heading = Qbox.position(src)
        local waited = 0
        while not coords and waited < LOADED_PED_WAIT_MS do
            Wait(500)
            waited = waited + 500
            if online[src] ~= citizenid then return end -- saiu antes de carregar: nada a enviar
            coords, heading = Qbox.position(src)
        end
        if online[src] ~= citizenid or not pending_loaded[src] then return end
        pending_loaded[src] = nil
        emit('player.loaded', {
            citizenid = citizenid,
            name = id.name,
            -- O contrato exige o campo; personagem sem número vai como "" (nunca some do JSON).
            phone_number = id.phone_number or '',
            coords = coords,
            heading = coords and heading or nil,
        })
    end)
end

-- Serviço do painel do governo (criado mais abaixo): a saída do jogador esquece as janelas do limite.
local gov_service

local function on_player_gone(src, reason)
    src = tonumber(src)
    local citizenid = src and online[src]
    if not citizenid then return end
    online[src] = nil
    position_throttle:forget(citizenid)
    if gov_service then gov_service:forget(citizenid) end
    if pending_loaded[src] then
        -- O player.loaded nem chegou a ser emitido: não emite um dropped órfão.
        pending_loaded[src] = nil
        return
    end
    emit('player.dropped', { citizenid = citizenid, reason = tostring(reason or 'desconhecido'):sub(1, 200) })
end

---Jogador ativo para comandos de dinheiro: online no qbx_core E no mapa da ponte.
---O mapa da ponte sai no OnPlayerUnload, fechando a janela de 200 ms do Logout do qbx_core
---(player.lua:765-768) em que QBX.Players ainda tem o jogador, mas o PlayerData não será salvo.
local function active_source(citizenid)
    local src = Qbox.get_source(citizenid)
    if src and online[src] == citizenid then return src end
    return nil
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
            if not pending_loaded[src] and position_throttle:allow(citizenid, now) then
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
        get_source = active_source,
        get_balance = Qbox.get_balance,
        remove = Qbox.remove,
        add = Qbox.add,
        persist = Qbox.persist,
        statement = cfg.bank_statement and Qbox.statement or nil,
    },
    max_cents = cfg.money_max_cents,
    now_iso = Time.iso_utc,
    log = log,
})

-- replay: o resultado gravado da idempotency_key vence o deadline (comando reentregue após reinício).
dispatcher:register('money.charge_player', function(cmd) return money:execute('charge', cmd) end,
    { replay = function(cmd) return money:replay('charge', cmd) end })
dispatcher:register('money.pay_player', function(cmd) return money:execute('pay', cmd) end,
    { replay = function(cmd) return money:replay('pay', cmd) end })

-- Limpeza do KVP money:* — apaga registros 'done' mais velhos que lw_money_kvp_ttl_days.
-- 'applying' nunca é apagado. O TTL deve ser maior que o tempo em que o motor pode reentregar
-- um comando com a mesma idempotency_key.
CreateThread(function()
    Wait(60000)
    while true do
        local ttl_s = cfg.money_kvp_ttl_days * 86400
        local now = os.time()
        local keys, removed = {}, 0
        local handle = StartFindKvp(MoneyService.KEY_PREFIX)
        if handle ~= -1 then
            local key
            repeat
                key = FindKvp(handle)
                if key then keys[#keys + 1] = key end
            until not key
            EndFindKvp(handle)
        end
        for i, key in ipairs(keys) do
            if MoneyService.should_purge(kvp_store.get(key), now, ttl_s) then
                DeleteResourceKvp(key)
                removed = removed + 1
            end
            if i % 200 == 0 then Wait(0) end
        end
        if removed > 0 then log('info', ('KVP: %d idempotency_key antigas removidas'):format(removed)) end
        Wait(6 * 3600 * 1000)
    end
end)

-- Telefonia (npwd): phone.send_message, phone.suggest_contact, onMessage/onCall dos números de NPC.
local phone = require('server.phone').start({ http = http, emit = emit, dispatcher = dispatcher, store = kvp_store, log = log,
    get_source = active_source })
-- Orquestrador físico (npc.materialize / npc.drive_to / npc.dematerialize; ADR 0002):
-- comandos assíncronos, dedupe persistido em KVP, limpeza de órfãos no start.
local physical = require('server.physical.main')
physical.start({
    dispatcher = dispatcher, emit = emit, log = log, store = kvp_store,
    get_source = Qbox.get_source, position_interval_ms = cfg.position_interval_ms,
    -- player.health_state (capacidade confront): citizenid de quem mudou de estado, pelo mapa da ponte
    get_citizenid = function(src) return online[tonumber(src)] end,
    -- legenda do segurança a pé (Task E): nome do diretório de números
    name_of = function(cid)
        local e = phone.directory:by_citizen(cid)
        return e and e.display_name or nil
    end,
})
-- B3 (#133): a base do player.health_state sai quando o jogador entra no mapa (login ou a
-- ressincronização de quem já estava dentro, depois do Wait(1000) abaixo).
player_known_hooks[#player_known_hooks + 1] = physical.on_player_known
-- npc.wait_for_player responde 'rejected' / 'não implementado' até a F2-09.
-- Painel do governador (/governo; ADR 0011 §5, contrato v0.5), só com lw_gov_enabled. O citizenid
-- de quem clica vem do mapa da própria ponte (source -> citizenid), nunca do cliente.
gov_service = require('server.gov').start({
    emit = emit, dispatcher = dispatcher, log = log,
    get_citizenid = function(src) return online[tonumber(src)] end,
    get_source = active_source,
})

-- Conversa presencial (/falar) e comando npc.say (capacidade talk). O diretório de números vem da telefonia
-- e os NPCs materializados do orquestrador físico.
-- Voz no jogo (capacidade voice): o áudio do NPC passa pela ponte e o microfone do jogador entra na conversa.
local talk_api
local voice = require('server.voice').start({
    http = http, log = log,
    get_citizenid = function(src) return online[tonumber(src)] end,
    speak = function(src, text, cam) return talk_api ~= nil and talk_api.speak(src, text, cam) end,
    nearest = function(src) return talk_api ~= nil and talk_api.nearest(src) or nil end,
})
-- Agenda do governador no gabinete (capacidade gov_agenda): o visitante que espera o governador entra
-- na conversa presencial junto dos NPCs do orquestrador físico (o do gabinete primeiro na fala).
local agenda = require('server.agenda').start({
    http = http, log = log,
    get_citizenid = function(src) return online[tonumber(src)] end,
})
talk_api = require('server.talk').start({
    http = http, emit = emit, dispatcher = dispatcher, log = log, directory = phone.directory,
    get_citizenid = function(src) return online[tonumber(src)] end,
    get_source = active_source,
    npcs = function()
        local out = physical.npcs()
        for _, n in ipairs(agenda.npcs()) do out[#out + 1] = n end
        return out
    end,
    ped_net_of = function(cid) return agenda.ped_net_of(cid) or physical.ped_net_of(cid) end,
    deliver = voice.deliver,
})

-- Cenas da história (capacidade story; prólogo "A Posse"): story.scene, escolhas e /lw_prologo do admin.
require('server.story').start({
    emit = emit, dispatcher = dispatcher, log = log, voice = voice,
    get_citizenid = function(src) return online[tonumber(src)] end,
    get_source = active_source,
})

-- Locais do governo (residência oficial e palácio; lw_places_enabled): o motor diz quem é o governador.
require('server.places').start({
    http = http, log = log,
    get_citizenid = function(src) return online[tonumber(src)] end,
})

-- Reconhecimento do governador na rua (capacidade recognition): o motor decide, a ponte executa.
require('server.recognition').start({
    http = http, log = log,
    get_citizenid = function(src) return online[tonumber(src)] end,
})

-- Relógio do jogo = hora virtual do motor (opt-in; conflita com recursos de clima/tempo).
if cfg.sync_game_clock then
    require('server.clock_sync').start({ http = http, log = log, interval_s = cfg.sync_game_clock_s })
end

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
                        tostring(result.status), tostring(result.detail or 'none'))) -- só log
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
