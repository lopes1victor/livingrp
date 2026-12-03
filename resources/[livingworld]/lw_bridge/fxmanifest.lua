fx_version 'cerulean'
game 'gta5'
lua54 'yes'

name 'lw_bridge'
description 'Living World: ponte entre o FiveM/Qbox e o motor (docs/CONTRACT.md v0)'
version '0.1.0'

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

-- Cliente mínimo da telefonia: sugestão de contato via exports.npwd:fillNewContact.
client_scripts {
    'client/phone.lua',
}
