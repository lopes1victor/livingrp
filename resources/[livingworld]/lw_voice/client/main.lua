-- lw_voice (cliente): ponte entre a lw_bridge e a NUI de áudio.
--  * lw_voice:play { id, b64, volume, pan } / lw_voice:pos { id, volume, pan } / lw_voice:stop: tocam a
--    fala do NPC na NUI (WebAudio: ganho + pan estéreo), com a posição atualizada pela lw_bridge.
--  * Push-to-talk: segure a tecla (Configurações > Teclas > FiveM, "Falar no microfone"; padrão U). A NUI
--    grava (getUserMedia, 16 kHz mono) e devolve o WAV em base64; sai como o evento local
--    lw_voice:utterance(b64, ms), que a lw_bridge manda ao servidor.
--  * /lw_voz_teste: confere se a NUI do FiveM consegue abrir o microfone (getUserMedia) e mostra o nível.
--  * lw_voice:heard { kind, text }: mostra "Você: ..." com o que o motor entendeu.
local enabled = GetConvarInt('lw_voice_enabled', 0) == 1
local MAX_RECORD_MS = 19000
local recording = false

local function feed(text)
    BeginTextCommandThefeedPost('STRING')
    AddTextComponentSubstringPlayerName(text)
    EndTextCommandThefeedPostTicker(false, true)
end

AddEventHandler('lw_voice:play', function(d)
    if not enabled or type(d) ~= 'table' or type(d.b64) ~= 'string' then return end
    SendNUIMessage({ type = 'play', id = tostring(d.id), b64 = d.b64, volume = tonumber(d.volume) or 1.0, pan = tonumber(d.pan) or 0.0 })
end)

AddEventHandler('lw_voice:pos', function(d)
    if not enabled or type(d) ~= 'table' then return end
    SendNUIMessage({ type = 'pos', id = tostring(d.id), volume = tonumber(d.volume) or 1.0, pan = tonumber(d.pan) or 0.0 })
end)

AddEventHandler('lw_voice:stop', function() SendNUIMessage({ type = 'stopall' }) end)

AddEventHandler('lw_voice:heard', function(r)
    if not enabled or type(r) ~= 'table' then return end
    SendNUIMessage({ type = 'heard', kind = r.kind, text = r.text })
end)

RegisterCommand('+lw_voz_falar', function()
    if not enabled or recording then return end
    recording = true
    SendNUIMessage({ type = 'rec_start', max_ms = MAX_RECORD_MS })
end, false)
RegisterCommand('-lw_voz_falar', function()
    if not recording then return end
    recording = false
    SendNUIMessage({ type = 'rec_stop' })
end, false)
RegisterKeyMapping('+lw_voz_falar', 'Falar no microfone (segure)', 'keyboard', 'U')

RegisterNUICallback('utterance', function(d, cb)
    cb('ok')
    if type(d) == 'table' and type(d.b64) == 'string' then TriggerEvent('lw_voice:utterance', d.b64, tonumber(d.ms)) end
end)

RegisterNUICallback('mic_error', function(d, cb)
    cb('ok')
    local err = type(d) == 'table' and tostring(d.error) or '?'
    print(('[lw_voice] microfone indisponível na NUI: %s'):format(err))
    feed('Microfone indisponível (' .. err .. '). Veja /lw_voz_teste.')
end)

-- Teste do microfone na NUI: getUserMedia funciona aqui? Imprime no F8 e mostra no feed.
RegisterCommand('lw_voz_teste', function()
    feed('Testando o microfone (fale algo por 2 segundos)...')
    SendNUIMessage({ type = 'probe' })
end, false)

RegisterNUICallback('probe', function(r, cb)
    cb('ok')
    if type(r) ~= 'table' then return end
    local line
    if not r.hasMediaDevices then
        line = 'NUI sem navigator.mediaDevices: o microfone não abre aqui (precisa do app de apoio).'
    elseif r.ok then
        line = ('Microfone OK na NUI: %s, pico %.2f%s'):format(tostring(r.device or '?'), tonumber(r.peak) or 0,
            (tonumber(r.peak) or 0) < 0.02 and ' (muito baixo: confira o dispositivo padrão do Windows)' or '')
    else
        line = 'getUserMedia falhou: ' .. tostring(r.error)
    end
    print('[lw_voice] ' .. line .. ' | ' .. json.encode(r))
    feed(line)
end)

if enabled then print('[lw_voice] voz no jogo ligada (segure a tecla de "Falar no microfone" para falar)') end
