# Residência oficial e palácio do governador

O governador mora numa mansão com seguranças e uma viatura da PM na porta, e despacha num gabinete
dentro do palácio. Tudo é opt-in e vive na `lw_bridge` (cliente e servidor) mais uma rota do motor.

- **Residência oficial**: Richman Villa (DLC "A Safehouse in the Hills") quando o build do jogo for 3717
  ou maior; senão, a casa do Michael (vanilla). A escolha é automática pelo `GetGameBuildNumber`.
- **Palácio**: a fachada da prefeitura de Rockford Hills (ou o tribunal de Davis) tem a interação
  "Entrar no palácio"; ela leva, com fade de tela, ao gabinete: um escritório executivo do Finance & Felony
  (Arcadius ou Maze Bank Tower), tema sóbrio, sem "swag", com mesa do governador, recepção e dois
  funcionários trabalhando.
- **Segurança**: 4 seguranças em postos fixos (portão, porta, 2 jardins) e uma viatura da PM com 2
  policiais na porta, criados só perto do governador e fora da vista dele.
- **Lar**: o spawn do governador passa a ser a residência oficial.

## O que o servidor já tem (verificado, só leitura)

| Item | Estado em `D:/LivingWorld/server-data` |
| --- | --- |
| `bob74_ipl` 2.7.1 | Instalado em `resources/[standalone]/bob74_ipl`, iniciado por `ensure [standalone]`. Já carrega a casa do Michael, os 4 escritórios do Finance & Felony e as 3 mansões (as mansões só se `IsDlcPresent(mp2025_02)`). |
| Build | `server.cfg`: `sv_enforceGameBuild 3258`. Neste build as mansões do DLC **não existem**. |
| `ox_target` | Instalado e iniciado (`ensure ox_target`). Usado só por export (`addSphereZone`). Sem ele, a ponte mostra texto e [E]. |
| `qbx_spawn` / `qbx_core` | `qbx_spawn` ativo; `qbx_core` 1.24.1 com `GetMetadata` / `SetMetadata` e o evento `QBCore:Client:OnPlayerLoaded`. |

Nada em `server-data` foi alterado. Os interiores são ligados pelos **exports** do `bob74_ipl`
(`GetMichaelObject`, `GetMansion2`, `GetFinanceOffice1Object`, `GetFinanceOffice2Object`).

## Coordenadas

`ref` = referência pública (comentários do `bob74_ipl`, MIT, e IDs de interior do jogo). `est` =
**estimativa que precisa ser conferida em jogo** (use `/lwpos`, abaixo). Tudo fica em
`resources/[livingworld]/lw_bridge/modules/places/config.lua`.

### Residências

| Residência | Interior | Ponto | Coordenada | Origem |
| --- | --- | --- | --- | --- |
| Casa do Michael (`michael`, build qualquer) | 166657 | porta (spawn de fora) | -816.72, 179.10, 72.15, h 270 | est |
| | | dentro (sala) | -802.31, 175.06, 72.84, h 110 | ref |
| | | postos 1 a 4 (portão, porta, jardim frente, jardim fundos) | ver `config.lua` | est |
| | | viatura da PM + 2 policiais | -823.5, 181.5, 71.9 | est |
| Richman Villa (`richman`, build >= 3717) | 302593 | porta = dentro | -1630.43, 470.85, 128.0 | ref |
| | | postos 1 a 4 e viatura | ver `config.lua` | est |

Na Richman Villa a porta e o "dentro" são o mesmo ponto de referência da mansão; na casa do Michael
há um par de teleporte (porta de fora <-> sala), já que a porta vanilla não abre.

### Palácio

| Ponto | Coordenada | Origem |
| --- | --- | --- |
| Fachada Rockford Hills (`rockford`, padrão) | -544.9, -204.4, 38.2, h 210 | est |
| Fachada Davis (`davis`) | 360.9, -1584.7, 29.3, h 320 | est (aproximação pela delegacia de Davis) |
| Gabinete Arcadius (`arcadius`, padrão; tema `classical`) | entrada -141.20, -620.91, 168.82 | ref |
| Gabinete Maze Bank Tower (`maze`; tema `conservative`) | entrada -75.85, -826.99, 243.39 | ref |
| Mesa, recepção e equipe dos gabinetes | ver `config.lua` | est |

As prefeituras de Rockford Hills e de Davis **não têm interior vanilla**: só a fachada é o ponto de
entrada; o interior é o escritório executivo (por isso os dois pontos ficam em lugares diferentes).

