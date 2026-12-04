-- lw_bridge (cliente): conversa presencial (capacidade talk).
--  * /falar (e tecla configurável em Configurações > Teclas > FiveM): pede ao servidor o NPC por perto,
--    abre a caixa de texto do ox_lib (lib.inputDialog) e devolve o texto ao servidor.
--  * lw_bridge:talk:say (resposta do NPC): legenda nativa do GTA (BeginTextCommandPrint) em partes e
--    fala ambiente do ped (PlayPedAmbientSpeechNative) escolhida pelo tom, com fallback silencioso.
--    Com `expressed`, a fala, a boca, o rosto, o olhar e o gesto vêm do client/expression.lua (state bag).
-- O cliente nunca diz quem é o NPC nem quem fala: o servidor resolve. Ele só manda para onde a câmera
-- aponta (x, y), que o servidor usa para desempatar entre os NPCs que ele mesmo achou no alcance.

local SPEECH_PARAM = 'SPEECH_PARAMS_FORCE_NORMAL'
local SPEECH_RANGE_M = 40.0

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

---Tenta cada fala da cadeia até o ped começar a falar; sem fala disponível, fica em silêncio.
local function speak(ped, chain)
    for _, name in ipairs(chain) do
        PlayPedAmbientSpeechNative(ped, name, SPEECH_PARAM)
        Wait(200)
        if IsAmbientSpeechPlaying(ped) then return true end
    end
    return false
end

-- Fila única de falas: uma resposta termina (legenda e fala) antes de a próxima começar; sem isso,
-- duas respostas seguidas alternariam as partes na mesma legenda.
local queue = {}
local running = false
local MAX_QUEUE = 6

local function play(data)
    local ped
    if math.tointeger(data.ped_net_id) and NetworkDoesEntityExistWithNetworkId(data.ped_net_id) then
        ped = NetworkGetEntityFromNetworkId(data.ped_net_id)
        if not DoesEntityExist(ped) or #(GetEntityCoords(ped) - GetEntityCoords(PlayerPedId())) > SPEECH_RANGE_M then
            ped = nil
        end
    end
    if ped and type(data.speech) == 'table' and data.expressed ~= true then
        CreateThread(function() pcall(speak, ped, data.speech) end)
    end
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
        while #queue > 0 do
            local data = table.remove(queue, 1)
            pcall(play, data)
        end
        running = false
    end)
end

RegisterNetEvent('lw_bridge:talk:say', function(data)
    if type(data) ~= 'table' or type(data.parts) ~= 'table' then return end
    -- O nome de quem fala já vem prefixado em cada parte pelo servidor ("Carlos: ...").
    if #queue >= MAX_QUEUE then table.remove(queue, 1) end
    queue[#queue + 1] = data
    pump()
end)
