-- Voz no jogo (capacidade voice; modules/voice/voice.lua). Convar lw_voice_enabled (0; use `setr`, o
-- cliente também lê). No motor: LW_VOICE_ENABLED=true e `voice` em LW_BRIDGE_CAPABILITIES.
--  * Fala do NPC (npc.say): o comando responde 'ok' na hora; a ponte pede o áudio ao motor numa
--    thread (até RENDER_TIMEOUT_MS) e manda a fala inteira ao cliente por evento latente, com o áudio
--    em base64. Sem áudio a tempo, a fala sai só com legenda, como antes. O motor nunca fica exposto ao
--    cliente: o áudio passa pela ponte. As falas de um jogador saem na ordem em que chegaram (Serial).
--  * Microfone (push-to-talk no recurso lw_voice): a fala gravada chega aqui, vai ao motor, e o
--    resultado vira conversa presencial (o mesmo caminho do /falar), escolha da história (evento
--    lw_voice:choice no cliente), ou a pergunta de um NPC da cena ("O senhor quer dizer: X?"), sempre
--    fala com nome (o NPC da cena, o mais perto, ou FALLBACK_SPEAKER), nunca pop-up. Uma fala gravada
--    por jogador de cada vez (Busy).
--  * Voz do Kokoro em síntese no motor ('pending'): a legenda sai na hora, e o áudio chega depois
--    (lw_bridge:talk:audio), com a mesma voz; nunca outra voz no lugar.
--  * Fala de espera (VOZ-02, npc.say com filler): frase curta e pré-gerada que cobre a latência da IA. Pedido de
--    áudio com prazo de 1 s; sem áudio (ou com o do Kokoro ainda em síntese) a fala é descartada, nunca
--    atrasada, e some também se a resposta da IA já está na fila atrás dela. Entra na MESMA fila por jogador
--    (a resposta da IA sai depois, na ordem) e na fila única do cliente (que toca uma fala por vez, sem cortar
--    nem sobrepor: a resposta espera o fim da fala de espera).
local Voice = require 'modules.voice.voice'
local Speech = require 'modules.talk.speech'
local Throttle = require 'modules.throttle'

local M = {}

