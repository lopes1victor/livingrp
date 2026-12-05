-- Conversa presencial (capacidade talk): o jogador, a até lw_talk_range_m de um NPC materializado (com
-- ou sem número no diretório; o jogador não precisa de celular), abre uma caixa de texto (/falar ou
-- tecla); o texto entra no MESMO pipeline do
-- agente que o SMS usa (phone.message.inbound com channel "presencial"). A resposta volta como o
-- comando npc.say: legenda nativa (client/talk.lua) com a boca e os gestos do ped pelo mesmo tempo da legenda,
-- fala a fala, na fila do cliente; rosto, olhar e virada pelo tom (server/expression.lua -> state bag ->
-- client/expression.lua). A fala ambiente em inglês é só uma dica opcional (convar lw_talk_ambient_speech,
-- padrão 0). Com a voz no jogo ligada (server/voice.lua, capacidade voice), a fala vai com o áudio do NPC.
-- Ritmo: o relógio é o da fila do cliente. Um diálogo de várias linhas é enviado de uma vez, em ordem (um
-- talk:say por linha, sem SetTimeout no servidor); o cliente toca uma por vez com pausa entre elas.
-- A lógica fica em modules/talk/*.lua; aqui só natives e net events.
-- Convars: lw_talk_enabled (0), lw_talk_range_m (5.0), lw_talk_rate_ms (2000).
local Speech = require 'modules.talk.speech'
local Expression = require 'modules.talk.expression'
local Express = require 'server.expression'
local Talk = require 'modules.talk.service'
local Throttle = require 'modules.throttle'
local Qbox = require 'server.qbox'
local uuid = require 'modules.uuid'

local M = {}

local SESSION_TTL_MS = 60000
local MIN_RATE_MS = 500

---@param deps { emit: fun(type: string, payload: table), dispatcher: table, log: fun(level: string, msg: string), directory: table, get_citizenid: fun(src: integer): string?, get_source: fun(citizenid: string): integer?, npcs: fun(): table[], ped_net_of: fun(citizen_id: string): integer?, deliver?: fun(src: integer, data: table, speaker: table, text: string) }
---@return { speak: fun(src: integer, text: string, cam: table?): boolean, nearest: fun(src: integer): table? }
function M.start(deps)
    local enabled = GetConvarInt('lw_talk_enabled', 0) == 1
    local range_m = tonumber(GetConvar('lw_talk_range_m', tostring(Talk.DEFAULT_RANGE_M))) or Talk.DEFAULT_RANGE_M
    if range_m < 1.0 then range_m = 1.0 elseif range_m > 15.0 then range_m = 15.0 end
    -- Piso de 500 ms: 0 desligaria o throttle (o R11 do motor e o orçamento de IA ainda seguram o custo).
    local rate_ms = math.max(MIN_RATE_MS, GetConvarInt('lw_talk_rate_ms', 2000))

    -- NPC -> jogador: legenda + fala ambiente. Sempre registrado (o motor só manda se o jogador falou).
    deps.dispatcher:register('npc.say', function(cmd)
        local say, err = Speech.parse_say(cmd.payload)
        if not say then return 'rejected', 'invalid_payload:' .. tostring(err) end
        local src = deps.get_source(say.to_citizenid)
        if not src then return 'ok', 'player_offline', { shown = false } end
        local ped_net = deps.ped_net_of(say.npc_citizen_id)
        local entry = deps.directory:by_citizen(say.npc_citizen_id)
        -- Nome na legenda: o do diretório; fora dele, o que o motor mandou (speaker_name).
        local name = entry and entry.display_name or say.speaker_name
        local plan = Speech.plan(say, name)
        -- Rosto, olhar e virada pelo tom (state bag); a boca e o gesto (e a dica ambiente opcional) saem da
        -- fila de legendas do client/talk.lua (captioned), no tempo de cada legenda.
        local expressed = ped_net ~= nil and Express.express(ped_net, {
            tone = say.tone,
            speech = plan.speech,
            target_src = src,
            duration_ms = plan.total_ms + Expression.TAIL_MS,
            talking = true,
            captioned = 'target',
        }) or false
        local data = {
            ped_net_id = ped_net,
            name = name,
            parts = plan.parts,
            speech = plan.speech,
            tone = say.tone,
            expressed = expressed,
        }
        -- Voz no jogo: a entrega pede o áudio ao motor antes (sem bloquear o comando); sem ela, só legenda.
        if deps.deliver then
            deps.deliver(src, data, { citizen_id = say.npc_citizen_id, name = name }, say.text)
        else
            TriggerClientEvent('lw_bridge:talk:say', src, data)
        end
        return 'ok', nil, { shown = true, spoke = ped_net ~= nil }
    end)

    local sessions = Talk.Sessions.new({ gen_token = uuid.v4, ttl_ms = SESSION_TTL_MS })
    local open_throttle = Throttle.new(rate_ms)
    local send_throttle = Throttle.new(rate_ms)

    local function player_coords(src)
        local ped = GetPlayerPed(src)
        if not ped or ped == 0 or not DoesEntityExist(ped) then return nil end
        local c = GetEntityCoords(ped)
        return { x = c.x, y = c.y, z = c.z }
    end

    local function entry_of(cid) return deps.directory:by_citizen(cid) end

    ---Para onde o jogador olha (x, y): a câmera que o cliente mandou (só desempata entre os NPCs que o
    ---servidor já achou no alcance) ou, sem ela, a frente do ped.
    local function facing_of(src, cam)
        local f = Talk.facing(cam)
        if f then return f end
        local ped = GetPlayerPed(src)
        if not ped or ped == 0 then return nil end
        local h = math.rad(GetEntityHeading(ped))
        return { x = -math.sin(h), y = math.cos(h) }
    end

    local function target_for(src, range, cam)
        local me = player_coords(src)
        if not me then return nil, false end
        local ped = GetPlayerPed(src)
        local veh = ped and ped ~= 0 and GetVehiclePedIsIn(ped, false) or 0
        return Talk.pick_target(me, deps.npcs(), entry_of, range, { vehicle = veh, facing = facing_of(src, cam) })
    end

    local function notify(src, text)
        lib.notify(src, { title = 'Conversa', description = text, type = 'inform' })
    end

    -- Passo 1: o cliente pediu para falar. O servidor escolhe o NPC (nunca o cliente).
    RegisterNetEvent('lw_bridge:talk:open', function(cam)
        local src = source
        if not enabled or not deps.get_citizenid(src) then return end
        if not open_throttle:allow(src, GetGameTimer()) then return end
        local target = target_for(src, range_m, cam)
        if not target then
            notify(src, 'Não tem ninguém por perto para conversar.')
            return
        end
        local token = sessions:open(src, target.citizen_id, GetGameTimer())
        -- Enquanto o jogador digita, o NPC olha para ele (e vira, se estiver a pé e parado).
        local ped_net = deps.ped_net_of(target.citizen_id)
        if ped_net then Express.express(ped_net, { kind = 'listen', target_src = src }) end
        TriggerClientEvent('lw_bridge:talk:prompt', src, token, target.entry and target.entry.display_name or nil)
    end)

    ---Envia o que o jogador disse ao NPC (no mesmo pipeline do SMS).
    local function send_to(src, target, text)
        local okp, player = pcall(function() return exports.qbx_core:GetPlayer(src) end)
        local id = okp and Qbox.identity(player) or nil
        local payload, reason = Talk.message_event(id, target, text)
        if not payload then
            deps.log('warn', 'conversa presencial descartada: ' .. tostring(reason))
            return false
        end
        deps.emit('phone.message.inbound', payload)
        return true
    end

    -- Passo 2: o texto digitado. Reconfere o token e o alcance.
    RegisterNetEvent('lw_bridge:talk:say', function(token, text)
        local src = source
        if not enabled then return end
        local citizen_id, why = sessions:take(token, src, GetGameTimer())
        if not citizen_id then
            deps.log('debug', 'conversa presencial: token recusado (' .. tostring(why) .. ')')
            if why == 'token_expired' then notify(src, 'A conversa expirou. Fale de novo.') end
            return
        end
        if not send_throttle:allow(src, GetGameTimer()) then return end
        local citizenid = deps.get_citizenid(src)
        if not citizenid then return end
        -- Só a distância até o NPC da sessão (outro NPC mais perto não invalida a conversa aberta).
        local me = player_coords(src)
        local target = me and Talk.session_target(me, deps.npcs(), entry_of, citizen_id, range_m + Talk.SEND_SLACK_M) or nil
        if not target then
            notify(src, 'Você se afastou, a conversa não foi enviada.')
            return
        end
        send_to(src, target, text)
    end)

    AddEventHandler('playerDropped', function()
        local src = source
        sessions:forget(src)
        open_throttle:forget(src)
        send_throttle:forget(src)
    end)

    deps.log('info', ('conversa presencial: %s (alcance %.1f m, intervalo %d ms)'):format(enabled and 'ligada' or 'desligada', range_m, rate_ms))

    return {
        ---Fala do jogador pelo microfone (server/voice.lua): o servidor escolhe o NPC como no /falar
        ---(alcance, câmera para desempatar) e manda o texto no mesmo pipeline. false = ninguém ouviu.
        speak = function(src, text, cam)
            if not enabled or not deps.get_citizenid(src) then return false end
            local target = target_for(src, range_m, cam)
            if not target then
                notify(src, 'Não tem ninguém por perto para ouvir.')
                return false
            end
            return send_to(src, target, text)
        end,
        ---O NPC mais perto do jogador, com nome (server/voice.lua: quem fala a confirmação quando a cena
        ---não disse). nil se não há ninguém no alcance.
        nearest = function(src)
            local target = target_for(src, range_m)
            local name = target and target.entry and target.entry.display_name or nil
            if not name then return nil end
            return { name = name, ped_net_id = deps.ped_net_of(target.citizen_id) }
        end,
    }
end

return M
