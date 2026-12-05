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
-- Sem NPC materializado no alcance, com lw_talk_ambient_enabled 1 (capacidade ambient_talk no motor), o alvo é o
-- pedestre ambiente mais perto (vivo, humano, a pé, sem dono: nem jogador, nem de missão, nem de outro recurso):
-- o motor devolve a fala de um diálogo de roteiro de 3 a 4 falas (sem IA, sem adoção). A legenda vai para todo
-- jogador a até 60 m do ped (talk:say com tom; a fila do cliente dá o ritmo e toca boca e gesto, captioned = 'all').
-- As falas seguintes vêm nas respostas do jogador (estado por jogador + ped) ou, depois de uma janela de silêncio,
-- entram sozinhas na fila.
-- Convars: lw_talk_enabled (0), lw_talk_range_m (5.0), lw_talk_rate_ms (2000), lw_talk_ambient_enabled (0).
local Speech = require 'modules.talk.speech'
local Expression = require 'modules.talk.expression'
local Express = require 'server.expression'
local Talk = require 'modules.talk.service'
local Ambient = require 'modules.talk.ambient'
local Text = require 'modules.phone.text'
local Throttle = require 'modules.throttle'
local Qbox = require 'server.qbox'
local uuid = require 'modules.uuid'

local M = {}

local SESSION_TTL_MS = 60000
local MIN_RATE_MS = 500

