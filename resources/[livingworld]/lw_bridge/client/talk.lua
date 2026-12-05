-- lw_bridge (cliente): conversa presencial (capacidade talk).
--  * /falar (e tecla configurável em Configurações > Teclas > FiveM): pede ao servidor o NPC por perto,
--    abre a caixa de texto do ox_lib (lib.inputDialog) e devolve o texto ao servidor.
--  * lw_bridge:talk:say (resposta do NPC): legenda nativa do GTA (BeginTextCommandPrint) em partes e
--    boca e gestos do ped pelo mesmo tempo da legenda (evento local lw_bridge:expr:speak, aplicado por
--    client/expression.lua). A fala ambiente em inglês (PlayPedAmbientSpeechNative, escolhida pelo tom) é só
--    uma dica vocal no início, e só com a convar lw_talk_ambient_speech 1 (padrão 0). Rosto, olhar e virada
--    vêm do state bag (client/expression.lua).
-- Voz no jogo (capacidade voice): a fala pode vir com o áudio do NPC (data.audio); a legenda e a boca
-- passam a durar o áudio, que toca posicionado no ped (client/voice.lua -> recurso lw_voice).
-- O cliente nunca diz quem é o NPC nem quem fala: o servidor resolve. Ele só manda para onde a câmera
-- aponta (x, y), que o servidor usa para desempatar entre os NPCs que ele mesmo achou no alcance.

local Expression = require 'modules.talk.expression'
local Voice = require 'modules.voice.voice'
local Scene = require 'modules.voice.scene'

-- Igual ao alcance do state bag (client/expression.lua): o ped que recebe o rosto também recebe a boca.
local SPEECH_RANGE_M = 60.0

-- Áudio que chega depois da legenda (Kokoro na hora): em fila, sem sobrepor nem trocar de ordem.
local playback = Voice.Playback.new()
local stashed = {} -- seq -> áudio que chegou antes da legenda sair

---Direção horizontal da câmera do jogo (x, y).
local function camera_facing()
    local rot = GetGameplayCamRot(2)
    local yaw = math.rad(rot.z)
    return { x = -math.sin(yaw), y = math.cos(yaw) }
end

RegisterCommand('falar', function()
    TriggerServerEvent('lw_bridge:talk:open', camera_facing())
end, false)
RegisterKeyMapping('falar', 'Falar com o NPC por perto', 'keyboard', '')

RegisterNetEvent('lw_bridge:talk:prompt', function(token, name)
    local title = ('Falar com %s'):format(type(name) == 'string' and name or 'alguém')
    local values = lib.inputDialog(title, {
        { type = 'input', label = 'O que você diz?', required = true, max = 300 },
    })
    local text = values and values[1]
    if type(text) ~= 'string' or text:match('^%s*$') then return end
    TriggerServerEvent('lw_bridge:talk:say', token, text)
end)

local function show_caption(text, ms)
    BeginTextCommandPrint('STRING')
    AddTextComponentSubstringPlayerName(text)
    EndTextCommandPrint(ms, true)
end

-- Fila única de falas: uma resposta termina (legenda, boca e gesto) antes de a próxima começar, com uma
-- pausa curta entre elas; sem isso, duas respostas seguidas alternariam as partes na mesma legenda.
-- A boca e o corpo do ped falam exatamente pelo tempo da legenda da fala (client/expression.lua,
-- speak_line); a fala ambiente em inglês é só uma dica vocal opcional (convar lw_talk_ambient_speech).
-- Este é o único relógio do ritmo das falas (o servidor manda tudo de uma vez, sem SetTimeout por linha).
-- Cheia, descarta a fala nova; parada na fila além de TALK_STALE_MS, é pulada.
local queue = Expression.Lines.new(Expression.TALK_QUEUE_MAX, Expression.TALK_STALE_MS)
local running = false

---O ped de quem fala: pelo net id (no alcance) ou, para um NPC da cena sem ped em rede (ex.: a
---confirmação de uma escolha por voz), pelo nome da legenda.
local function speaker_ped(data)
    local ped
    -- Ped de cena (client/story.lua): local deste cliente, sem net id.
    if math.tointeger(data.ped_local) and DoesEntityExist(data.ped_local) then
        ped = data.ped_local
    elseif math.tointeger(data.ped_net_id) and NetworkDoesEntityExistWithNetworkId(data.ped_net_id) then
        ped = NetworkGetEntityFromNetworkId(data.ped_net_id)
        if not DoesEntityExist(ped) or #(GetEntityCoords(ped) - GetEntityCoords(PlayerPedId())) > SPEECH_RANGE_M then
            ped = nil
        end
    end
    if not ped then
        local local_ped = Scene.ped_for(data.name)
        if local_ped and DoesEntityExist(local_ped) then ped = local_ped end
    end
    return ped
end

