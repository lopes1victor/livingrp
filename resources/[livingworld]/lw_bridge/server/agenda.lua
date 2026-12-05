-- Agenda do governador no gabinete (capacidade gov_agenda; ADR 0018 §2.4), lado servidor.
-- O motor diz quem espera o governador no gabinete agora (GET /v1/bridge/agenda); aqui só se pergunta,
-- manda o visitante ao cliente do governador, confere o ped que o cliente criou (modelo e ponto do
-- gabinete, lidos por natives do servidor) e o registra para a conversa presencial (/falar). Com as
-- coordenadas que o SERVIDOR lê, o governador a até 3 m do visitante conta como presente
-- (POST /v1/bridge/agenda/attend). Nada de regra aqui: quem vem, quando e a falta são do motor.
-- Convars: lw_gov_agenda_enabled (0; use `setr`, o cliente também lê) e lw_places_enabled (1: o gabinete
-- só existe com os locais do governo). No motor: LW_GOV_AGENDA_ENABLED=true e `gov_agenda` em
-- LW_BRIDGE_CAPABILITIES.
local Visitor = require 'modules.agenda.visitor'
local Config = require 'modules.places.config'

local M = {}

local visitors = {} -- [src] = { citizen_id, meeting_id, ped } (ped conferido)

---NPCs visitantes com ped, no formato do orquestrador físico (para a conversa presencial).
---@return table[]
function M.npcs()
    local out = {}
    for _, v in pairs(visitors) do
        if v.ped and DoesEntityExist(v.ped) then
            local c = GetEntityCoords(v.ped)
            out[#out + 1] = { citizen_id = v.citizen_id, coords = { x = c.x, y = c.y, z = c.z }, vehicle = 0 }
        end
    end
    return out
end

---Net id do ped do visitante (nil se não há).
---@param citizen_id string
---@return integer?
function M.ped_net_of(citizen_id)
    for _, v in pairs(visitors) do
        if v.citizen_id == citizen_id and v.ped and DoesEntityExist(v.ped) then return NetworkGetNetworkIdFromEntity(v.ped) end
    end
    return nil
end

local function hash32(h) return h & 0xFFFFFFFF end

---@param deps { http: table, log: fun(level: string, msg: string), get_citizenid: fun(src: integer): string? }
function M.start(deps)
    if GetConvarInt('lw_gov_agenda_enabled', 0) ~= 1 then
        deps.log('info', 'agenda do governador no gabinete: desligada (lw_gov_agenda_enabled 0)')
        return M
    end
    if GetConvarInt('lw_places_enabled', 0) ~= 1 then
        deps.log('warn', 'agenda do governador no gabinete: exige lw_places_enabled 1 (o gabinete); desligada')
        return M
    end

    local next_at = {}  -- [src] = GetGameTimer() da próxima pergunta
    local busy = {}     -- [src] = pergunta em curso
    local sent = {}     -- [src] = visitante mandado ao cliente
    local attended = {} -- [meeting_id] = true (já contado)
    local hold_all = 0
    local warned = false

    local function point()
        local office = Config.pick_office(GetConvar('lw_places_office', 'arcadius'))
        return office.visitor
    end

    local function forget(src)
        local v = visitors[src]
        if v and v.ped and DoesEntityExist(v.ped) then DeleteEntity(v.ped) end
        visitors[src] = nil
    end

    local function push(src, visitor)
        if not Visitor.changed(sent[src], visitor) then return end
        sent[src] = visitor
        local v = visitors[src]
        if v and (not visitor or visitor.meeting_id ~= v.meeting_id) then visitors[src] = nil end
        TriggerClientEvent('lw_bridge:agenda:visitor', src, visitor)
    end

    local function ask(src, citizenid)
        busy[src] = true
        CreateThread(function()
            local status, body = deps.http:request('GET', '/v1/bridge/agenda?citizenid=' .. citizenid, nil,
                { timeout_ms = Visitor.HTTP_TIMEOUT_MS })
            busy[src] = nil
            local state = status == 200 and Visitor.parse_state(body) or nil
            local wait_ms = Visitor.next_poll_ms(status, state)
            if status == 401 or status == 404 then
                hold_all = GetGameTimer() + wait_ms
                if not warned then
                    warned = true
                    deps.log('warn', ('agenda do governador: motor respondeu %s; perguntas suspensas por %d s')
                        :format(tostring(status), wait_ms // 1000))
                end
            elseif status == 200 then
                warned = false
            end
            next_at[src] = GetGameTimer() + wait_ms
            if not state or not GetPlayerName(src) then return end
            push(src, state.governor and state.visitor or nil)
        end)
    end

    local function attend(src, citizenid, v)
        attended[v.meeting_id] = true
        CreateThread(function()
            local status, body = deps.http:request('POST', '/v1/bridge/agenda/attend',
                { citizenid = citizenid, meeting_id = v.meeting_id }, { timeout_ms = Visitor.HTTP_TIMEOUT_MS })
            if status ~= 200 or type(body) ~= 'table' or body.ok ~= true then
                attended[v.meeting_id] = nil -- tenta de novo na próxima volta
                if status ~= 200 then deps.log('warn', ('agenda: comparecimento recusado pelo motor (%s)'):format(tostring(status))) end
                return
            end
            -- O motor já sabe; o cliente troca a cena (sem esperar a próxima pergunta).
            local s = sent[src]
            if s and s.meeting_id == v.meeting_id then
                local held = {}
                for k, val in pairs(s) do held[k] = val end
                held.status = 'held'
                push(src, held)
            end
        end)
    end

    CreateThread(function()
        while true do
            Wait(1000)
            local now = GetGameTimer()
            for _, id in ipairs(GetPlayers()) do
                local src = tonumber(id)
                local citizenid = src and deps.get_citizenid(src)
                if citizenid then
                    if now >= hold_all and not busy[src] and now >= (next_at[src] or 0) then ask(src, citizenid) end
                    -- Comparecimento: coordenadas lidas aqui, nunca do cliente.
                    local v, s = visitors[src], sent[src]
                    if v and s and s.meeting_id == v.meeting_id and not attended[v.meeting_id] and DoesEntityExist(v.ped) then
                        local gp = GetPlayerPed(src)
                        if gp and gp ~= 0 then
                            local g, p = GetEntityCoords(gp), GetEntityCoords(v.ped)
                            if Visitor.attending(s, { x = g.x, y = g.y, z = g.z }, { x = p.x, y = p.y, z = p.z }) then attend(src, citizenid, v) end
                        end
                    end
                end
            end
        end
    end)

    -- O cliente criou o ped do visitante: confere e registra para a conversa presencial.
    RegisterNetEvent('lw_bridge:agenda:spawned', function(report)
        local src = source
        local s = sent[src]
        if not s then return end
        local net_id = type(report) == 'table' and math.tointeger(report.net_id) or nil
        local ent = net_id and net_id > 0 and NetworkGetEntityFromNetworkId(net_id) or 0
        local seen
        if ent ~= 0 and DoesEntityExist(ent) then
            local c = GetEntityCoords(ent)
            seen = { exists = true, owned = NetworkGetEntityOwner(ent) == src, model = hash32(GetEntityModel(ent)), coords = { x = c.x, y = c.y, z = c.z } }
        end
        local ok, why = Visitor.check_report(s, { meeting_id = type(report) == 'table' and report.meeting_id or nil, net_id = net_id }, seen, point(), hash32(GetHashKey(s.ped_model)))
        if not ok then
            deps.log('warn', ('agenda: ped do visitante recusado (%s)'):format(why or '?'))
            return
        end
        visitors[src] = { citizen_id = s.citizen_id, meeting_id = s.meeting_id, ped = ent }
    end)

    -- O cliente apagou o ped (reunião encerrada ou governador longe).
    RegisterNetEvent('lw_bridge:agenda:gone', function()
        visitors[source] = nil
    end)

    AddEventHandler('playerDropped', function()
        local src = source
        forget(src)
        next_at[src], busy[src], sent[src] = nil, nil, nil
    end)

    deps.log('info', 'agenda do governador no gabinete: ligada')
    return M
end

return M
