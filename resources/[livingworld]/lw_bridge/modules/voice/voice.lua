-- Voz no jogo (capacidade voice): lógica pura da ponte. As natives ficam em server/voice.lua e
-- client/voice.lua; a NUI (tocar e gravar) fica no recurso lw_voice.
--  * fala do NPC: pede o áudio ao motor (POST /v1/bridge/voice/render) e estica a legenda até a
--    duração real do áudio, para a boca e a legenda acabarem junto com a voz;
--  * áudio posicional: volume pela distância e lado (pan) pelo ângulo entre a câmera e o ped;
--  * microfone: a fala gravada vai ao motor (POST /v1/bridge/voice/utterance), que transcreve e,
--    numa escolha da história, casa com uma das opções. Confiança baixa vira pergunta de um NPC da
--    cena ("O senhor quer dizer: X?"), nunca pop-up; a pendência fica aqui (Pending).
local M = {}

M.CAPABILITY = 'voice'
-- O motor tem até isto para devolver o áudio de uma fala; depois, a fala sai só com legenda.
M.RENDER_TIMEOUT_MS = 3000
-- Fala de espera (VOZ-02, npc.say com filler): existe para esconder a latência da IA, nunca para criar mais.
-- O áudio já vem pré-gerado do motor: pedido com prazo curto, e sem áudio a tempo (ou com voz do Kokoro ainda
-- em síntese) a fala é DESCARTADA, sem legenda e sem esperar. Também é descartada se a resposta da IA já está
-- na fila do jogador atrás dela, ou se no cliente ela só começaria depois de FILLER_MAX_WAIT_MS (a fila de
-- falas ainda está ocupada com outra fala). A resposta que chega com a de espera ainda tocando espera o fim
-- dela (a fila única do cliente toca uma fala por vez); a de espera nunca é cortada.
M.FILLER_RENDER_TIMEOUT_MS = 1000
M.FILLER_MAX_WAIT_MS = 1500
-- Voz do Kokoro em síntese no motor (reason 'pending'): a legenda sai na hora e a ponte pede o áudio de
-- novo a cada retry_ms (entre os limites abaixo) até wait_ms, o prazo que o motor estima pela posição da
-- fala na fila (revisão do PR 118, B5); sem ele, PENDING_MAX_MS. Chegou, toca no ped (talk:audio).
M.PENDING_MAX_MS = 10000
-- Áudio atrasado que começaria mais que isto depois da legenda dele não toca (a cena já seguiu).
M.LATE_AUDIO_MAX_MS = 15000
-- O teto da espera é o do áudio atrasado: pedir depois disso só traria um áudio que já não toca
-- (revisão do PR 118, R2; o motor também limita wait_ms a 15 s, KOKORO_WAIT_MAX_MS).
M.PENDING_WAIT_MIN_MS, M.PENDING_WAIT_MAX_MS = 3000, M.LATE_AUDIO_MAX_MS
M.PENDING_RETRY_MIN_MS, M.PENDING_RETRY_MAX_MS = 250, 3000
-- Quem fala a confirmação quando a cena não disse (não deveria acontecer: clean_prompt e Scene.open
-- exigem o nome) e não há NPC por perto: a legenda sai com este nome, nunca um pop-up.
M.FALLBACK_SPEAKER = 'Assessoria'
-- Transcrição (Whisper ~0,9 s) + casamento (regras; LLM opcional).
M.UTTERANCE_TIMEOUT_MS = 20000
-- Áudio de uma fala em base64 (WAV 22 kHz mono: ~59 KB/s; 400 caracteres ≈ 30 s ≈ 2,4 MB).
M.MAX_AUDIO_B64 = 3 * 1024 * 1024
-- Fala gravada (16 kHz mono 16 bits, até 20 s ≈ 640 KB; em base64 ≈ 854 KB).
M.MAX_UTTERANCE_B64 = 1400 * 1024
M.MIN_AUDIO_MS, M.MAX_AUDIO_MS = 200, 60000
-- Envio latente do áudio ao cliente (bytes/s): ~0,2 s para uma fala de 3 s.
M.LATENT_BPS = 1000000
-- Cada parte da legenda fica no ar ao menos isto, mesmo com o áudio curto.
M.MIN_PART_MS = 900
-- A legenda fica um instante depois do fim do áudio.
M.AUDIO_TAIL_MS = 250
-- Pendência "O senhor quer dizer: X?": vale por isto.
M.CONFIRM_TTL_MS = 20000
-- Intervalo mínimo entre duas falas gravadas do mesmo jogador.
M.UTTERANCE_RATE_MS = 1200