## O que muda no build 3717

- **Trocar o build é decisão sua**: `sv_enforceGameBuild 3717` faz o FiveM baixar arquivos no cliente de
  cada jogador. Esta entrega **não** muda o build; fica funcionando no 3258 com a casa do Michael.
- Com 3717 ou maior e `lw_places_residence auto`, a residência passa a ser a Richman Villa sozinha,
  no próximo restart do recurso. Não há nada a editar.
- Com `lw_places_residence richman` num build abaixo de 3717, a ponte recusa e cai na casa do Michael
  (o log do cliente diz `build_too_low`). O build 3751 tem relato de crash: prefira 3717 até testar.
- O `bob74_ipl` só liga as mansões com o DLC `mp2025_02` presente (que o build 3717 traz) e faz o
  cull das mansões "genéricas" por conta própria (`mansionCullHandler.lua`).
- Os seguranças, a viatura e o spawn não dependem do build; só as coordenadas da residência mudam.

## Como trocar de residência, palácio e gabinete

No `server.cfg` (`setr`, porque o cliente também lê), depois de reiniciar `lw_bridge`:

```
setr lw_places_residence auto      # auto | michael | richman
setr lw_places_facade rockford     # rockford | davis
setr lw_places_office arcadius     # arcadius | maze
```

Para acrescentar uma residência (por exemplo, a Vinewood Residence do mesmo DLC): copie uma entrada de
`RESIDENCES` em `modules/places/config.lua` (interior, porta, dentro, 4 postos, viatura), acrescente a chave
em `RESIDENCE_ORDER` se quiser que o modo `auto` a escolha, e cubra com um caso em
`tests/places_spec.lua`. Os IPLs/entity sets entram em `apply_residence_style` (`client/places.lua`).

## O que você precisa configurar

**Servidor FiveM (`server.cfg`)**, nada disso está ligado por padrão:

```
setr lw_places_enabled 1           # liga a residência, o palácio e o lar
setr lw_places_spawn first         # first (só na 1a entrada) | always | off
# opcionais
setr lw_places_spawn_at door       # door | inside (onde o governador aparece)
set  lw_places_palace_gov_only 0   # 1 = só o governador entra no palácio
```

Não é preciso `ensure` novo: o código roda dentro da `lw_bridge`.

**Motor (`engine/.env`)**:

```
LW_GOV_ENABLED=true
LW_GOV_RESIDENCE_ENABLED=true
```

e rodar `npm run migrate` (migração 0055) e `npm run seed` (cria os 4 seguranças). Sem o motor, ou sem a
flag, ninguém é governador para a ponte; para testar só a parte do jogo, use
`set lw_places_force_governors "QBX12345"` (citizenid do seu personagem).

**Spawn pelo `qbx_spawn` (opcional, sua escolha)**: a ponte já leva o governador para a residência logo
depois de o `qbx_spawn` posicioná-lo (sem editar nada de terceiros), com a tela escura nesse intervalo. Se
quiser também a opção na tela de escolha do `qbx_spawn`, acrescente em
`resources/[qbx]/qbx_spawn/config/client.lua`:

```lua
{ label = 'Residência oficial', coords = vec4(-816.72, 179.10, 72.15, 270.0) },
```

**`lw_npc_ped_models` / `lw_npc_vehicle_models`**: não precisam mudar (os peds e a viatura da residência são
locais e não passam pelo orquestrador físico).

## Como funciona

- `GET /v1/bridge/residence?citizenid=` (motor): diz se o jogador é o governador e lista os seguranças do
  papel `gov_staff.role = 'seguranca_residencia'` (slots 1 a 4 = portão, porta, jardim 1 e 2). Contrato em
  `docs/CONTRACT.md`.
- **Escolta e residência não se misturam**: o comboio (`escort.ts`) só escolhe `role = 'seguranca'`; os da
  residência têm o papel próprio da migração 0055, sem carro, e ficam fora do comboio, da prontidão do
  motorista e da escolta a pé.
- **Seguranças**: o slot do motor liga o segurança ao posto; o nome dele (do motor) fica no seed
  determinístico (UUIDs `10000000-0000-4000-8000-0000000000{21..24}`). Se o motor não responder, os postos
  existem do mesmo jeito, com seguranças anônimos.
