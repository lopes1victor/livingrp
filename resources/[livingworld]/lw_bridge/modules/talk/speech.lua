-- Fala presencial do NPC (comando npc.say, capacidade talk): legenda nativa do GTA + fala ambiente
-- do ped escolhida pelo "tom". Lógica pura (as natives ficam em client/talk.lua).
local Text = require 'modules.phone.text'
local uuid = require 'modules.uuid'

local M = {}

M.MAX_TEXT_CHARS = 500
-- npc.say.speaker_name (nome do NPC no motor, para a legenda de quem não está no diretório)
M.MAX_SPEAKER_CHARS = 64
-- AddTextComponentSubstringPlayerName aceita no máximo 99 bytes por componente; sobra margem para UTF-8.
M.CAPTION_MAX_BYTES = 90
M.MIN_MS, M.MAX_MS, M.BASE_MS, M.PER_CHAR_MS = 2000, 7000, 1200, 55

---Tom -> cadeia de falas ambientes nativas, em ordem de preferência. O cliente tenta a próxima se o
---ped não tiver aquela fala (silêncio é o fallback final: nunca é erro).
M.SPEECH = {
    saudacao = { 'GENERIC_HI', 'CHAT_STATE' },
    concordar = { 'GENERIC_YES', 'CHAT_STATE' },
    recusar = { 'GENERIC_NO', 'CHAT_STATE' },
    agradecer = { 'GENERIC_THANKS', 'GENERIC_HI' },
    reclamar = { 'GENERIC_INSULT_MED', 'GENERIC_CURSE_MED', 'CHAT_STATE' },
    xingar = { 'GENERIC_CURSE_MED', 'GENERIC_CURSE_HIGH', 'GENERIC_INSULT_HIGH' },
    neutro = { 'CHAT_STATE' },
}

---@param tone any
---@return boolean
function M.is_tone(tone)
    return type(tone) == 'string' and M.SPEECH[tone] ~= nil
end

---Cadeia de falas do tom (cópia). Tom desconhecido cai em "neutro".
---@param tone any
---@return string[]
function M.speech_chain(tone)
    local src = M.is_tone(tone) and M.SPEECH[tone] or M.SPEECH.neutro
    local out = {}
    for i, name in ipairs(src) do out[i] = name end
    return out
end

---Duração (ms) de uma parte da legenda: proporcional ao tamanho, com piso e teto.
---@param part string
---@return integer
function M.duration_ms(part)
    local n = utf8.len(part) or #part
    local ms = M.BASE_MS + M.PER_CHAR_MS * n
    if ms < M.MIN_MS then ms = M.MIN_MS end
    if ms > M.MAX_MS then ms = M.MAX_MS end
    return math.floor(ms)
end