-- Áudio posicional.
M.FULL_VOLUME_M = 2.0 -- até aqui, volume cheio
M.SILENT_M = 30.0 -- daqui em diante, mudo
M.MAX_PAN = 0.8 -- nunca 100% num ouvido só
M.UNPLACED_VOLUME = 0.85 -- fala sem ped (fora do alcance ou despawnado): centro, um pouco mais baixa

local ID_PATTERN = '^[%w_%.:%-]+$'

local function is_id(v, max)
    return type(v) == 'string' and #v >= 1 and #v <= (max or 64) and v:match(ID_PATTERN) ~= nil
end

local function is_b64(v, max)
    return type(v) == 'string' and #v >= 8 and #v <= max and v:match('^[%w%+/]+=*$') ~= nil
end

---Corpo do pedido de áudio de uma fala.
---@param speaker { citizen_id?: string, name?: string, sex?: string }
---@param text string
---@return table
function M.render_request(speaker, text)
    local s = {}
    if type(speaker) == 'table' then
        if type(speaker.citizen_id) == 'string' then s.citizen_id = speaker.citizen_id end
        if type(speaker.name) == 'string' and speaker.name ~= '' then s.name = speaker.name end
        if speaker.sex == 'm' or speaker.sex == 'f' then s.sex = speaker.sex end
    end
    return { speaker = s, text = text }
end

---Prazo do pedido de áudio da fala: curto para a fala de espera.
---@param job { filler?: boolean }
function M.render_timeout(job)
    return job and job.filler and M.FILLER_RENDER_TIMEOUT_MS or M.RENDER_TIMEOUT_MS
end

---A fala de espera já perdeu a hora antes de pedir o áudio? Sim se a resposta da IA já está na fila do
---jogador atrás dela (nada a esconder: a resposta sai já).
---@param job { filler?: boolean }
---@param queued_after integer quantas falas esperam atrás desta
---@return boolean
function M.filler_stale(job, queued_after)
    return job ~= nil and job.filler == true and (math.tointeger(queued_after) or 0) > 0
end

---Depois do pedido: a fala de espera só segue com o áudio na mão; sem ele (inclusive pendente), cai.
---@param job { filler?: boolean }
---@param audio table? o áudio de parse_render
---@return boolean drop
function M.filler_without_audio(job, audio)
    return job ~= nil and job.filler == true and audio == nil
end

---Um trabalho da fila por jogador (server/voice.lua, drain): decide o que sai ao cliente. Pura: o pedido do
---áudio vem como função (a rede fica no servidor).
---@param job { data: table, filler?: boolean }
---@param queued_after integer falas esperando atrás deste trabalho
---@param render fun(timeout_ms: integer): table?, table? pede o áudio (audio, pending); pode lançar erro
---@return { say: boolean, why?: string, data?: table, late?: table } late = áudio do Kokoro ainda em síntese
function M.process_job(job, queued_after, render)
    if M.filler_stale(job, queued_after) then return { say = false, why = 'reply_waiting' } end
    local ok, audio, pending = pcall(render, M.render_timeout(job))
    if not ok then audio, pending = nil, nil end
    if M.filler_without_audio(job, audio) then return { say = false, why = 'no_audio' } end
    local data = job.data
    if audio then data.audio = audio end
    local late = (not audio and type(pending) == 'table') and pending or nil
    -- `late_audio`: o cliente sabe que o áudio vem depois e não deixa uma fala de espera entrar na frente.
    if late then data.late_audio = true end
    return { say = true, data = data, late = late }
