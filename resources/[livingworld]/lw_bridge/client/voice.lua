-- lw_bridge (cliente): voz no jogo (capacidade voice; convar lw_voice_enabled, use `setr`).
--  * lw_bridge:voice:play (local, de client/talk.lua): toca o áudio da fala no recurso lw_voice (NUI) e,
--    enquanto toca, atualiza volume e lado (pan) pela distância e pelo ângulo entre a câmera e o ped.
--  * Microfone: o lw_voice grava no push-to-talk e dispara lw_voice:utterance; aqui a fala vai ao
--    servidor da ponte com a escolha aberta (se houver) e a direção da câmera (desempata o NPC).
--  * Escolha da história por voz: a cena abre/fecha a escolha com lw_voice:prompt_open/prompt_close;
--    a escolha casada volta como lw_voice:choice { run_id, prompt_id, option } (a cena aplica como o
--    clique). Nunca pop-up: a dúvida vira pergunta de um NPC da cena (servidor).
local Voice = require 'modules.voice.voice'
local Scene = require 'modules.voice.scene'

local enabled = GetConvarInt('lw_voice_enabled', 0) == 1
local POS_INTERVAL_MS = 100
local seq = 0

local function camera()
    local rot = GetGameplayCamRot(2)
    local yaw = math.rad(rot.z)
    local c = GetGameplayCamCoord()
    return { x = c.x, y = c.y, z = c.z }, { x = -math.sin(yaw), y = math.cos(yaw) }
end

local function place(ped)
    if not ped or not DoesEntityExist(ped) then return Voice.spatial(nil, nil, nil) end
    local me, fwd = camera()
    local p = GetEntityCoords(ped)
    return Voice.spatial(me, fwd, { x = p.x, y = p.y, z = p.z + 0.6 })
end

AddEventHandler('lw_bridge:voice:play', function(audio, ped)
    if not enabled or type(audio) ~= 'table' or type(audio.b64) ~= 'string' then return end
    seq = seq + 1
    local id = ('%s:%d'):format(tostring(audio.id), seq)
    local volume, pan = place(ped)
    TriggerEvent('lw_voice:play', { id = id, b64 = audio.b64, volume = volume, pan = pan })
    if not ped then return end
    CreateThread(function()
        local stop = GetGameTimer() + (math.tointeger(audio.ms) or 0) + 300
        while GetGameTimer() < stop do
            Wait(POS_INTERVAL_MS)
            local v, p = place(ped)
            TriggerEvent('lw_voice:pos', { id = id, volume = v, pan = p })
        end
    end)
end)

AddEventHandler('lw_voice:prompt_open', function(p) Scene.open(p) end)
AddEventHandler('lw_voice:prompt_close', function(prompt_id) Scene.close(prompt_id) end)

AddEventHandler('lw_voice:utterance', function(b64)
    if not enabled or not Voice.valid_utterance_audio(b64) then return end
    local _, fwd = camera()
    TriggerLatentServerEvent('lw_bridge:voice:utterance', Voice.LATENT_BPS, { audio_b64 = b64, prompt = Scene.wire(), cam = fwd })
end)

-- O que o motor entendeu: o lw_voice mostra "Você: ..." (ou o aviso de que não entendeu).
RegisterNetEvent('lw_bridge:voice:heard', function(r)
    if type(r) ~= 'table' then return end
    TriggerEvent('lw_voice:heard', { kind = r.kind, text = type(r.text) == 'string' and r.text or nil })
end)

RegisterNetEvent('lw_bridge:voice:choice', function(c)
    if type(c) ~= 'table' or type(c.prompt_id) ~= 'string' or type(c.option) ~= 'string' then return end
    Scene.close(c.prompt_id)
    TriggerEvent('lw_voice:choice', { run_id = c.run_id, prompt_id = c.prompt_id, option = c.option })
end)
