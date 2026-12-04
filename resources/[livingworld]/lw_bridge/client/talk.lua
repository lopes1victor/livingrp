-- lw_bridge (cliente): conversa presencial (extensão conversa-presencial).
--  * /falar (e tecla configurável em Configurações > Teclas > FiveM): pede ao servidor o NPC por perto,
--    abre a caixa de texto do ox_lib (lib.inputDialog) e devolve o texto ao servidor.
--  * lw_bridge:talk:say (resposta do NPC): legenda nativa do GTA (BeginTextCommandPrint) em partes e
--    fala ambiente do ped (PlayPedAmbientSpeechNative) escolhida pelo tom, com fallback silencioso.
-- O cliente nunca diz quem é o NPC nem quem fala: o servidor resolve.

local SPEECH_PARAM = 'SPEECH_PARAMS_FORCE_NORMAL'
local SPEECH_RANGE_M = 40.0

RegisterCommand('falar', function()
    TriggerServerEvent('lw_bridge:talk:open')
end, false)
RegisterKeyMapping('falar', 'Falar com o NPC por perto', 'keyboard', '')

RegisterNetEvent('lw_bridge:talk:prompt', function(token, name)
    local title = ('Falar com %s'):format(type(name) == 'string' and name or 'o NPC')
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

RegisterNetEvent('lw_bridge:talk:say', function(data)
    if type(data) ~= 'table' or type(data.parts) ~= 'table' then return end
    CreateThread(function()
        local ped
        if math.tointeger(data.ped_net_id) and NetworkDoesEntityExistWithNetworkId(data.ped_net_id) then
            ped = NetworkGetEntityFromNetworkId(data.ped_net_id)
            if not DoesEntityExist(ped) or #(GetEntityCoords(ped) - GetEntityCoords(PlayerPedId())) > SPEECH_RANGE_M then
                ped = nil
            end
        end
        if ped and type(data.speech) == 'table' then
            CreateThread(function() pcall(speak, ped, data.speech) end)
        end
        for _, part in ipairs(data.parts) do
            if type(part) == 'table' and type(part.text) == 'string' then
                local ms = math.tointeger(part.ms) or 3000
                show_caption(part.text, ms)
                Wait(ms)
            end
        end
    end)
end)