end

---No cliente: a fala de espera não entra atrás de uma fala que ainda vai demorar a acabar.
---@param data { filler?: boolean }
---@param wait_ms integer quanto falta para a fila livrar (Lines:wait_ms) e a voz da resposta anterior acabar (Playback:blocked_ms)
---@param late_expected boolean? o áudio atrasado da resposta anterior ainda vai chegar (Playback:late_expected)
---@return boolean
function M.filler_too_late(data, wait_ms, late_expected)
    if type(data) ~= 'table' or data.filler ~= true then return false end
    return late_expected == true or (tonumber(wait_ms) or 0) > M.FILLER_MAX_WAIT_MS
end

---Resposta do /voice/render. Dado não confiável (vem do motor).
---@return table? audio { id, ms, b64 }, string? reason, table? pending { id, retry_ms, wait_ms } (reason 'pending')
function M.parse_render(status, body)
    if status ~= 200 then return nil, 'http_' .. tostring(status) end
    if type(body) ~= 'table' then return nil, 'body_invalid' end
    -- {audio: null, reason} chega sem audio_b64 (o null do JSON vira nil).
    if body.audio_b64 == nil then
        local reason = type(body.reason) == 'string' and body.reason or 'no_audio'
        if reason == 'pending' then
            if not is_id(body.id, 64) then return nil, 'id_invalid' end
            local retry = math.tointeger(body.retry_ms) or 1000
            if retry < M.PENDING_RETRY_MIN_MS then retry = M.PENDING_RETRY_MIN_MS end
            if retry > M.PENDING_RETRY_MAX_MS then retry = M.PENDING_RETRY_MAX_MS end
            local wait = math.tointeger(body.wait_ms) or M.PENDING_MAX_MS
            if wait < M.PENDING_WAIT_MIN_MS then wait = M.PENDING_WAIT_MIN_MS end
            if wait > M.PENDING_WAIT_MAX_MS then wait = M.PENDING_WAIT_MAX_MS end
            return nil, reason, { id = body.id, retry_ms = retry, wait_ms = wait }
        end
        return nil, reason
    end
    local ms = math.tointeger(body.ms)
    if not ms or ms < M.MIN_AUDIO_MS or ms > M.MAX_AUDIO_MS then return nil, 'ms_invalid' end
    if not is_id(body.id, 64) then return nil, 'id_invalid' end
    if not is_b64(body.audio_b64, M.MAX_AUDIO_B64) then return nil, 'audio_invalid' end
    return { id = body.id, ms = ms, b64 = body.audio_b64 }
end

---Estica (ou encolhe) as partes da legenda para durarem o áudio, na proporção do tamanho de cada
---uma. Sem áudio válido, devolve as partes como vieram.
---@param parts { text: string, ms: integer }[]
---@param audio_ms integer?
---@return { text: string, ms: integer }[] parts, integer total_ms
function M.scale_parts(parts, audio_ms)
    local out, total = {}, 0
    if type(parts) ~= 'table' then return out, 0 end
    local base = 0
    for _, p in ipairs(parts) do base = base + (math.tointeger(p.ms) or 0) end
    local target = math.tointeger(audio_ms)
    if not target or target <= 0 or base <= 0 then
        for i, p in ipairs(parts) do
            out[i] = { text = p.text, ms = math.tointeger(p.ms) or 0 }
            total = total + out[i].ms
        end
        return out, total
    end
    target = target + M.AUDIO_TAIL_MS
    local acc = 0
    for i, p in ipairs(parts) do
        local share
        if i == #parts then
            share = target - acc -- a última parte fecha a conta (sem sobra de arredondamento)
        else
            share = math.floor(target * (math.tointeger(p.ms) or 0) / base + 0.5)
        end
        acc = acc + share
        if share < M.MIN_PART_MS then share = M.MIN_PART_MS end
        out[i] = { text = p.text, ms = share }
        total = total + share
    end
    return out, total
end