local function play(data)
    local ped = speaker_ped(data)
    local seq = math.tointeger(data.seq)
    if seq and type(data.audio) ~= 'table' and stashed[seq] then
        data.audio = stashed[seq]
        data.parts = Voice.scale_parts(data.parts, data.audio.ms)
    end
    if seq then
        for k in pairs(stashed) do if k <= seq then stashed[k] = nil end end
    end
    playback:said(seq, GetGameTimer(), type(data.audio) == 'table' and data.audio.ms or nil, data.late_audio == true, data.filler == true)
    -- O áudio começa junto com a primeira parte da legenda.
    if type(data.audio) == 'table' then TriggerEvent('lw_bridge:voice:play', data.audio, ped) end
    -- Começa junto com a primeira parte da legenda e dura a soma das partes.
    -- Com áudio, sem a dica ambiente em inglês por cima da voz.
    if ped then TriggerEvent('lw_bridge:expr:speak', ped, Expression.parts_ms(data.parts), {
            speech = type(data.audio) ~= 'table' and data.speech or nil, tone = data.tone, mood = data.mood, context = data.context,
        }) end
    for _, part in ipairs(data.parts) do
        if type(part) == 'table' and type(part.text) == 'string' then
            local ms = math.tointeger(part.ms) or 3000
            show_caption(part.text, ms)
            Wait(ms)
        end
    end
end

local function pump()
    if running then return end
    running = true
    CreateThread(function()
        while queue:size() > 0 do
            local data = queue:pop(GetGameTimer())
            if not data then break end
            pcall(play, data)
            Wait(Expression.LINE_GAP_MS)
        end
        running = false
    end)
end

-- O áudio que chegou depois da legenda (voz do Kokoro sintetizada na hora no motor): toca no ped de
-- quem falou, com a mesma voz; a legenda já saiu.
RegisterNetEvent('lw_bridge:talk:audio', function(data)
    if type(data) ~= 'table' or type(data.audio) ~= 'table' then return end
    local seq = math.tointeger(data.seq)
    local r = playback:late(seq, GetGameTimer(), data.audio.ms)
    if r == 'stash' then
        stashed[seq] = data.audio
        return
    end
    if not r then return end -- outra fala já saiu, ou a cena seguiu: tocaria fora de ordem
    CreateThread(function()
        if r > 0 then Wait(r) end
        TriggerEvent('lw_bridge:voice:play', data.audio, speaker_ped(data))
    end)
end)

-- Falas da história pedidas ao servidor (com voz, client/story.lua): a cena conta como ocupada até elas
-- chegarem, ou até o prazo (renovado a cada pedido e a cada chegada) passar sem nenhuma.
-- O prazo: o servidor renderiza uma fala por vez, cada uma em até 3 s (RENDER_TIMEOUT_MS), e manda em
-- seguida; passou disso sem nenhuma chegar, a cena segue sem esperar (revisão do PR 118, rodada 4).
local expected, expect_until = 0, 0
local EXPECT_MS = Voice.RENDER_TIMEOUT_MS + 1500

---@param ms integer? prazo para a fala pedida chegar (padrão: EXPECT_MS)
LwTalkExpect = function(ms)
    expected = expected + 1
    expect_until = math.max(expect_until, GetGameTimer() + (ms or EXPECT_MS))
end

local function enqueue(data)
    if type(data) ~= 'table' or type(data.parts) ~= 'table' then return end
    if data.story and expected > 0 then
        expected = expected - 1
        expect_until = math.max(expect_until, GetGameTimer() + EXPECT_MS)
    end
    -- O nome de quem fala já vem prefixado em cada parte pelo servidor ("Carlos: ...").
    -- Com áudio, as partes duram o áudio (a boca e a legenda terminam junto com a voz).
    if type(data.audio) == 'table' and math.tointeger(data.audio.ms) then
        data.parts = Voice.scale_parts(data.parts, data.audio.ms)
    end
    -- Fala de espera (VOZ-02): não entra atrás de uma fala que ainda demora a acabar (a resposta da IA seria
    -- empurrada para depois dela, e a espera já terá passado). A resposta que chega depois dela espera o fim.
    -- Conta também a voz da resposta anterior ainda tocando (busy_until) e o áudio atrasado dela que ainda vem.
    if data.filler then
        local now = GetGameTimer()
        if Voice.filler_too_late(data, math.max(queue:wait_ms(now), playback:blocked_ms(now)), playback:late_expected(now)) then return end
    end
    if not queue:push(data, GetGameTimer(), Expression.parts_ms(data.parts) + Expression.LINE_GAP_MS) then return end -- fila cheia: a fala nova cai
    pump()
end

RegisterNetEvent('lw_bridge:talk:say', enqueue)

-- Fala de cena da história (client/story.lua): a MESMA fila (uma fala por vez), com o ped local da cena.
-- Evento local (AddEventHandler): o servidor não dispara este.
AddEventHandler('lw_bridge:talk:say_local', enqueue)

-- A cena da história (client/story.lua, op wait_lines) espera a fila esvaziar antes de um cartão.
-- Global do recurso (os client_scripts do lw_bridge dividem o mesmo Lua).
LwTalkIdle = function()
    if expected > 0 and GetGameTimer() >= expect_until then expected = 0 end -- não chegou: segue sem ela
    return not running and queue:size() == 0 and expected == 0
end
