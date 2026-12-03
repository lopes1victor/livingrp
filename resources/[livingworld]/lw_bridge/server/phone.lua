-- Telefonia do NPC via npwd (ADR 0003; CONTRACT.md v0.1 §1, §2 e §4).
-- Usa SOMENTE exports públicos (confirmados no npwd 3.15.1-beta.2 instalado,
-- resources/[npwd]/npwd/dist/game/server/server.js):
--   exports.npwd:onMessage(number, cb)   l. ~54175  (um cb por número; novo registro sobrescreve)
--   exports.npwd:onCall(number, cb)      l. ~52314  (handlers ACUMULAM; limpos só no stop do recurso)
--   exports.npwd:emitMessage({...})      l. ~55663  (engole erros; delivered = "aceito pelo npwd")
--   exports.npwd:getPlayerData({...})    l. ~55629
--   exports.qbx_core:GetPlayer(src) / GetPlayerByPhone(number) (qbx_core server/functions.lua)
-- Cliente: exports.npwd:fillNewContact e exports.qbx_npwd:HasPhone (client/phone.lua).
-- Nada de npwd/qbx_npwd é editado e nenhuma tabela npwd_* é escrita pela ponte.
local PhoneConfig = require 'modules.phone.config'
local Number = require 'modules.phone.number'
local Directory = require 'modules.phone.directory'
local Registry = require 'modules.phone.registry'
local Inbound = require 'modules.phone.inbound'
local PhoneService = require 'modules.phone.service'
local Acks = require 'modules.phone.acks'
local uuid = require 'modules.uuid'
local Qbox = require 'server.qbox'

local M = {}