---@param deps { http: table, log: fun(level: string, msg: string), get_citizenid: fun(src: integer): string?, speak: fun(src: integer, text: string, cam: table?): boolean, nearest?: fun(src: integer): table? }
---@return { enabled: boolean, deliver: fun(src: integer, data: table, speaker: table, text: string, filler?: boolean): boolean }
function M.start(deps)
    local enabled = GetConvarInt('lw_voice_enabled', 0) == 1
    local serial = Voice.Serial.new(12)
    local pending = Voice.Pending.new(Voice.CONFIRM_TTL_MS)
    local throttle = Throttle.new(Voice.UTTERANCE_RATE_MS)
    local busy = Voice.Busy.new()
    local seqs = {}
    local warned = false

    local function render(speaker, text, timeout_ms)
        local status, body = deps.http:request('POST', '/v1/bridge/voice/render', Voice.render_request(speaker, text),
            { timeout_ms = timeout_ms or Voice.RENDER_TIMEOUT_MS })
        local audio, reason, pending = Voice.parse_render(status, body)
        if not audio and (status == 0 or status == 404 or status >= 500) and not warned then
            warned = true
            deps.log('warn', ('voz: motor respondeu %s ao pedir áudio (%s); falas seguem só com legenda')
                :format(tostring(status), tostring(reason)))
        elseif audio or pending then
            warned = false
        end
        return audio, pending
    end

    ---O áudio que o motor ainda sintetiza (Kokoro): pede de novo até chegar ou vencer PENDING_MAX_MS, e
    ---manda ao cliente para tocar no ped de quem falou (a legenda já saiu).
    local function late_audio(src, job, pending)
        CreateThread(function()
            local start = GetGameTimer()
            -- O prazo vem do motor (wait_ms, pela posição na fila do Kokoro) e é revisto a cada resposta.
            local deadline = Voice.late_deadline(start, start, pending.wait_ms)
            local wait_ms = pending.retry_ms
            while GetGameTimer() + wait_ms <= deadline do
                Wait(wait_ms)
                if not GetPlayerName(src) then return end
                local ok, audio, again = pcall(render, job.speaker, job.text)
                if not ok then return end
                if audio then
                    TriggerLatentClientEvent('lw_bridge:talk:audio', src, Voice.LATENT_BPS,
                        { name = job.data.name, ped_net_id = job.data.ped_net_id, ped_local = job.data.ped_local, seq = job.data.seq, audio = audio })
                    return
                end
                if not again then return end
                wait_ms = again.retry_ms
                deadline = Voice.late_deadline(start, GetGameTimer(), again.wait_ms)
            end
        end)
    end

    local function drain(src)
        CreateThread(function()
            while true do
                local job = serial:next(src)
                if not job then return end
                -- A fala de espera com a resposta da IA já esperando atrás, ou sem áudio pronto, é descartada.
                local act = Voice.process_job(job, serial:size(src), function(timeout_ms)
                    return render(job.speaker, job.text, timeout_ms)
                end)
                if not act.say then deps.log('debug', 'voz: fala de espera descartada (' .. tostring(act.why) .. ')') end
                if act.say then
                    -- Sempre latente (com ou sem áudio): mantém a ordem entre as falas do mesmo jogador.
                    TriggerLatentClientEvent('lw_bridge:talk:say', src, Voice.LATENT_BPS, act.data)
                    if act.late then late_audio(src, job, act.late) end
                end
            end
        end)
    end

    ---Entrega uma fala ao cliente: com voz ligada, pede o áudio antes; senão, só a legenda. `filler`: fala de
    ---espera (VOZ-02): sem voz ligada, ou com a fila cheia, descarta (legenda sozinha não esconde nada).
    ---@return boolean delivered false = a fala de espera foi descartada
    local function deliver(src, data, speaker, text, filler)
        if filler then
            if not enabled then return false end
            data.filler = true
        elseif not enabled then
            TriggerClientEvent('lw_bridge:talk:say', src, data)
            return true
        end
        -- O número da fala: o cliente põe o áudio atrasado na ordem certa (Voice.Playback).
        seqs[src] = (seqs[src] or 0) + 1
        data.seq = seqs[src]
        local start, accepted = serial:push(src, { data = data, speaker = speaker, text = text, filler = filler or nil })
        if not accepted then
            if filler then return false end
            TriggerClientEvent('lw_bridge:talk:say', src, data) -- fila cheia: legenda na hora, sem voz
            return true
        end
        if start then drain(src) end
        return true
    end

    ---Um NPC da cena fala com o jogador (pergunta de confirmação, "não entendi"): sempre legenda com
    ---nome (o da cena; sem ele, o NPC mais perto; sem nenhum, FALLBACK_SPEAKER).
    local function scene_line(src, confirm_by, line)
        local nearest = nil
        if not (type(confirm_by) == 'table' and confirm_by.name) and deps.nearest then
            local ok, n = pcall(deps.nearest, src)
            nearest = ok and n or nil
        end
        local who = Voice.confirm_speaker(confirm_by, nearest)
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
        -- Uma fala por vez: a anterior ainda no motor, esta cai (o cliente mostra que não ouviu).
        if not busy:take(src) then
            TriggerClientEvent('lw_bridge:voice:heard', src, { kind = 'busy' })
            return
        end
        local prompt = Voice.clean_prompt(msg.prompt)
        local confirming = prompt and pending:get(src, prompt.prompt_id, GetGameTimer()) or nil
        CreateThread(function()
            local okr, status, body = pcall(deps.http.request, deps.http, 'POST', '/v1/bridge/voice/utterance',
                Voice.utterance_request(citizenid, msg.audio_b64, prompt, confirming),
                { timeout_ms = Voice.UTTERANCE_TIMEOUT_MS })
            busy:release(src)
            if not okr then status, body = 0, nil end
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
        seqs[src] = nil
        pending:clear(src)
        throttle:forget(src)
        busy:release(src)
    end)

    deps.log('info', ('voz no jogo: %s'):format(enabled and 'ligada' or 'desligada'))
    return { enabled = enabled, deliver = deliver }
end

return M