---Volume (0 a 1) e pan (-1 esquerda a 1 direita) de uma fala, pela posição de quem ouve (câmera),
---a direção horizontal da câmera e a posição de quem fala.
---@param listener { x: number, y: number, z?: number }
---@param forward { x: number, y: number } direção da câmera (não precisa estar normalizada)
---@param source { x: number, y: number, z?: number }?
---@return number volume, number pan
function M.spatial(listener, forward, source)
    if type(source) ~= 'table' or type(listener) ~= 'table' then return M.UNPLACED_VOLUME, 0.0 end
    local dx, dy = source.x - listener.x, source.y - listener.y
    local dz = (source.z or 0) - (listener.z or 0)
    local dist = math.sqrt(dx * dx + dy * dy + dz * dz)
    local volume
    if dist <= M.FULL_VOLUME_M then
        volume = 1.0
    elseif dist >= M.SILENT_M then
        volume = 0.0
    else
        -- Queda suave: quadrática na fração do caminho até o mudo.
        local f = (dist - M.FULL_VOLUME_M) / (M.SILENT_M - M.FULL_VOLUME_M)
        volume = (1 - f) * (1 - f)
    end
    local hd = math.sqrt(dx * dx + dy * dy)
    local fl = type(forward) == 'table' and math.sqrt(forward.x * forward.x + forward.y * forward.y) or 0
    if hd < 0.3 or fl == 0 then return volume, 0.0 end
    local fx, fy = forward.x / fl, forward.y / fl
    -- Direita da câmera no plano: (fy, -fx).
    local pan = (dx * fy - dy * fx) / hd * M.MAX_PAN
    if pan > M.MAX_PAN then pan = M.MAX_PAN elseif pan < -M.MAX_PAN then pan = -M.MAX_PAN end
    return volume, pan
end