---@param deps { http: table, emit: fun(type: string, payload: table), dispatcher: table, store: table, log: fun(level: string, msg: string), get_source?: fun(citizenid: string): integer? }
function M.start(deps)
    local http, emit, dispatcher, store, log = deps.http, deps.emit, deps.dispatcher, deps.store, deps.log
    local pcfg = PhoneConfig.load(GetConvar, GetConvarInt)
    local directory = Directory.new()
    local registry = Registry.new()
    local acks = Acks.new(uuid.v4)

    local function npwd_started()
        return GetResourceState('npwd') == 'started'
    end

    ---Jogador pelo source (personagem carregado no qbx_core).
    local function player_from_source(src)
        src = tonumber(src)
        if not src then return nil end
        local ok, player = pcall(function() return exports.qbx_core:GetPlayer(src) end)
        local pd = ok and type(player) == 'table' and player.PlayerData
        if type(pd) ~= 'table' or type(pd.citizenid) ~= 'string' then return nil end
        return { citizenid = pd.citizenid, phone_number = type(pd.charinfo) == 'table' and pd.charinfo.phone or nil }
    end

    -----------------------------------------------------------------------
    -- Entrada: jogador -> número de NPC
    -----------------------------------------------------------------------
    -- Chamado pelo npwd DEPOIS de gravar a mensagem. Retorna rápido: só enfileira o evento
    -- (a fila da ponte faz o retry). O id do evento é gerado uma vez no emit.
    local function on_message(ctx)
        local ok, err = pcall(function()
            local player = player_from_source(type(ctx) == 'table' and ctx.source)
            if not player then
                log('warn', 'mensagem para NPC de um source sem personagem carregado; descartada')
                return
            end
            local payload, why = Inbound.message_event(ctx, player, directory)
            if not payload then
                log('warn', 'mensagem para NPC descartada: ' .. tostring(why))
                return
            end
            emit('phone.message.inbound', payload)
        end)
        if not ok then log('error', 'handler onMessage falhou: ' .. tostring(err)) end
    end

    -- Ligação para NPC (MVP): SMS fixo pedindo texto + next() (o npwd responde "indisponível" uma vez).
    -- O handler SEMPRE chama next(): sem next/exit a ligação do jogador fica pendurada.
    local function on_call(ctx)
        local ok, err = pcall(function()
            local receiver = Number.normalize(type(ctx) == 'table' and ctx.receiverNumber)
            local entry = receiver and directory:lookup(receiver)
            if not entry then return end -- número saiu da lista: segue o fluxo normal do npwd
            local caller = type(ctx.incomingCaller) == 'table' and ctx.incomingCaller or nil
            ctx.reply(pcfg.call_reply)
            local player = player_from_source(caller and caller.source)
            local payload, why = Inbound.call_event(player, caller, entry.number)
            if payload then
                emit('phone.call.inbound', payload)
            else
                log('warn', 'ligação para NPC sem evento: ' .. tostring(why))
            end
        end)
        if not ok then log('error', 'handler onCall falhou: ' .. tostring(err)) end
        local okn, errn = pcall(function() ctx.next() end)
        if not okn then log('error', 'onCall: next() falhou: ' .. tostring(errn)) end
    end

    local function register_all()
        if not npwd_started() then return end
        local count = 0
        for _, item in ipairs(registry:plan(directory:numbers())) do
            if item.message then
                local ok, e = pcall(function() exports.npwd:onMessage(item.number, on_message) end)
                if ok then registry:mark('message', item.number) else
                    log('error', ('onMessage(%s) falhou: %s'):format(item.number, tostring(e)))
                end
            end
            if item.call then
                local ok, e = pcall(function() exports.npwd:onCall(item.number, on_call) end)
                if ok then registry:mark('call', item.number) else
                    log('error', ('onCall(%s) falhou: %s'):format(item.number, tostring(e)))
                end
            end
            count = count + 1
        end
        if count > 0 then log('info', ('npwd: onMessage/onCall registrados para %d número(s) de NPC'):format(count)) end
    end

    -- Guarda de colisão: número de NPC não pode pertencer a jogador online.
    local function number_taken(n)
        local ok, p = pcall(function() return exports.qbx_core:GetPlayerByPhone(n) end)
        if ok and p then return true end
        if npwd_started() then
            local ok2, d = pcall(function() return exports.npwd:getPlayerData({ phoneNumber = n }) end)
            if ok2 and type(d) == 'table' then return true end
        end
        return false
    end

    local function refresh()
        local status, body = http:request('GET', '/v1/bridge/npc-numbers', nil, { timeout_ms = 15000 })
        if status ~= 200 or type(body) ~= 'table' then
            log('debug', ('npc-numbers indisponível (HTTP %s); mantida a lista atual (%d números)')
                :format(tostring(status), #directory:numbers()))
            return false
        end
        local entries, problems = Directory.parse(body)
        for _, p in ipairs(problems) do log('warn', 'npc-numbers: ' .. p) end
        if not entries then return false end
        -- Só confere colisão para números novos (a faixa 5550 não é gerada pelo qbx_core).
        local kept, taken = Directory.filter(entries, function(n)
            return not directory:lookup(n) and number_taken(n)
        end)
        for _, n in ipairs(taken) do
            log('error', ('número de NPC %s já pertence a um jogador; não registrado'):format(n))
        end
        local added, removed = directory:replace(kept)
        if #added > 0 or #removed > 0 then
            log('info', ('números de NPC: %d ativos (+%d / -%d)'):format(#directory:numbers(), #added, #removed))
        end
        register_all()
        return true
    end

    CreateThread(function()
        Wait(1000)
        while true do
            refresh()
            Wait(pcfg.refresh_s * 1000)
        end
    end)

    -- npwd reiniciou: os mapas de onMessage/onCall dele voltaram vazios.
    AddEventHandler('onServerResourceStart', function(res)
        if res ~= 'npwd' then return end
        registry:reset()
        CreateThread(function()
            Wait(500)
            if not refresh() then register_all() end
        end)
    end)
    AddEventHandler('onServerResourceStop', function(res)
        if res == 'npwd' then registry:reset() end
    end)

    -----------------------------------------------------------------------
    -- Comandos: phone.send_message e phone.suggest_contact
    -----------------------------------------------------------------------
    local function suggest_roundtrip(src, contact)
        local p = promise.new()
        local token = acks:open(src, function(v) p:resolve(v) end)
        SetTimeout(pcfg.contact_timeout_ms, function()
            if acks:cancel(token) then p:resolve(nil) end
        end)
        TriggerClientEvent('lw_bridge:phone:suggestContact', src, token, contact)
        local r = Citizen.Await(p)
        if r == nil then return nil, 'client_timeout' end
        return r == true
    end

    -- Resposta do cliente: só o mesmo jogador que recebeu o pedido pode confirmar o token.
    RegisterNetEvent('lw_bridge:phone:suggestContactAck', function(token, shown)
        acks:resolve(token, source, shown == true)
    end)

    local service = PhoneService.new({
        store = store,
        directory = directory,
        npwd = {
            available = npwd_started,
            emit_message = function(sender, target, text)
                exports.npwd:emitMessage({ senderNumber = sender, targetNumber = target, message = text })
            end,
        },
        players = {
            -- jogador ativo segundo a ponte (online no qbx_core E no mapa da ponte), quando fornecido
            get_source = deps.get_source or Qbox.get_source,
            get_phone = function(src)
                local p = player_from_source(src)
                return p and p.phone_number
            end,
        },
        contacts = { suggest = suggest_roundtrip },
        now = os.time,
        log = log,
    })

    -- replay: o resultado gravado no KVP vence o deadline (comando reentregue após reinício).
    dispatcher:register('phone.send_message', function(cmd) return service:send_message(cmd) end,
        { replay = function(cmd) return service:recorded(cmd) end })
    -- PENDÊNCIA: a ida e volta ao cliente bloqueia a thread do long-poll por até
    -- lw_phone_contact_timeout_ms (10 s). O dispatcher atual não aceita resultado diferido; quando a
    -- infraestrutura assíncrona de comandos (orquestrador físico) existir, migrar este handler para ela.
    dispatcher:register('phone.suggest_contact', function(cmd) return service:suggest_contact(cmd) end)

    -- Limpeza periódica dos registros de dedupe no KVP: 1 min após o start e depois a cada 6 h.
    -- Expirados são apagados; malformados são só logados (apagar poderia reabrir um reenvio).
    CreateThread(function()
        Wait(60000)
        while true do
            local keys = {}
            local h = StartFindKvp(PhoneService.KEY_PREFIX)
            if h and h ~= -1 then
                while true do
                    local k = FindKvp(h)
                    if not k then break end
                    keys[#keys + 1] = k
                end
                EndFindKvp(h)
            end
            local now, removed, malformed = os.time(), 0, 0
            for i, k in ipairs(keys) do
                local kind = PhoneService.classify(store.get(k), now, pcfg.dedupe_ttl_s)
                if kind == 'expired' then
                    store.delete(k)
                    removed = removed + 1
                elseif kind == 'malformed' then
                    malformed = malformed + 1
                    log('warn', ('telefonia: registro de dedupe malformado no KVP (%s); mantido'):format(k))
                end
                if i % 200 == 0 then Wait(0) end
            end
            if removed > 0 then log('info', ('telefonia: %d registro(s) de dedupe expirados removidos'):format(removed)) end
            if malformed > 0 then log('warn', ('telefonia: %d registro(s) de dedupe malformados'):format(malformed)) end
            Wait(6 * 3600 * 1000)
        end
    end)

    return { service = service, directory = directory }
end

return M
