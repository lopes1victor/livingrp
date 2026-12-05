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
    -- Briga no mundo (capacidade confront; ADR 0013): aplica lw:combat no dono, empurrão, golpes e qbx_medical.
    'client/physical/confront.lua',
    -- Painel do governador (/governo; ADR 0011 §5): tela própria em NUI (html/) a partir do
    -- gov.panel; `setr lw_gov_ui menu` volta ao menu do ox_lib.
    'client/gov.lua',
    -- Expressividade do NPC (boca, rosto, olhar, gesto; state bag lw:expr e export react).
    'client/expression.lua',
    -- Reconhecimento do governador na rua (capacidade recognition): pedestre perto reage pela API acima.
    'client/recognition.lua',
    -- Conversa presencial (/falar; capacidade talk): caixa de texto + legenda e fala ambiente do NPC.
    'client/talk.lua',
    -- Relógio do jogo = hora virtual do motor (opt-in: lw_sync_game_clock 1).
    'client/clock.lua',
    -- Voz no jogo (capacidade voice): áudio posicional da fala do NPC e microfone (NUI no recurso lw_voice).
    'client/voice.lua',
    -- Cenas da história (capacidade story; prólogo): fade, teleporte, roupa, peds de cena, falas e objetivo.
    'client/story.lua',
    -- Locais do governo (residência oficial e palácio; capacidade só do cliente, `setr lw_places_enabled 1`).
    'client/places.lua',
    -- Notícias (/noticias; capacidade press_feed, `setr lw_press_feed_enabled 1`): tela na mesma NUI (html/news.js).
    'client/news.lua',
}

-- Tela do painel do governador: HTML/CSS/JS puros, sem CDN nem build.
ui_page 'html/index.html'

-- Módulos puros que o cliente carrega pelo require do ox_lib, e os arquivos da NUI.
files {
    'modules/gov/menu.lua',
    'modules/physical/roadnode.lua', -- flags de nó de estrada (client/physical/main.lua)
    'modules/gov/view.lua',
    'modules/screens.lua', -- uma tela da NUI por vez (client/gov.lua, client/news.lua)
    'modules/news/feed.lua', -- pedido do feed com número (client/news.lua)
    'modules/talk/expression.lua',
    'modules/talk/recognition.lua',
    'modules/physical/guard.lua', -- segurança a pé ao lado do governador (client/physical/main.lua)
    'modules/physical/door.lua', -- segurança abre a porta do carro oficial (client/physical/main.lua)
    'modules/physical/combat.lua', -- briga no mundo no dono do ped (client/physical/confront.lua)
    'modules/places/config.lua', -- residência, palácio e postos (client/places.lua)
    'modules/places/home.lua',
    'modules/places/materialize.lua',
    'modules/places/rules.lua',
    'html/index.html',
    'html/style.css',
    'html/tax_estimate.js',
    'html/app.js',
    'html/news.js',
    'modules/voice/voice.lua', -- voz no jogo (client/talk.lua, client/voice.lua)
    'modules/voice/scene.lua', -- escolha aberta e NPC que confirma por voz (client/voice.lua, client/talk.lua)
    'modules/story/actors.lua', -- peds de cena: animações e regras de nascer/sumir (client/story.lua)
}
