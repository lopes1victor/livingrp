fx_version 'cerulean'
game 'gta5'
lua54 'yes'

name 'lw_bridge'
description 'Living World: ponte entre o FiveM/Qbox e o motor (docs/CONTRACT.md v0.5)'
version '0.5.0'

dependencies {
    'ox_lib',
    'qbx_core',
}

-- Lógica pura em modules/ (testada com busted em tests/); natives só em server/.
-- Os módulos são carregados pelo require do ox_lib (modules.*, server.*).
server_scripts {
    '@ox_lib/init.lua',
    'server/main.lua',
}

-- Cliente: telefonia (sugestão de contato via npwd) e orquestrador físico (ADR 0002: sondas de
-- spawn/visibilidade e aplicação de 'lw:drive' no dono). O ox_lib é usado pelo físico (lib.callback, cache).
client_scripts {
    '@ox_lib/init.lua',
    'client/phone.lua',
    'client/physical/main.lua',
    -- Painel do governador (/governo; ADR 0011 §5): menu do ox_lib a partir do gov.panel.
    'client/gov.lua',
    -- Expressividade do NPC (boca, rosto, olhar, gesto; state bag lw:expr e export react).
    'client/expression.lua',
    -- Conversa presencial (/falar; capacidade talk): caixa de texto + legenda e fala ambiente do NPC.
    'client/talk.lua',
    -- Relógio do jogo = hora virtual do motor (opt-in: lw_sync_game_clock 1).
    'client/clock.lua',
}

-- Módulos puros que o cliente carrega pelo require do ox_lib.
files {
    'modules/gov/menu.lua',
    'modules/talk/expression.lua',
}
