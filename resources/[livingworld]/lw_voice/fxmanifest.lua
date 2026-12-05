fx_version 'cerulean'
game 'gta5'
lua54 'yes'

name 'lw_voice'
description 'Living World: voz no jogo (NUI que toca a fala do NPC posicionada e grava o microfone no push-to-talk)'
version '0.1.0'

-- Só NUI e natives de tecla. A lógica (pedir áudio ao motor, posição, escolha por voz) fica na lw_bridge
-- (client/voice.lua, server/voice.lua); este recurso existe porque a ui_page da lw_bridge é o painel do governo.
-- Convar lw_voice_enabled (0; use `setr`).
client_scripts {
    'client/main.lua',
}

ui_page 'html/voice.html'

files {
    'html/voice.html',
    'html/voice.js',
}