-- Corta uma palavra maior que o limite em pedaços de no máximo max_bytes, sem partir caractere UTF-8.
local function hard_split(word, max_bytes)
    local out, cur = {}, ''
    for _, cp in utf8.codes(word) do
        local ch = utf8.char(cp)
        if #cur + #ch > max_bytes then
            out[#out + 1] = cur
            cur = ''
        end
        cur = cur .. ch
    end
    if cur ~= '' then out[#out + 1] = cur end
    return out
end

---Legenda segura: remove os códigos de formatação do GTA (~r~, ~n~, ~INPUT_PICKUP~...) e os sinais < > (tags
---<font>/<C>) e normaliza os espaços. Sempre ANTES de quebrar a legenda (senão o corte poderia partir um código
---ao meio e deixar um "~" solto). Idempotente. Nunca devolve vazio.
---@param text any
---@return string
function M.sanitize(text)
    local t = tostring(text or '')
    t = t:gsub('~[%w_]*~', ' ')
    t = t:gsub('[~<>]', ' ')
    t = t:gsub('%s+', ' ')
    t = t:match('^%s*(.-)%s*$')
    if t == '' then return '...' end
    return t
end

---Nome de quem fala, seguro e curto (máx. max_bytes, sem partir caractere UTF-8).
---@param name any
---@param max_bytes? integer
---@return string? name
function M.speaker_name(name, max_bytes)
    if type(name) ~= 'string' then return nil end
    max_bytes = max_bytes or 24
    local n = M.sanitize(name)
    if n == '...' then return nil end
    if #n > max_bytes then
        -- recua até o próximo byte ser o início de um caractere (não de continuação 10xxxxxx)
        local cut = max_bytes
        while cut > 0 do
            local b = n:byte(cut + 1) or 0
            if b < 0x80 or b >= 0xC0 then break end
            cut = cut - 1
        end
        n = n:sub(1, cut)
    end
    return n
end

---Quebra o texto em partes de no máximo max_bytes, de preferência no fim de frase e sempre entre
---palavras (palavra maior que o limite é cortada sem partir caractere UTF-8).
---@param text string UTF-8 válido
---@param max_bytes? integer
---@return string[] parts
function M.split_caption(text, max_bytes)
    max_bytes = max_bytes or M.CAPTION_MAX_BYTES
    local parts, cur = {}, ''
    local function flush()
        if cur ~= '' then parts[#parts + 1] = cur end
        cur = ''
    end
    for word in tostring(text):gmatch('%S+') do
        local pieces = #word > max_bytes and hard_split(word, max_bytes) or { word }
        for _, w in ipairs(pieces) do
            if cur == '' then
                cur = w
            elseif #cur + 1 + #w <= max_bytes then
                cur = cur .. ' ' .. w
            else
                flush()
                cur = w
            end
        end
        -- Fim de frase com a linha já meio cheia: fecha a parte (leitura mais natural).
        if cur ~= '' and #cur >= max_bytes // 2 and word:find('[%.!%?…]$') then flush() end
    end
    flush()
    return parts
end

---Valida o payload de npc.say. Dado não confiável (vem do motor).
---@param payload any
---speaker_name (opcional) inválido é descartado: a fala sai sem esse nome, nunca é recusada por ele.
---@return table? say { npc_citizen_id, to_citizenid, text, tone, speaker_name? }, string? err
function M.parse_say(payload)
    if type(payload) ~= 'table' then return nil, 'payload_invalid' end
    if not uuid.is_valid(payload.npc_citizen_id) then return nil, 'npc_citizen_id_invalid' end
    if type(payload.to_citizenid) ~= 'string' or not payload.to_citizenid:match('^%w+$') or #payload.to_citizenid > 32 then
        return nil, 'to_citizenid_invalid'
    end
    if not M.is_tone(payload.tone) then return nil, 'tone_invalid' end
    local text, err = Text.check(payload.text, M.MAX_TEXT_CHARS)
    if not text then return nil, err end
    local speaker = Text.check(payload.speaker_name, M.MAX_SPEAKER_CHARS, { single_line = true })
    return {
        npc_citizen_id = payload.npc_citizen_id:lower(),
        to_citizenid = payload.to_citizenid,
        text = M.sanitize(Text.trim(text)),
        tone = payload.tone,
        speaker_name = speaker and M.speaker_name(Text.trim(speaker)) or nil,
        -- Fala de espera (VOZ-02): só vale como true literal; qualquer outra coisa é fala normal.
        filler = payload.filler == true or nil,
    }
end

---Plano de exibição de um npc.say: partes da legenda com duração e cadeia de fala.
---@param say table resultado de parse_say
---@param name? string nome de quem fala: aparece na legenda ("Carlos: ...") e entra na conta dos bytes
---@return { parts: { text: string, ms: integer }[], speech: string[], total_ms: integer }
function M.plan(say, name)
    local parts, total = {}, 0
    local who = M.speaker_name(name)
    local prefix = who and (who .. ': ') or ''
    local max = M.CAPTION_MAX_BYTES - #prefix
    if max < 30 then max = 30 end
    for _, p in ipairs(M.split_caption(M.sanitize(say.text), max)) do
        p = prefix .. p
        local ms = M.duration_ms(p)
        parts[#parts + 1] = { text = p, ms = ms }
        total = total + ms
    end
    return { parts = parts, speech = M.speech_chain(say.tone), total_ms = total }
end

return M
