-- Voz no jogo (capacidade voice; modules/voice/voice.lua). Convar lw_voice_enabled (0; use `setr`, o
-- cliente também lê). No motor: LW_VOICE_ENABLED=true e `voice` em LW_BRIDGE_CAPABILITIES.
--  * Fala do NPC (npc.say): o comando responde 'ok' na hora; a ponte pede o áudio ao motor numa
--    thread (até RENDER_TIMEOUT_MS) e manda a fala inteira ao cliente por evento latente, com o áudio
--    em base64. Sem áudio a tempo, a fala sai só com legenda, como antes. O motor nunca fica exposto ao
--    cliente: o áudio passa pela ponte. As falas de um jogador saem na ordem em que chegaram (Serial).
--  * Microfone (push-to-talk no recurso lw_voice): a fala gravada chega aqui, vai ao motor, e o
--    resultado vira conversa presencial (o mesmo caminho do /falar), escolha da história (evento
--    lw_voice:choice no cliente), ou a pergunta de um NPC da cena ("O senhor quer dizer: X?").
local Voice = require 'modules.voice.voice'
local Speech = require 'modules.talk.speech'
local Throttle = require 'modules.throttle'

local M = {}

---@param deps { http: table, log: fun(level: string, msg: string), get_citizenid: fun(src: integer): string?, speak: fun(src: integer, text: string, cam: table?): boolean }
---@return { enabled: boolean, deliver: fun(src: integer, data: table, speaker: table, text: string) }
function M.start(deps)
    local enabled = GetConvarInt('lw_voice_enabled', 0) == 1
    local serial = Voice.Serial.new(12)
    local pending = Voice.Pending.new(Voice.CONFIRM_TTL_MS)
    local throttle = Throttle.new(Voice.UTTERANCE_RATE_MS)
    local warned = false

    local function render(speaker, text)
        local status, body = deps.http:request('POST', '/v1/bridge/voice/render', Voice.render_request(speaker, text),
            { timeout_ms = Voice.RENDER_TIMEOUT_MS })
        local audio, reason = Voice.parse_render(status, body)
        if not audio and (status == 0 or status == 404 or status >= 500) and not warned then
            warned = true
            deps.log('warn', ('voz: motor respondeu %s ao pedir áudio (%s); falas seguem só com legenda')
                :format(tostring(status), tostring(reason)))
        elseif audio then
            warned = false
        end
        return audio
    end

    local function drain(src)
        CreateThread(function()
            while true do
                local job = serial:next(src)
                if not job then return end
                local ok, audio = pcall(render, job.speaker, job.text)
                local data = job.data
                if ok and audio then data.audio = audio end
                -- Sempre latente (com ou sem áudio): mantém a ordem entre as falas do mesmo jogador.
                TriggerLatentClientEvent('lw_bridge:talk:say', src, Voice.LATENT_BPS, data)
            end
        end)
    end

    ---Entrega uma fala ao cliente: com voz ligada, pede o áudio antes; senão, só a legenda.
    local function deliver(src, data, speaker, text)
        if not enabled then
            TriggerClientEvent('lw_bridge:talk:say', src, data)
            return
        end
        local start, accepted = serial:push(src, { data = data, speaker = speaker, text = text })
        if not accepted then
            TriggerClientEvent('lw_bridge:talk:say', src, data) -- fila cheia: legenda na hora, sem voz
            return
        end
        if start then drain(src) end
    end

    ---Um NPC da cena fala com o jogador (pergunta de confirmação, "não entendi").
    local function scene_line(src, who, line)
        if type(who) ~= 'table' or not who.name then
            lib.notify(src, { title = 'Voz', description = line, type = 'inform' })
            return
        end
        local plan = Speech.plan({ text = Speech.sanitize(line), tone = 'neutro' }, who.name)
        deliver(src, { ped_net_id = who.ped_net_id, name = who.name, parts = plan.parts, speech = plan.speech, tone = 'neutro' },
            { name = who.name }, line)
    end

    RegisterNetEvent('lw_bridge:voice:utterance', function(msg)
        local src = source
        if not enabled or type(msg) ~= 'table' then return end
        if not throttle:allow(src, GetGameTimer()) then return end
        local citizenid = deps.get_citizenid(src)
        if not citizenid or not Voice.valid_utterance_audio(msg.audio_b64) then return end
        local prompt = Voice.clean_prompt(msg.prompt)
        local confirming = prompt and pending:get(src, prompt.prompt_id, GetGameTimer()) or nil
        CreateThread(function()
            local status, body = deps.http:request('POST', '/v1/bridge/voice/utterance',
                Voice.utterance_request(citizenid, msg.audio_b64, prompt, confirming),
                { timeout_ms = Voice.UTTERANCE_TIMEOUT_MS })
            local r, why = Voice.parse_utterance(status, body)
            if not r then
                deps.log('debug', 'voz: fala do jogador sem resultado (' .. tostring(why) .. ')')
                TriggerClientEvent('lw_bridge:voice:heard', src, { kind = 'error' })
                return
            end
            TriggerClientEvent('lw_bridge:voice:heard', src, { kind = r.kind, text = r.text })
            if r.kind == 'say' then
                deps.speak(src, r.text, msg.cam)
            elseif r.kind == 'choice' then
                pending:clear(src)
                TriggerClientEvent('lw_bridge:voice:choice', src, { run_id = prompt and prompt.run_id, prompt_id = r.prompt_id, option = r.option })
            elseif r.kind == 'confirm' then
                pending:set(src, r.prompt_id, r.option, GetGameTimer())
                scene_line(src, prompt and prompt.confirm_by, r.line or 'O senhor confirma?')
            elseif r.kind == 'cancel' then
                pending:clear(src)
            elseif r.kind == 'unclear' and r.line then
                scene_line(src, prompt and prompt.confirm_by, r.line)
            end
        end)
    end)

    AddEventHandler('playerDropped', function()
        local src = source
        serial:forget(src)
        pending:clear(src)
        throttle:forget(src)
    end)

    deps.log('info', ('voz no jogo: %s'):format(enabled and 'ligada' or 'desligada'))
    return { enabled = enabled, deliver = deliver }
end

return M