- **Materialização** (`modules/places/materialize.lua`): cria só até 120 m do posto e com o posto escondido
  (fora da tela ou atrás de parede/objeto, com sonda de linha de visão), ou com a tela apagada (os fades de
  entrada e do lar); apaga só além de 160 m e escondido (além de 400 m, sempre). Quem morre só volta depois
  de 120 s, e longe da vista. Peds e viatura são **locais ao cliente do governador** (não aparecem para
  outros jogadores e não sobram quando ele sai); tornar visível para todos é uma etapa futura.
- **Lar**: no `QBCore:Client:OnPlayerLoaded`, o cliente escurece a tela, o servidor decide
  (`lw_bridge:places:home_spawn`) e, no modo `first`, grava o metadata `lw_home_set` pelo export
  `qbx_core:SetMetadata`. Depois disso o `qbx_spawn` volta a valer.
- `/residencia` marca a casa no mapa; `/lwpos` copia `vec4(x, y, z, h)` da sua posição.

## Atenção: prólogo "A Posse"

O prólogo da história (`LW_STORY_PROLOGUE_ENABLED`, `client/story.lua`) também teleporta o personagem que vira governador
no primeiro login. As duas coisas não se coordenam ainda: no primeiro login do governador, o que rodar por último
vence a posição. Para testar a residência sem o prólogo, use `setr lw_story_skip_prologue 1`. Fazer o fim do prólogo
terminar na porta da residência é uma etapa seguinte (não está nesta entrega).

## Calibrar as coordenadas `est`

1. `setr lw_places_enabled 1`, reinicie a `lw_bridge` e entre como governador (ou `lw_places_force_governors`).
2. Vá ao ponto desejado (porta, cada posto, ao lado da viatura, mesa do gabinete) e use `/lwpos`.
3. Cole o `vec4` na entrada correspondente de `modules/places/config.lua` e reinicie a `lw_bridge`.

## Roteiro de teste manual

Pré-requisitos: motor com as flags acima e `npm run seed` feito; `setr lw_places_enabled 1`; personagem
governador; build 3258 (casa do Michael).

1. **Escolha**: no F8 do cliente aparece `build 3258: residência michael (auto), palácio rockford, gabinete arcadius`.
2. **Lar**: saia e entre de novo no personagem governador: a tela escurece, o governador aparece na porta da
   casa do Michael, a tela volta e a notificação "Bem-vindo à Casa do Michael" aparece. Na segunda entrada
   (`first`) o `qbx_spawn` vale. Com `lw_places_spawn always`, repete em toda entrada.
3. **Interior**: com o alvo (olho do `ox_target`) na porta, "Entrar na residência oficial" leva, com fade, à
   sala com o interior carregado (chão firme, sem buraco); "Sair da residência" volta à porta.
4. **Seguranças e PM**: a pé, afaste-se mais de 200 m e volte devagar: ninguém aparece nem some à sua vista;
   perto da casa há o segurança do portão, o da porta, dois rondando o jardim e a viatura com a luz azul acesa
   (sem sirene) e 2 PMs ao lado. Entre na casa e olhe de dentro: continuam lá fora quando você sai (a tela
   está escura na troca).
5. **Respawn**: mate um segurança (admin): ele só volta depois de ~2 min e fora da sua vista.
6. **Palácio**: vá à prefeitura de Rockford Hills (-544.9, -204.4), alvo em "Entrar no palácio": fade, o
   gabinete (Arcadius, tema clássico, sem bebidas e charutos) com a recepcionista e o assessor trabalhando.
   Na mesa, "Mesa do governador" abre o painel `/governo`. "Sair do palácio" na entrada volta à fachada.
7. **Outro jogador**: com `lw_places_palace_gov_only 1`, um não governador recebe "A entrada do palácio é
   restrita ao governador", e `/residencia` recusa (não é a casa dele).
8. **Sem ox_target** (opcional): `stop ox_target` e reinicie a `lw_bridge`: texto "[E] ..." perto dos pontos.
9. **Build 3717** (quando você decidir trocá-lo): `sv_enforceGameBuild 3717`; o F8 diz `residência richman (auto)`;
   repita 2 a 5 na Richman Villa. Se algum posto cair fora do terreno, calibre com `/lwpos`.
10. **Motor**: `curl -H "Authorization: Bearer <token>" "http://127.0.0.1:4100/v1/bridge/residence?citizenid=<citizenid>"`
    devolve `governor: true` e os 4 seguranças; um citizenid qualquer devolve `governor: false`.