---Contexto de escolha que o cliente manda junto da fala (não confiável: o servidor da história ainda
---confere a escolha). Devolve a cópia limpa ou nil. Sem quem confirma (confirm_by.name), não vale: a
---dúvida sempre vira fala de um NPC com nome, nunca pop-up (revisão do PR 118, B1).
---@return table? prompt { prompt_id, title?, options: {id,label}[], run_id?, confirm_by }
function M.clean_prompt(p)
    if type(p) ~= 'table' or not is_id(p.prompt_id) or type(p.options) ~= 'table' then return nil end
    local options = {}
    for i, o in ipairs(p.options) do
        if i > 3 then break end
        if type(o) ~= 'table' or not is_id(o.id) or type(o.label) ~= 'string' or o.label == '' then return nil end
        options[#options + 1] = { id = o.id, label = o.label:sub(1, 300) }
    end
    if #options == 0 then return nil end
    local out = { prompt_id = p.prompt_id, options = options }
    if type(p.title) == 'string' then out.title = p.title:sub(1, 120) end
    if is_id(p.run_id, 64) then out.run_id = p.run_id end
    if type(p.confirm_by) ~= 'table' or type(p.confirm_by.name) ~= 'string' or p.confirm_by.name == '' then return nil end
    out.confirm_by = { name = p.confirm_by.name:sub(1, 64) }
    if math.tointeger(p.confirm_by.ped_net_id) then out.confirm_by.ped_net_id = math.tointeger(p.confirm_by.ped_net_id) end
    return out
end

---Quem fala a pergunta de confirmação ("O senhor quer dizer: X?"): o NPC da cena; sem ele, o NPC mais
---perto do jogador; sem nenhum, uma legenda com nome (FALLBACK_SPEAKER). Nunca nil.
---@param who table? confirm_by do prompt
---@param nearest table? { name, ped_net_id? } do NPC mais perto
---@return { name: string, ped_net_id?: integer }
function M.confirm_speaker(who, nearest)
    for i = 1, 2 do
        local c = i == 1 and who or nearest
        if type(c) == 'table' and type(c.name) == 'string' and c.name ~= '' then
            return { name = c.name:sub(1, 64), ped_net_id = math.tointeger(c.ped_net_id) }
        end
    end
    return { name = M.FALLBACK_SPEAKER }
end

---Corpo do /voice/utterance.
---@param citizenid string
---@param b64 string
---@param prompt table? de clean_prompt
---@param confirming { prompt_id: string, option: string }?
function M.utterance_request(citizenid, b64, prompt, confirming)
    local body = { citizenid = citizenid, audio_b64 = b64 }
    if prompt then
        body.prompt = { prompt_id = prompt.prompt_id, options = prompt.options }
        if prompt.title then body.prompt.title = prompt.title end
        if confirming and confirming.prompt_id == prompt.prompt_id then body.confirming = confirming end
    end
    return body
end

---A fala gravada que o cliente mandou é aceitável?
function M.valid_utterance_audio(b64)
    return is_b64(b64, M.MAX_UTTERANCE_B64)
end

local KINDS = { say = true, choice = true, confirm = true, cancel = true, unclear = true }

---Resposta do /voice/utterance. Dado não confiável (vem do motor).
---@return table? result, string? reason
function M.parse_utterance(status, body)
    if status ~= 200 then return nil, 'http_' .. tostring(status) end
    if type(body) ~= 'table' or not KINDS[body.kind] then return nil, 'body_invalid' end
    local r = { kind = body.kind }
    if type(body.text) == 'string' then r.text = body.text:sub(1, 500) end
    if type(body.line) == 'string' then r.line = body.line:sub(1, 300) end
    if type(body.reason) == 'string' then r.reason = body.reason:sub(1, 64) end
    if r.kind == 'say' and (not r.text or r.text == '') then return nil, 'text_missing' end
    if r.kind == 'choice' or r.kind == 'confirm' then
        if not is_id(body.prompt_id) or not is_id(body.option) then return nil, 'option_invalid' end
        r.prompt_id, r.option = body.prompt_id, body.option
    end
    if r.kind == 'cancel' then
        if not is_id(body.prompt_id) then return nil, 'prompt_invalid' end
        r.prompt_id = body.prompt_id
    end
    return r
end

---Uma fala gravada por jogador de cada vez: a próxima só depois da resposta do motor (a transcrição
---leva ~1 s; sem isso, falas em sequência chegariam fora de ordem e cada uma prenderia o Whisper).
local Busy = {}
Busy.__index = Busy
M.Busy = Busy

function Busy.new() return setmetatable({ keys = {} }, Busy) end

---Ocupa a chave; false se já estava ocupada.
function Busy:take(key)
    if self.keys[key] then return false end
    self.keys[key] = true
    return true
end

function Busy:release(key) self.keys[key] = nil end

---Pendências de confirmação por jogador ("O senhor quer dizer: X?").
local Pending = {}
Pending.__index = Pending
M.Pending = Pending

function Pending.new(ttl_ms)
    return setmetatable({ ttl = ttl_ms or M.CONFIRM_TTL_MS, by_src = {} }, Pending)
end

function Pending:set(src, prompt_id, option, now)
    self.by_src[src] = { prompt_id = prompt_id, option = option, at = now }
end

---A pendência do jogador para este prompt (sem consumir), ou nil se não há ou venceu.
function Pending:get(src, prompt_id, now)
    local p = self.by_src[src]
    if not p then return nil end
    if now - p.at > self.ttl or (prompt_id and p.prompt_id ~= prompt_id) then
        self.by_src[src] = nil
        return nil
    end
    return { prompt_id = p.prompt_id, option = p.option }
end

function Pending:clear(src) self.by_src[src] = nil end

---Fila por jogador: as falas do NPC chegam na ordem em que o motor mandou, mesmo que o áudio de uma
---fique pronto antes do da anterior (uma do cache, outra sintetizada).
local Serial = {}
Serial.__index = Serial
M.Serial = Serial

function Serial.new(max)
    return setmetatable({ max = max or 12, q = {}, busy = {} }, Serial)
end

---Enfileira; devolve true se o chamador deve começar a processar agora (fila estava parada).
---@return boolean start, boolean accepted
function Serial:push(key, job)
    local q = self.q[key]
    if not q then
        q = {}
        self.q[key] = q
    end
    if #q >= self.max then return false, false end
    q[#q + 1] = job
    if self.busy[key] then return false, true end
    self.busy[key] = true
    return true, true
end

---Próximo trabalho da chave (nil = fila vazia, e ela para).
function Serial:next(key)
    local q = self.q[key]
    local job = q and table.remove(q, 1) or nil
    if not job then
        self.busy[key] = nil
        self.q[key] = nil
    end
    return job
end

---Quantas falas esperam na fila da chave (sem contar a que está sendo processada).
function Serial:size(key)
    local q = self.q[key]
    return q and #q or 0
end

function Serial:forget(key)
    self.q[key] = nil
    self.busy[key] = nil
end

---Até quando pedir de novo o áudio pendente: o prazo do motor (wait_ms), recalculado a cada resposta,
---nunca além de PENDING_WAIT_MAX_MS desde o primeiro pedido (B5).
---@param start integer o primeiro pedido (GetGameTimer)
---@param now integer
---@param wait_ms integer? o wait_ms da última resposta (já limitado por parse_render)
function M.late_deadline(start, now, wait_ms)
    local d = now + (math.tointeger(wait_ms) or M.PENDING_MAX_MS)
    local cap = start + M.PENDING_WAIT_MAX_MS
    return d < cap and d or cap
end

---Fila do áudio no cliente (revisão do PR 118, nota 1): o áudio que chega depois da legenda (Kokoro na
---hora) não toca por cima de outra fala nem fora de ordem. Cada fala tem um número (seq, do servidor):
--- * a legenda da fala ainda não saiu: o áudio fica guardado e sai junto com ela ('stash');
--- * outra fala mais nova já saiu: o áudio é descartado (tocaria fora de ordem);
--- * é a fala atual: toca quando a anterior acabar, se ainda for perto da legenda dela.
local Playback = {}
Playback.__index = Playback
M.Playback = Playback

function Playback.new()
    return setmetatable({ last_seq = 0, last_at = 0, busy_until = 0, pending_until = 0 }, Playback)
end

---A legenda da fala seq saiu agora (com o áudio de audio_ms, se tiver). `late`: sem áudio ainda, mas o servidor
---vai mandá-lo depois (lw_bridge:talk:audio). `filler`: fala de espera; ocupa a voz mas não avança o seq, para o
---áudio atrasado da resposta anterior nunca virar "fora de ordem" por causa dela.
function Playback:said(seq, now, audio_ms, late, filler)
    seq = math.tointeger(seq)
    if seq and seq > self.last_seq and not filler then
        self.last_seq = seq
        self.last_at = now
        self.pending_until = 0
    end
    audio_ms = math.tointeger(audio_ms)
    if audio_ms then self.busy_until = math.max(self.busy_until, now) + audio_ms end
    if late and not audio_ms and not filler then self.pending_until = now + M.PENDING_WAIT_MAX_MS end
end

---Quanto falta para a voz da fala anterior acabar (0 = livre).
function Playback:blocked_ms(now)
    return math.max(0, self.busy_until - now)
end

---O áudio atrasado de uma resposta anterior ainda deve chegar (e tocar): a fala de espera não entra na frente.
function Playback:late_expected(now)
    return self.pending_until > now
end

---O áudio atrasado da fala seq chegou: 'stash' (guardar até a legenda sair), nil (descartar) ou quantos
---ms esperar antes de tocar.
---@return 'stash'|integer|nil
function Playback:late(seq, now, audio_ms)
    seq = math.tointeger(seq)
    audio_ms = math.tointeger(audio_ms) or 0
    if not seq then return nil end
    if seq > self.last_seq then return 'stash' end
    if seq < self.last_seq then return nil end
    self.pending_until = 0
    local start = math.max(now, self.busy_until)
    if start - self.last_at > M.LATE_AUDIO_MAX_MS then return nil end
    self.busy_until = start + audio_ms
    return start - now
end

return M