---@param deps { http?: table, emit: fun(type: string, payload: table), dispatcher: table, log: fun(level: string, msg: string), directory: table, get_citizenid: fun(src: integer): string?, get_source: fun(citizenid: string): integer?, npcs: fun(): table[], ped_net_of: fun(citizen_id: string): integer?, deliver?: fun(src: integer, data: table, speaker: table, text: string) }
---@return { speak: fun(src: integer, text: string, cam: table?): boolean, nearest: fun(src: integer): table? }
function M.start(deps)
    local enabled = GetConvarInt('lw_talk_enabled', 0) == 1
    local range_m = tonumber(GetConvar('lw_talk_range_m', tostring(Talk.DEFAULT_RANGE_M))) or Talk.DEFAULT_RANGE_M
    if range_m < 1.0 then range_m = 1.0 elseif range_m > 15.0 then range_m = 15.0 end
    -- Piso de 500 ms: 0 desligaria o throttle (o R11 do motor e o orçamento de IA ainda seguram o custo).
    local rate_ms = math.max(MIN_RATE_MS, GetConvarInt('lw_talk_rate_ms', 2000))
    local ambient_on = GetConvarInt('lw_talk_ambient_enabled', 0) == 1 and deps.http ~= nil
    local ambient_hold = {}   -- [src] = até quando (ms) não chama o motor por este jogador
    local convos = Ambient.Convos.new()
    local animal_groups = ambient_on and Ambient.animal_groups(joaat) or {}

    -- NPC -> jogador: legenda + fala ambiente. Sempre registrado (o motor só manda se o jogador falou).
    deps.dispatcher:register('npc.say', function(cmd)
        local say, err = Speech.parse_say(cmd.payload)
        if not say then return 'rejected', 'invalid_payload:' .. tostring(err) end
        local src = deps.get_source(say.to_citizenid)
        if not src then return 'ok', 'player_offline', { shown = false } end
        -- Fala de espera (VOZ-02): só existe com a voz da ponte ligada; sem ela, não há o que esconder.
        if say.filler and not deps.deliver then return 'ok', 'filler_no_voice', { shown = false, spoke = false } end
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
        -- A fala de espera sem voz ligada, ou sem áudio pronto a tempo, é descartada (server/voice.lua).
        if deps.deliver then
            local delivered = deps.deliver(src, data, { citizen_id = say.npc_citizen_id, name = name }, say.text, say.filler)
            if say.filler and delivered == false then return 'ok', 'filler_dropped', { shown = false, spoke = false } end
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

    ---Pedestres ambientes perto do jogador, lidos no servidor (OneSync). Nada vem do cliente.
    local function ambient_target(src)
        if not ambient_on then return nil end
        local me_ped = GetPlayerPed(src)
        if not me_ped or me_ped == 0 then return nil end
        local me = GetEntityCoords(me_ped)
        local bucket = GetPlayerRoutingBucket(src)
        local cands = {}
        for _, ped in ipairs(GetAllPeds()) do
            if ped ~= me_ped and DoesEntityExist(ped) and GetEntityRoutingBucket(ped) == bucket then
                local d = #(GetEntityCoords(ped) - me)
                if d <= range_m then
                    local pop = GetEntityPopulationType(ped)
                    local okg, group = pcall(GetPedRelationshipGroupHash, ped)
                    cands[#cands + 1] = {
                        net = NetworkGetNetworkIdFromEntity(ped), dist = d,
                        alive = GetEntityHealth(ped) > 0,
                        human = okg and not Ambient.is_animal_group(group, animal_groups), -- cão, pombo etc. ficam de fora
                        ambient = pop ~= nil and pop >= 1 and pop <= 5,                    -- 6/7 = permanente/missão
                        script_free = GetEntityScript(ped) == nil,                          -- criado por outro recurso: fora
                        in_vehicle = GetVehiclePedIsIn(ped, false) ~= 0,
                        player = IsPedAPlayer(ped),
                    }
                end
            end
        end
        return Ambient.pick(cands, range_m)
    end

    ---Apresenta a fala do pedestre: a legenda vai para todo jogador a até 60 m do ped (a fila do cliente
    ---dá o ritmo e toca boca e gesto com cada legenda; captioned = 'all'), sem boca ou gesto em dobro.
    local function present_ambient(src, net, reply, ped)
        local plan = Speech.plan({ text = reply.line, tone = reply.tone }, Ambient.LABEL)
        local expressed = Express.express(net, {
            tone = reply.tone, speech = plan.speech, target_src = src,
            duration_ms = plan.total_ms + Expression.TAIL_MS, talking = true, captioned = 'all',
        }) or false
        local c = GetEntityCoords(ped)
        local bucket = GetEntityRoutingBucket(ped)
        local players = {}
        for _, id in ipairs(GetPlayers()) do
            local pped = GetPlayerPed(id)
            -- Só no mesmo routing bucket do ped (como server/physical/main.lua).
            if pped and pped ~= 0 and DoesEntityExist(pped) and GetPlayerRoutingBucket(id) == bucket then
                local pc = GetEntityCoords(pped)
                players[#players + 1] = { src = tonumber(id), coords = { x = pc.x, y = pc.y, z = pc.z } }
            end
        end
        for _, to in ipairs(Ambient.neighbors({ x = c.x, y = c.y, z = c.z }, players, Ambient.SPEECH_RANGE_M, src)) do
            TriggerClientEvent('lw_bridge:talk:say', to, {
                ped_net_id = net, name = Ambient.LABEL, parts = plan.parts, speech = plan.speech, tone = reply.tone, expressed = expressed,
            })
        end
        return plan
    end

    ---Pede a fala ao motor e apresenta. text vazio = encadeamento sem o jogador.
    local function ambient_say(src, net, text, chained)
        local ped = NetworkGetEntityFromNetworkId(net)
        local me = player_coords(src)
        if not ped or ped == 0 or not DoesEntityExist(ped) or not me then return end
        local c = GetEntityCoords(ped)
        if #(vector3(c.x, c.y, c.z) - vector3(me.x, me.y, me.z)) > range_m + Talk.SEND_SLACK_M then
            convos:forget(src, net)
            if not chained then notify(src, 'Você se afastou, a conversa não foi enviada.') end
            return
        end
        local citizenid = deps.get_citizenid(src)
        if not citizenid or GetGameTimer() < (ambient_hold[src] or 0) then return end
        -- Um pedido por vez por par jogador + ped: o encadeamento automático e a resposta do jogador não
        -- saem juntos com o mesmo passo (o segundo disparo é descartado).
        if not convos:try_begin(src, net, GetGameTimer()) then return end
        local body = { citizenid = citizenid, coords = me, text = text }
        body.dialogue = convos:next_ref(src, net, GetGameTimer())
        CreateThread(function()
            local status, resp = deps.http:request('POST', '/v1/bridge/ambient-talk', body, { timeout_ms = Ambient.HTTP_TIMEOUT_MS })
            convos:finish(src, net)
            local hold = Ambient.hold_for(status)
            if hold > 0 then ambient_hold[src] = GetGameTimer() + hold end
            if status ~= 200 then
                if not chained then notify(src, 'A pessoa não quer conversar agora.') end
                return
            end
            local reply, why = Ambient.parse_reply(resp)
            if not reply then
                if why == 'dialogue_unknown' then
                    convos:forget(src, net) -- a próxima fala abre um diálogo novo (nada de ped mudo até o TTL)
                elseif why == 'rate_limited' then
                    ambient_hold[src] = GetGameTimer() + math.max(1, math.floor(tonumber(type(resp) == 'table' and resp.retry_after_s) or 5)) * 1000
                    if not chained then notify(src, 'A pessoa não quer conversar agora.') end
                end
                return
            end
            if not DoesEntityExist(ped) then return end
            local plan = present_ambient(src, net, reply, ped)
            local ver = convos:record(src, net, reply, GetGameTimer())
            if ver then
                -- Jogador calado: a próxima fala do mesmo diálogo entra na fila do cliente depois da
                -- janela de silêncio (o timer só decide se o jogador falou; quem dá o ritmo é a fila).
                SetTimeout(plan.total_ms + Ambient.CHAIN_MS, function()
                    if convos:chain_valid(src, net, ver) then ambient_say(src, net, '', true) end
                end)
            end
        end)
    end

    ---Reserva: sem NPC materializado, abre a conversa com o pedestre ambiente mais perto (false = nenhum).
    local function open_ambient(src)
        if not ambient_on then return false end
        -- Motor sem a capacidade (404/401) ou limite de falas: nada de caixa de texto muda; o ped dispensa na hora.
        if GetGameTimer() < (ambient_hold[src] or 0) then
            if ambient_target(src) then
                notify(src, 'A pessoa não quer conversar agora.')
                return true
            end
            return false
        end
        local amb = ambient_target(src)
        if not amb then return false end
        local token = sessions:open(src, Ambient.key(amb.net), GetGameTimer())
        Express.express(amb.net, { kind = 'listen', target_src = src })
        TriggerClientEvent('lw_bridge:talk:prompt', src, token, Ambient.LABEL)
        return true
    end

    -- Passo 1: o cliente pediu para falar. O servidor escolhe o NPC (nunca o cliente).
    RegisterNetEvent('lw_bridge:talk:open', function(cam)
        local src = source
        if not enabled or not deps.get_citizenid(src) then return end
        if not open_throttle:allow(src, GetGameTimer()) then return end
        local target = target_for(src, range_m, cam)
        if not target then
            if open_ambient(src) then return end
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
        local amb_net = Ambient.net_of_key(citizen_id)
        if amb_net then
            local clean = Text.check(text, Talk.MAX_TEXT_CHARS)
            if clean then ambient_say(src, amb_net, Text.trim(clean), false) end
            return
        end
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
        ambient_hold[src] = nil
        convos:forget_player(src)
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
