# lw_bridge: teste manual no servidor local

Recurso: `resources/[livingworld]/lw_bridge`. Contrato: `docs/CONTRACT.md` (v0.1).

## 0. Testes automáticos (antes de tudo)

Precisa só do Docker. No Git Bash, na raiz do repositório:

```bash
sh "resources/[livingworld]/lw_bridge/tests/run.sh"
```

Faz `luac -p` (Lua 5.4) em todos os `.lua` do recurso e roda o `busted` em `tests/*_spec.lua`
(fila/backoff, dedupe de comandos, deadline, validação, dinheiro com idempotência, telefonia, guarda de segurança).
A primeira execução constrói a imagem `lw-bridge-tests:lua5.4` (cerca de 1 minuto).
No PowerShell: `bash "resources/[livingworld]/lw_bridge/tests/run.sh"`.

## 1. Configuração

1. Copie `lw_secrets.cfg.example` (raiz do repo) para `lw_secrets.cfg` na pasta do `server.cfg`
   e troque o token. O arquivo real está no `.gitignore`.
2. No `server.cfg` (não versionado), depois de `ensure qbx_core`, `ensure [qbx]` e `ensure [standalone]`:
   ```cfg
   exec lw_secrets.cfg
   ensure lw_bridge
   ```
   O `server.cfg.example` traz essas linhas comentadas logo após o `ensure lw_bootfix`.
3. Convars (todas opcionais, exceto o token): veja a lista comentada em `lw_secrets.cfg.example`.
   Para ver cada evento e comando no console: `set lw_debug 1`.

## 2. Sem o motor (o recurso não pode quebrar)

1. Garanta que nada escuta em `lw_engine_url` (padrão `http://127.0.0.1:4100`).
2. Suba o servidor (ou `ensure lw_bridge` no console do txAdmin).
3. Esperado no console:
   - `[lw_bridge] [info] iniciando: motor=http://127.0.0.1:4100 token=definido ...` (o token **nunca** aparece);
   - `[lw_bridge] [warn] health do motor falhou em ... a ponte segue rodando e enfileirando eventos`;
   - **um** aviso `motor indisponível (...)` (os avisos só se repetem quando o estado muda).
4. Entre no jogo e escolha um personagem: nenhum erro de script; os eventos ficam na fila em memória
   (`player.position` é coalescida por jogador, então a fila não cresce com o tempo parado).
5. Sem token (`lw_engine_token` vazio): aviso `lw_engine_token não definido` no start e `HTTP 401` quando o
   motor estiver de pé; o recurso continua rodando.

## 3. Com o mock do motor

O mock (`tools/lw-mock-engine/mock-engine.mjs`, Node 18+, sem dependências) implementa as rotas do
contrato em memória e loga tudo que recebe. Não é o motor real.

```bash
LW_BRIDGE_TOKEN="o-mesmo-token-do-lw_secrets.cfg" node tools/lw-mock-engine/mock-engine.mjs
# PowerShell: $env:LW_BRIDGE_TOKEN="..."; node tools/lw-mock-engine/mock-engine.mjs
```

1. Reinicie a ponte (`ensure lw_bridge`). Esperado: `motor ok (versão mock-0, ...)` e `motor conectado`.
2. Eventos enfileirados durante o passo 2 são entregues (o mock loga `evento player.loaded {...}`).
3. Entre com um personagem: `player.loaded` com `citizenid`, `name`, `phone_number`, `coords`, `heading`;
   depois `player.position` a cada `lw_position_interval_ms` (5 s).
4. Saia para o menu de personagens (`/logout`): `player.dropped` com `reason: "logout"`.
   Desconecte: `player.dropped` com o motivo do FiveM.
5. Derrube o mock com o jogador em jogo, espere 30 s e suba de novo: as posições pendentes chegam
   (só a mais recente de cada jogador) e não há duplicatas (o mock responderia `duplicates`).

### Comandos de dinheiro

Pegue o `citizenid` no log do `player.loaded`. Em outro terminal (troque `TOKEN` e `CID`):

```bash
B=http://127.0.0.1:4100; H="Authorization: Bearer TOKEN"
# pagar $50 (5000 centavos = 50 unidades do Qbox)
curl -s -H "$H" -H "Content-Type: application/json" $B/mock/commands \
  -d '{"type":"money.pay_player","payload":{"citizenid":"CID","account":"bank","amount_cents":5000,"reason":"teste lw","idempotency_key":"teste-pay-1"}}'
# cobrar $25 (2500 centavos)
curl -s -H "$H" -H "Content-Type: application/json" $B/mock/commands \
  -d '{"type":"money.charge_player","payload":{"citizenid":"CID","account":"bank","amount_cents":2500,"reason":"teste lw","idempotency_key":"teste-charge-1"}}'
# ver o que o mock recebeu
curl -s -H "$H" $B/mock/state
```

Conferir:

| Caso | Como | Esperado |
|---|---|---|
| Pagar | comando acima | resultado `ok` `{paid:true}`; banco +50 no jogo; extrato "Living World" no Renewed-Banking |
| Cobrar | comando acima | `ok` `{charged:true}`; banco -25; o jogador é salvo no banco na hora (`Save`) |
| Idempotência | repetir o **mesmo** curl (mesma `idempotency_key`, novo comando) | `ok` igual, **saldo não muda de novo** |
| Idempotência após reinício | `restart lw_bridge` e repetir | igual ao anterior (chave persistida em KVP) |
| Reinício + deadline vencido | repetir a mesma `idempotency_key` com `"deadline_s": -1` depois do `restart lw_bridge` | resultado **original** (`ok`), nunca `deadline`; saldo não muda |
| Chave reutilizada | mesma `idempotency_key` com outro `amount_cents` | `rejected` `idempotency_key_conflict` |
| Saldo insuficiente | cobrar mais que o saldo do banco | `failed` `insufficient_funds` `{charged:false}`; saldo intacto |
| Centavos quebrados | `amount_cents: 2550` | `rejected` `amount_not_multiple_of_100` |
| Jogador offline | `citizenid` de alguém fora do jogo | `rejected` `player_offline` (o motor reenfileira com a mesma chave) |
| Deadline | `"deadline_s": -1` no corpo do `/mock/commands` | `failed` "deadline" |
| Tipo desconhecido | `{"type":"server.exec","payload":{}}` | `rejected` `unknown_command_type` |

### Celular (npwd): mensagens e ligações para NPC

ADR `docs/adr/0003-telefonia-npc-npwd.md`; contrato v0.1 (§1 `phone.*`, §2 `phone.*`, §4).
Pré-requisitos: `npwd` e `qbx_npwd` iniciados antes (ou depois, tanto faz) da `lw_bridge`; personagem com
o item `phone`; mock rodando. O mock já serve o Carlos (`5550100001`) em `GET /v1/bridge/npc-numbers`.
Para trocar a lista: `curl -s -H "$H" -H "Content-Type: application/json" $B/mock/npc-numbers -d '{"numbers":[...]}'`
(a ponte relê em até 60 s; `set lw_phone_refresh_s 10` acelera o teste).

0. **Colisão (uma vez, administrador, só leitura):** no MariaDB,
   `SELECT citizenid FROM players WHERE phone_number LIKE '5550%' OR JSON_VALUE(charinfo,'$.phone') LIKE '5550%';`
   deve vir vazio.
1. **Registro:** `ensure lw_bridge`. Esperado no console:
   `npwd: onMessage/onCall registrados para 1 número(s) de NPC` e `números de NPC: 1 ativos (+1 / -0)`.
   Nenhum `já pertence a um jogador`.
2. **Número inválido do motor:** troque a lista no mock para incluir `{"number":"5551234567",...}`.
   Esperado: `npc-numbers: item N ignorado: número fora do padrão ...`; o Carlos continua funcionando.
3. **Mensagem do jogador → NPC:** no app Mensagens, nova conversa para `5550100001`, enviar "me busca".
   Esperado: no mock, **um** `evento phone.message.inbound` com `from_citizenid` do personagem,
   `from_number` = número do personagem, `to_number: "5550100001"`, `text: "me busca"`,
   `npwd_conversation_id` e `has_embed: false`.
4. **Formato com hífen:** repetir digitando `555-010-0001`. Anotar se a UI do npwd normaliza o número.
   Se não normalizar, o npwd não chama o `onMessage` e nenhum evento chega (risco conhecido do ADR); anotar no PR.
5. **NPC → jogador (online):** (troque `CID` e `FONE` pelo `citizenid` e `phone_number` do `player.loaded`)
   ```bash
   curl -s -H "$H" -H "Content-Type: application/json" $B/mock/commands \
     -d '{"type":"phone.send_message","payload":{"from_number":"5550100001","to_citizenid":"CID","to_number":"FONE","text":"Tô chegando."}}'
   ```
   Esperado: notificação no celular, mensagem na conversa do `5550100001`; resultado
   `ok` `{delivered:true, online:true}`.
6. **NPC → jogador (offline):** desconecte, repita o comando, reconecte. Esperado: resultado
   `ok` `{delivered:true, online:false}` e a mensagem aparece não lida na conversa.
7. **Idempotência:** o motor reentrega o mesmo comando (mesmo `id`) após `restart lw_bridge`.
   Com o mock: crie o comando com a ponte parada (`stop lw_bridge`), suba a ponte, espere o `ok`, e
   rode `restart lw_bridge` antes do mock registrar o resultado (ou confira no `GET /mock/state` que só
   houve um resultado). Esperado: **uma** mensagem no celular. Registro em KVP: `phone:send:<id>`.
8. **Recusas** (nada chega ao celular):

   | Caso | Payload | Esperado |
   |---|---|---|
   | Origem fora da lista | `from_number: "5550199999"` | `rejected` `unknown_from_number` |
   | Destino é NPC | `to_number: "5550100001"` | `rejected` `invalid_to_number` |
   | Número errado do jogador online | `to_number` diferente do personagem | `rejected` `to_number_mismatch` |
   | Texto vazio | `text: "  "` | `rejected` `text_empty` |
   | Texto longo | 501 caracteres | `rejected` `text_too_long` |
   | npwd parado | `stop npwd` (ambiente de teste) | `failed` `npwd_unavailable` |

9. **Sugestão de contato:**
   ```bash
   curl -s -H "$H" -H "Content-Type: application/json" $B/mock/commands \
     -d '{"type":"phone.suggest_contact","payload":{"to_citizenid":"CID","number":"5550100001","display_name":"Carlos"}}'
   ```
   Esperado: o npwd abre Contatos com "Carlos" / `5550100001` preenchidos (abra o celular se estiver fechado);
   resultado `ok` `{shown:true}`. Após confirmar, a conversa passa a mostrar "Carlos".
   Sem o item `phone`: `ok` `{shown:false}`. Jogador offline: `rejected` `player_offline`.
   Cliente travado/sem resposta em 10 s (`lw_phone_contact_timeout_ms`): `failed` `client_timeout`.
10. **Ligação:** ligar para `5550100001`. Esperado: a ligação cai como indisponível em poucos segundos,
    chega um SMS do `5550100001` com o texto de `lw_phone_call_reply` ("Não consigo atender agora. Me manda
    mensagem."), o mock recebe `evento phone.call.inbound` com `outcome: "auto_declined"` e o celular continua
    utilizável (ligar de novo funciona; sem chamada pendurada).
11. **Restart do npwd** (ambiente de teste): `restart npwd`, esperar o `qbx_npwd` recarregar os jogadores,
    repetir 3 e 10. Esperado: a ponte loga o registro de novo sozinha; **um** SMS automático por ligação
    (não dois: o `onCall` é registrado uma única vez por ciclo do npwd).
12. **Restart da ponte:** `restart lw_bridge`, repetir 3 e 10. Esperado: funciona sem reiniciar o npwd;
    **um** SMS automático por ligação.
13. **Número removido:** troque a lista do mock para `[]`, espere o refresh (`-1` no log), mande mensagem e
    ligue para o `5550100001`. Esperado: nenhum evento; a ligação cai como indisponível sem SMS.
14. **Grupo:** conversa em grupo com o Carlos e outro jogador. Esperado: nenhum evento (o npwd só chama o
    `onMessage` em conversa 1:1) — comportamento documentado, não bug.

### Comandos físicos (npc.*) — ADR 0002

Pré: mock rodando, 1 jogador em jogo (2 para os casos de posse/testemunha), `set lw_debug 1`.
**Não** ligue `sv_protectServerEntities` (quebra qbx_busjob/qbx_police/qbx_garbagejob). Convars físicos
opcionais: veja `docs/CONTRACT.md` §2 "Regras físicas" (v0.2).

O atalho `tools/lw-mock-engine/npc.mjs` enfileira os comandos no mock (mesmo `LW_BRIDGE_TOKEN`) e lista os
`npc.entity.state` recebidos. O NPC de teste usa `citizen_id` fixo (`LW_NPC_CID`, padrão
`c0ffee00-0000-4000-8000-000000000001`). Pegue suas coordenadas com `/coords` (ox_lib/txAdmin) ou no
`player.position` do log do mock; `CID` é o `citizenid` do seu personagem.

```bash
export LW_BRIDGE_TOKEN="o-mesmo-token"     # PowerShell: $env:LW_BRIDGE_TOKEN="..."
N="node tools/lw-mock-engine/npc.mjs"
$N materialize --player CID --at X,Y,Z    # âncora: um ponto ~250 m de você, numa rua
$N state                                  # eventos npc.entity.state + resultados
$N drive --follow CID                     # vir até o jogador (estaciona: park padrão com --follow)
$N drive --to X,Y,Z --style careful       # dirigir até um ponto
$N drive --to X,Y,Z --park                # dirigir e estacionar no acostamento
$N wait --player CID --timeout 60         # destranca e espera você entrar como passageiro
$N drive --to X,Y,Z --passenger CID       # levar o jogador (CARRYING)
$N dematerialize                          # when_hidden (padrão)  |  --now  |  --timeout 30
$N raw '{"type":"npc.materialize","payload":{"citizen_id":"c0ffee00-0000-4000-8000-000000000001","task_id":"t","ped_model":"u_m_y_zombie_01","relevant_citizenid":"CID","coords":{"x":0,"y":0,"z":0},"heading":0}}'
```

| # | Caso | Como | Esperado |
|---|---|---|---|
| F1 | Materializar oculto | parado olhando a rua; âncora ~250 m **atrás** de você | `ok {ped_net_id, vehicle_net_id, coords, heading, snapped_m}` + evento `materialized`; carro aparece fora da tela (girar a câmera durante o spawn não mostra "pop"); a 120–350 m de você |
| F2 | Sem ponto escondido | âncora a 2 km, ou em área aberta toda à sua frente | `failed no_hidden_spawn` e nada criado (a ponte não relaxa a regra) |
| F3 | Placa de jogador | `--plate` igual à placa de um carro seu (`player_vehicles`) | `rejected plate_conflict` |
| F4 | Modelo proibido / fora do mapa | comando `raw` acima (zumbi) ou `coords` 99999 | `rejected` `model_not_allowed` / `coords_out_of_map` |
| F5 | Já materializado | `materialize` de novo | `rejected invalid_state` (o primeiro continua) |
| F6 | Supersede | `drive --to ...` e, antes de chegar, outro `drive --to ...` | 1º `failed superseded`, 2º segue; um comando ativo por NPC |
| F7 | Dirigir até o jogador | `drive --follow CID`; ande 50 m | `en_route` a cada 5 s com `distance_remaining_m`; destino acompanha; ao chegar encosta 3 m à direita: `arrived` + `ok {parked:true}`; pisca-alerta. Rua sem acostamento/bloqueada: em 30 s `arrived {detail:"double_parked"}` + `ok {parked:false}` |
| F8 | Migração de posse | 2º jogador perto da rota, 1º se afasta | carro continua dirigindo (o novo dono reaplica `lw:drive` pela `rev`) |
| F9 | Stuck (escada) | bloqueie a rua com 2 carros, fique olhando | `stuck recover:1` (~20 s), `recover:2` (ré), `recover:3:skipped` (você é testemunha), depois `stuck` + `failed stuck`; depois só `dematerialize` é aceito (`drive` → `rejected invalid_state`). Mande `dematerialize --timeout 10` e entre no carro: `failed passenger_aboard` (ou prazo) não "revive" — `drive` continua `rejected invalid_state` até um dematerialize que apague + novo `materialize` |
| F9b | Queda no spawn | mande `materialize` e desconecte antes do `ok` | `failed player_unreachable`; repita 11 vezes com `lw_npc_max_physical 10`: nenhum `rejected capacity` (sem entrada zumbi) |
| F10 | Destruído / morto | exploda o carro / mate o motorista | `vehicle_destroyed` / `ped_dead` (inclusive pela sonda `IsPedDeadOrDying` do dono) + `failed` do comando ativo; `drive`/`wait` → `rejected invalid_state`; `dematerialize` espera ficar fora da sua visão (não some à vista) e apaga |
| F11 | Desmaterializar escondido | `dematerialize` com você olhando o carro | NPC sai vagando; some só fora da sua visão e a ≥ 120 m: `dematerialized` + `ok {hidden:true, vehicle_condition}` |
| F12 | Desmaterializar forçado | `dematerialize --timeout 10` e siga o carro de longe (> 120 m), olhando | após 10 s: `ok` com `detail:"forced"`, `hidden:false` |
| F13 | `now` | `dematerialize --now` | apaga na hora (`detail:"now"`) |
| F14 | Passageiro a bordo | entre no carro do NPC (está destrancado) com ele dirigindo e mande `dematerialize` | o carro **freia e para** (pisca-alerta) e nada é apagado com você dentro; ao sair, ele some (ou `failed passenger_aboard` se estourar `--timeout`); eventos `player_entered_vehicle`/`player_left_vehicle`; ao sair, o carro tranca |
| F15 | Jogador cai | `drive --follow CID` e desconecte | `player_unreachable {detail:"dropped"}` + `failed player_dropped`; o carro para |
| F16 | Fora do escopo | `/tp` para 2 km | após 10 s: `left_relevance`; `dematerialize` apaga direto (órfão) |
| F17 | Reinício da ponte | com o NPC no mundo: `restart lw_bridge` | nenhuma entidade da ponte sobra; `dematerialized {detail:"bridge_restart"}` com `task_id`/`command_id` do registro do servidor (KVP); comando que estava em execução, se reentregue, recebe `failed bridge_restart` (nunca reexecuta). Uma entidade **sua** marcada à mão com `lw:citizen_id` (script de cliente) é **ignorada** (não apagada) e aparece no log como marca fora do registro |
| F18 | Reinício do servidor | idem, reiniciando o FXServer | mesmo `bridge_restart` (lido do KVP `lw:phys_entities`) |
| F19 | TTL | `set lw_npc_idle_ttl_s 30`, materialize e espere 30 s sem comandos | `dematerialized {detail:"safety_ttl"}` (quando escondido) |
| F20 | Combustível | `Entity(veh).state.fuel` = 60 (o `fuel_pct` do comando); viagem longa | anotar se o carro fica sem combustível nativo (o dono aplica `SetVehicleFuelLevel` a cada `rev`) |
| F21 | Carjack/chaves | mire arma no motorista; tente puxá-lo | registrar comportamento (o ped não pode ser arrancado; se sair do banco > 10 s: `ped_dead {detail:"ped_left_vehicle"}`) |
| F22 | Salto sem testemunha | stuck como F9, mas afaste-se > 120 m e não olhe para o carro | `stuck recover:3` com `jump:{from,to,distance_m}` (40–80 m à frente, em direção ao destino); o carro segue dirigindo |
| F23 | Rota bloqueada | destino numa ilha/área sem estrada ligada, ou bloqueie o mesmo trecho 3 vezes em 3 min | `stuck {detail:"route_blocked"}` + `failed route_blocked` |
| F24 | Carro inutilizado | atire no motor / estoure 2 pneus durante `drive` | segue devagar; sem progresso por 30 s: `stuck {detail:"vehicle_disabled"}` + `failed vehicle_disabled` |
| F25 | Esperar o jogador | `drive --follow CID`, depois `wait --player CID --timeout 60`; use o ox_target "Entrar como passageiro" | porta destrancada; senta atrás (banco 1); `player_entered_vehicle` + `ok {entered:true, seat:1}`. Repita sem entrar: `ok {entered:false}` e o carro tranca |
| F26 | Levar ao destino | após F25: `drive --to X,Y,Z --passenger CID --park` | estado CARRYING; chega e estaciona; saia no meio: `player_left_vehicle` e, se era o último, o carro tranca |
| F27 | Condição do carro | `materialize` com `vehicle.condition {engine_health:300, body_health:500}` (via `raw`) | `GetVehicleEngineHealth` ≈ 300 no dono; trocar de dono não conserta o carro |
| F28 | Bucket | jogador num routing bucket ≠ 0 (ex.: `/setbucket` do txAdmin) e `materialize` | carro e ped criados no bucket do jogador (`GetEntityRoutingBucket`), sem aparecer para quem está no bucket 0 |

### 3.x Conversa presencial (conversa-presencial)

1. Com `set lw_talk_enabled 1` na ponte e `talk` em `LW_BRIDGE_CAPABILITIES` no motor (sem isso a resposta volta por SMS), materialize um NPC (ex.: pedir o Carlos) e chegue a menos de 5 m dele (ou entre no carro dele). Não precisa do número dele nem de celular.
2. `/falar` (ou a tecla em Configurações > Teclas > FiveM): abre a caixa do ox_lib "Falar com <nome>" ("Falar com alguém" se o NPC não está no diretório de números da ponte). Longe do NPC, aparece "Não tem ninguém por perto".
3. Digite "oi": o motor recebe `phone.message.inbound` com `channel: presencial` e responde `npc.say` (`tone: saudacao`). A legenda aparece embaixo e o ped fala (ou fica em silêncio, sem erro, se não tiver a fala).
4. Com o passageiro a bordo: "para aqui", "cancela", "anda logo" e "quanto falta?" funcionam como no SMS; a resposta vem em legenda, não em SMS.
5. Resposta longa quebra em várias legendas em sequência.
6. **Sem número:** com um personagem sem celular (ou um NPC que não está no diretório, ex.: um segurança da escolta), `/falar` "oi" perto dele: a resposta vem em legenda igual. No banco, o `phone.message.inbound` traz `to_citizen_id` (e `to_number` preenchido pelo motor quando o NPC tem número).
7. **Nome na legenda:** com um NPC fora do diretório da ponte (ex.: um segurança da escolta), a legenda sai "Nome: ..." com o primeiro nome do NPC no motor (o `npc.say` traz `speaker_name`).
8. **Quem responde:** dentro do carro do Carlos, com um segurança a pé colado na janela, `/falar`: a caixa é "Falar com Carlos" (o NPC do seu carro ganha). A pé, entre dois NPCs no alcance, vire a câmera para um deles e `/falar`: a conversa abre com o que está na frente da câmera, mesmo que o outro esteja mais perto.

### 3.y Expressividade do NPC (boca, rosto, olhar e gesto)

Liga sozinha (`lw_expression_enabled` padrão 1). Para desligar no servidor e nos clientes: `setr lw_expression_enabled 0` (desligada, o NPC não mexe boca, rosto nem corpo e não toca a fala ambiente: a conversa fica só na legenda).
A fala ambiente do GTA (clipe curto em inglês) é opcional e vem desligada: `setr lw_talk_ambient_speech 1` toca uma vez no início de cada fala, como dica vocal (precisa ser `setr`; padrão 0).

1. **Enquanto digita:** no passo 2 da conversa presencial, com o NPC a pé e parado, ele vira para você e fica olhando enquanto a caixa está aberta (até 15 s). No carro, só olha.
2. **Na resposta, a pé:** a boca e os gestos leves mexem exatamente pelo tempo de cada legenda, começando e acabando junto com ela (com pausa curta entre falas seguidas, sem sobrepor), o rosto acompanha o tom (`saudacao` sorri, `reclamar`/`xingar` fecha a cara, `recusar` fica sério), ele olha para você e faz um gesto (aceno no "oi", não com a cabeça no "não", "por quê?" na reclamação). Sério ou irritado não cruza os braços durante a fala (só os gestos dela). Ao terminar, o rosto volta ao normal e ele para de encarar.
3. **Na resposta, no carro (motorista dirigindo):** só boca, rosto e olhar (sem gestos). O carro não freia, não desvia e a corrida segue.
4. **Outro jogador perto:** vê a boca e o rosto do NPC mexendo; a fala ambiente (se ligada) toca só para quem conversa.
5. **API de reação** (`setr lw_expression_debug 1`): perto de um pedestre do GTA, `/lw_expr greet`, `stare`, `scowl`, `insult` e `guard_alert`. Ele para, vira, reage e depois volta a andar sozinho (nada de ped travado). Repetir no mesmo ped em menos de 10 s não faz nada (cooldown; o console do F8 mostra `cooldown`). Em outro recurso: `exports.lw_bridge:react(ped, 'greet', PlayerPedId())` devolve `true` ou `false, motivo`.

### 3.w Seguranças do governador como personagens (capacidade guards)

Motor: `LW_GOV_ENABLED=true`, `LW_GOV_ESCORT_ENABLED=true`, `LW_GOV_GUARDS_ENABLED=true` e `escort,guards` (mais `talk` para a conversa presencial) em `LW_BRIDGE_CAPABILITIES`; rode `npm run seed -- --gov` de novo (dá aos seguranças os números 5550100011 e 5550100012, o jeito e o temperamento). Sem `guards` na lista, o boot grava o alerta `gov.guards_unsupported` e os seguranças conversam, mas ficam no carro.

1. **Conversa por SMS:** como governador, mande "oi" para 5550100011 (Diego, tenso) e para 5550100012 (Paulo, brincalhão). Cada um responde como segurança do governador, no jeito dele. Sem verba de IA no mês, a resposta sai do banco de frases (ex.: "Governador, fica perto de mim, por favor."). De outro personagem, o segurança pede distância e recusa pedidos.
2. **Não abandona o posto:** "você está demitido" para um segurança: ele recusa ("eu não saio do posto. Minha função é proteger o senhor").
3. **Corrida pedida a um segurança:** "me busca na prefeitura" para 5550100011: o Carlos vem buscar e a escolta sai como pelo chefe.
4. **A pé:** com a comitiva seguindo, desça do carro perto dos carros da escolta. Em uns 2 s, cada segurança desce e fica ao seu lado (o do 1º carro à direita, o do 2º à esquerda), andando com você.
5. **Alguém chega perto:** um pedestre ou outro jogador a menos de 3 m de você: o segurança mais perto reage (`guard_alert`: postura de guarda e fala de aviso).
6. **Se afastar:** corra para mais de 30 m dos seguranças: aparece a legenda "Diego Moura: Governador, não se afaste." e a boca dele mexe. Repete no máximo a cada 20 s. Mais de 80 m: ele desiste e volta ao carro.
7. **Embarcar:** entre no carro do Carlos. Os seguranças não tentam entrar no seu carro: cada um volta ao próprio e a escolta segue o comboio de novo.
8. **Conversa presencial:** a pé ao lado de um segurança, `/falar` "tá tudo tranquilo?": a resposta vem em legenda, no jeito dele.
9. **Polícia por perto:** com a patrulha ligada (`LW_POLICE_PATROL_ENABLED`), ande a pé com os seguranças perto de uma viatura: ninguém fica hostil (seguranças no relationship group `LW_GUARDS`, com respeito a jogadores e à polícia). Os seguranças nunca entram no seu grupo de jogador.

### 3.v Motorista do governador de prontidão (ETA de no máximo 1 minuto)

Motor: `LW_GOV_ENABLED=true`; `LW_GOV_DRIVER_STANDBY_ENABLED` já vem `true` e `LW_GOV_DRIVER_MAX_ETA_S` já vem `60` (segundos **reais**, de 10 a 120; acima de 120 o motor não sobe). Vale só para o motorista do governador (os seguranças não), só com o governador em exercício pedindo e só para busca a até 600 m da posição dele (onde ele está). Com `LW_GOV_DRIVER_MAX_ETA_S=120` a resposta vira "Chego em 2 minutos". Não precisa de capacidade nova na ponte. Para desligar: `LW_GOV_DRIVER_STANDBY_ENABLED=false` (volta o "chego em uns N minutos" de antes).

1. **Busca de longe:** em horário de expediente do Carlos (seg–sex, 07:30–12:00 e 13:00–17:30 virtuais), longe do ponto de táxi, mande "me busca aqui" para o chefe (5550100010). A resposta é "Beleza, governador. Chego em 1 minuto." e o carro do Carlos aparece em 1–3 s, fora da vista, a uns 150 m de você, e vem dirigindo até você. Não deve passar de 1 minuto real.
2. **Ponto de espera:** depois da corrida (ou com o Carlos de serviço e sem tarefa), ele vai virtualmente para 300–600 m da sua última posição e acompanha você quando você se afasta. Banco: `citizens.position_caused_by` começa com `gov_standby:`, e o log de posições (`citizen_position_log`) registra cada trecho com essa causa.
3. **Busca do ponto de espera:** peça de novo: a resposta é "Já estou chegando, governador." e o carro aparece a uns 150 m.
4. **Fora do expediente:** à noite (ou dormindo) o Carlos segue o fluxo de sempre ("Tava dormindo, governador, mas já vou." / fora de serviço); se aceitar, o ETA também fica em 1 minuto. No fim do expediente a rotina volta a levar ele para casa, e o ponto de espera para.
5. **Outro jogador:** pedindo ao chefe, nada muda (a recusa de sempre).
6. **Busca longe de você:** "me busca no aeroporto" (você longe do aeroporto): fluxo de sempre, "chego em uns N minutos" com a viagem inteira, e nenhum carro aparecendo perto de você.
7. **Escolta na chamada direta** (`LW_GOV_ESCORT_ENABLED=true` e `escort` na ponte): mande "me busca aqui" direto para o Carlos (por SMS ou `/falar` ao lado dele; o Carlos precisa ter aceitado o seu contrato, como sempre). As viaturas da escolta (1 ou 2, pela verba de segurança) aparecem escondidas perto do carro do Carlos logo que ele surge e seguem em comboio, como no pedido pelo chefe. Banco: `motorcades` ganha uma linha com o `decision_id` da conversa com o Carlos. Pedindo pelo chefe, continua uma comitiva só por pedido.
8. **Escolta chega junto com o Carlos** (os dois fluxos: pelo chefe e direto ao Carlos; verba para 1 ou 2 carros): longe do ponto de táxi, peça "me busca aqui". As SUVs nascem fora da vista uns 35 m atrás do carro do Carlos (a 2ª uns 70 m) no mesmo instante em que ele surge, e chegam em fila atrás dele, sem esperar o tick. Quando o Carlos para, o segurança do 1º carro desce e abre a porta traseira do carro oficial do seu lado.
9. **Escolta a corrida inteira:** embarque e peça "agora me leva pra prefeitura" (ou outro destino). As SUVs seguem até o destino e só saem quando você desce do carro do Carlos e a corrida termina; aí saem dirigindo e somem fora da vista. Uma SUV que ficou para trás (preso no trânsito) sai da vista e nasce de novo atrás do Carlos. Banco: em `motorcade_transitions`, nenhum `dissolving` antes de você descer; `rejoin` quando uma SUV renasce.
10. **Segurança não some à vista:** desça perto dos carros, deixe os seguranças virem para o seu lado e entre no carro do Carlos. Nenhum segurança entra no carro oficial (eles ficam ao seu lado sem entrar no grupo do jogador e depois voltam às SUVs). Se algum ficar sentado em outro carro, ele desce dele a pé; nunca é apagado nem teleportado à sua vista.

### 3.u Comboio do governador em formação (capacidade convoy)

Motor: o mesmo de 3.v item 8 (`LW_GOV_ENABLED`, `LW_GOV_ESCORT_ENABLED`, `LW_GOV_GUARDS_ENABLED`) mais `convoy` em `LW_BRIDGE_CAPABILITIES` (`escort,guards,convoy`); `LW_GOV_CONVOY_FORMATION_ENABLED` já vem `true`. Rode `npm run seed -- --gov` de novo: entram 5 seguranças sem carro (Wagner Brito, Cíntia Fontes, Fábio Arruda, Jéssica Lacerda, Rogério Dantas) e os 2 PMs da escolta (sargento Edson Quintela, com a viatura `PM 0018`, e a cabo Tânia Mourão). Os modelos `police` e `csb_cop` são os da patrulha (já na lista padrão da ponte). Sem `convoy` na lista, a escolta é a de antes (as SUVs em fila atrás do Carlos).

1. **Formação na busca** (pelo chefe, verba para 2 carros): longe do ponto de táxi, mande "me busca aqui" para 5550100010. No instante em que o carro do Carlos surge, nascem fora da vista, em fila na direção dele: a viatura da PM uns 40 m à frente (giroflex ligado, **sirene muda**), a SUV da frente uns 20 m à frente e a SUV de trás uns 20 m atrás. Cada SUV já vem com o motorista e **dois seguranças sentados atrás**; a viatura com o sargento ao volante e a cabo ao lado; ninguém corre a pé até um carro. No carro do Carlos, um segurança já está sentado no **banco do passageiro** (ele nasce lá com o carro fora da vista; se o carro estiver na sua vista, o motor tenta de novo a cada 30 s até o carro sair da vista).
2. **Chegada em bloco:** o comboio chega junto: viatura, SUV da frente, Carlos, SUV de trás, sem ninguém ultrapassar o Carlos nem ficar para trás. Parado, os carros da frente esperam no lugar deles (sem pisca-alerta).
3. **Saída junta:** embarque e peça "agora me leva pra prefeitura". O Carlos só arranca com os quatro carros nos lugares (no máximo uns 20 s de espera; no log da ponte, "comboio montado; partindo"). No caminho, se um carro fica para trás o Carlos alivia (60% da velocidade; com mais de 80 m de atraso, 35%) até ele voltar ao lugar; os carros da frente aceleram ou aliviam para manter o vão (viatura a 24 m, SUV da frente a 12 m) e os de trás nunca ultrapassam o Carlos.
4. **Porta (#106):** quando o Carlos para, os seguranças das SUVs descem e ficam ao seu lado; o da SUV da frente abre a porta traseira do carro oficial. A viatura não desce ninguém.
5. **Verba para 1 SUV** (ou chamada direta ao Carlos com a mesma verba): o comboio sai com a viatura na frente, o Carlos e **uma** SUV atrás, mais o segurança no banco do passageiro.
6. **Sem verba para SUVs:** a comitiva sai mesmo assim com a viatura na frente e o segurança no banco do passageiro do Carlos. Banco: `motorcades.cars = 0` com `state` passando de `planned` para `following`.
7. **Fim da corrida:** desça com a corrida encerrada: todos os carros saem dirigindo e somem fora da vista, com os ocupantes (nenhum segurança fica a pé na rua; o do banco do passageiro some com o carro do Carlos fora da vista).
8. **Patrulha:** com a patrulha ligada, os PMs da escolta nunca aparecem numa viatura de patrulha nem numa operação da justiça.
9. **Segurança a pé na dissolução:** com um segurança a pé ao seu lado, encerre a corrida ("pode ir embora") e fique olhando para ele: ele volta ao carro (pede de novo a cada 10 s); se você desviar o olhar dele e do carro, ele aparece sentado; se continuar olhando e ele não conseguir entrar em 60 s, sai andando pela calçada e o carro fica estacionado até sumir fora da vista. Em nenhum momento ele fica parado ao seu lado sem motivo. No log da ponte nada de `forced` antes de 600 s.
10. **Reagrupamento espaçado:** um carro que ficou para trás (`escort_lost`) sai da vista e só nasce de novo depois de uns 10 s (20 s na 2ª vez, 30 s nas seguintes). Banco: `motorcade_members.retry_at` preenchido logo depois do `rejoin` em `motorcade_transitions`.
11. **Banco:** `motorcade_members` com `kind` (`police` no slot 0, `suv` nos slots 1 e 2, `rider` no slot 3) e `motorcade_crew` com os ocupantes de cada carro (bancos 1 e 2, os traseiros, nas SUVs, com o carona da frente vazio; banco 0 na viatura); `motorcade_transitions` com `police:crew:1`, `suv:crew:2`, `rider:crew:0`.

### 3.t Comboio: parada em fila, embarque e desembarque com ritual (capacidade convoy, fase C)

Motor e ponte: o mesmo de 3.u (`escort,guards,convoy` em `LW_BRIDGE_CAPABILITIES`). Faça nos dois fluxos: pedido ao chefe (5550100010) e chamada direta ao Carlos.

1. **Parada em fila na busca:** peça "me busca aqui". Quando o Carlos chega e encosta, a viatura para uns 24 m à frente dele, a SUV da frente uns 12 m à frente e a SUV de trás uns 12 m atrás, **todas encostadas no meio-fio**, em fila e **do mesmo lado do Carlos** (numa via de mão dupla, nenhum carro atravessa para a outra calçada). Sem acostamento perto (ou com o Carlos em fila dupla), cada carro para onde está, em fila dupla curta, com o pisca-alerta.
   - Se a viatura ou a SUV da frente tinham passado do lugar, param onde estão, encostadas; nenhum carro faz retorno ou dá a volta no quarteirão para achar o lugar. O mesmo vale para a SUV de trás parada colada no Carlos.
   - Com o Carlos em fila dupla perto de um cruzamento, os carros da frente não param no cruzamento: avançam até o trecho reto seguinte.
2. **Embarque com ritual:** caminhe até o carro do Carlos.
   - O segurança do banco do passageiro desce, fica ao seu lado e abre a porta traseira do seu lado.
   - Os seguranças das SUVs (o motorista e os dois de trás de cada uma) descem e te cercam, cada um num lugar (lados, frente e trás), sem empurrar.
   - Perto do carro (a 6 m, ou com o Carlos esperando), ninguém fica entre você e a porta: o cerco vai para trás e para os lados.
   - Nenhum segurança de SUV abre a porta.
   - Entre: a porta fecha, o segurança volta ao banco do passageiro e os das SUVs voltam aos seus bancos.
   - O Carlos só arranca com todos sentados (no máximo uns 20 s).
3. **Trajeto:** peça "agora me leva pra prefeitura". O comboio sai da fila e anda em bloco, como em 3.u.
4. **Desembarque com ritual:** na chegada, todos param em fila no meio-fio, como no item 1.
   - Com o carro parado, o segurança do banco do passageiro desce, abre a porta traseira do seu lado e espera você sair. Ele fecha a porta uns 1,5 s depois.
   - Desça: ele fica ao seu lado, e os das SUVs descem e te cercam.
   - Uma cerimônia por chegada: se você ficar no carro, ele fecha a porta, volta ao banco e não tenta de novo nessa parada.
5. **Comboio se desfaz:** com a corrida encerrada, os seguranças voltam aos carros.
   - O do banco do passageiro volta ao carro do Carlos se ele estiver parado ali.
   - Os carros saem dirigindo e somem fora da vista.
   - Quem não conseguiu sentar sai andando e some fora da vista.
   - Nenhum segurança some ou é teleportado na sua frente.
   - Com o Carlos parado ao seu lado, o segurança do banco do passageiro desce em uns 10 s e sai andando (não fica sentado lá até sumir à força).
6. **Ficou no carro:** chegue a um destino e não desça. A porta abre e, uns 12 s depois, fecha. O segurança volta ao banco e o comboio segue no próximo pedido.
7. **SUV deixada na faixa (R4):** desça com o comboio parado no meio da rua (fila dupla) e encerre a corrida com você colado no segurança da SUV, de modo que ele não consiga voltar ao volante em 60 s. Ele sai andando e a SUV fica com o pisca-alerta. Afaste-se e vire de costas para ela: ela aparece encostada no meio-fio do lado dela (sem salto à vista; com você perto da SUV, ou a menos de 5 m do ponto de encosto, ela espera). Já encostada, fica onde está até sumir.
8. **Ocupante que fica para trás:** no embarque, prenda um ocupante de uma SUV (fique na frente da porta dele) até a SUV partir sem ele (uns 15 s). Ele sai andando na hora, sem ficar parado na rua, e a próxima partida não espera por ele.

### 3.z Reconhecimento do governador na rua (recognition)

No motor: `LW_GOV_ENABLED=true`, `LW_STREET_RECOGNITION_ENABLED=true` e `recognition` em `LW_BRIDGE_CAPABILITIES` (sem a capacidade, o boot avisa `gov.recognition_unsupported`). Na ponte: `setr lw_recognition_enabled 1`. Precisa de uma pesquisa semanal já rodada (sem ela, nada acontece: `no_poll`).

1. **Governador a pé, perto de pedestres:** ande a menos de 8 m de pedestres comuns. De vez em quando (no máximo a cada 20–40 s) um deles reage. Com aprovação alta na região, ele acena e a legenda mostra `Pedestre: Bom dia, governador!` (ou outra fala de apoio). Com aprovação neutra, só encara (`Pedestre: É o governador?`). Com aprovação baixa, fecha a cara ou cobra (`Pedestre: Cadê a promessa, governador?`).
2. **Quem reage:** só pedestre ambiente: nunca um NPC da ponte, de missão, dentro de carro, sentado num banco, brigando ou fugindo, nem atrás de parede. Depois de reagir, ele volta a andar sozinho.
3. **Outro jogador (não governador):** nada acontece (o servidor pergunta uma vez e espera 2 min).
4. **No carro:** nada acontece (só a pé).
5. **Banco:** cada reação vira uma linha em `world_events` com `type = 'street.recognition'` e `caused_by` `bridge:recognition:<citizenid>:<janela>`; `opinion_snapshots` não muda.

### 3.p Assessoria do governador (presença, item a)

No motor: `LW_GOV_ENABLED=true` (seed `--gov`) e `LW_GOV_PRESENCE_ENABLED=true` (padrão). Para testar rápido, `LW_GOV_BRIEFING_INTERVAL_S=60`. No boot, o log diz quantos assessores ganharam número.

1. **Diretório:** no npwd, os contatos do vice (5550100200) e dos secretários (5550100201 a 5550100204) aparecem com o nome de cada um.
2. **Online como governador:** em até 1 minuto (tick rápido) depois do intervalo, chega um SMS do vice ou de um secretário começando por `Governador, aqui é <nome>, <cargo>.` (`Governadora,` para personagem feminina) e com um assunto real: o pedido de um deputado autor ou o PL em votação que fecha primeiro, um projeto esperando sanção, o caixa do estado (com a última semana fechada), a pesquisa ou a verba da área do secretário.
3. **Intervalo e repetição:** depois de um aviso, nada novo antes de `LW_GOV_BRIEFING_INTERVAL_S`. O mesmo assunto não volta enquanto o dado não muda (outra semana, outra pesquisa, outro projeto). Esgotados os assuntos, a assessoria fica quieta.
4. **Responder:** responda o SMS ("pode orientar contra"): o assessor sabe do que falou, porque o aviso entra no histórico da conversa.
5. **Offline ou sem celular:** saia do jogo; nenhum aviso é enfileirado. Com `LW_GOV_PRESENCE_ENABLED=false`, nada. **Ponte fora:** pare o recurso por mais de 5 min com o governador marcado online; ao voltar, nenhum aviso velho chega (o comando expira).
6. **Banco:** cada aviso é um `phone.send_message` em `bridge_commands` com `idempotency_key` `gov:briefing:<id do governador>:<assunto>` (ex.: `poll:2027-W02`) e `deadline` de 5 min, e uma linha em `npc_proactive_messages` (canal `gov_briefing`).

### 3.q Cidadãos reconhecem o governador cara a cara (presença, item b)

No motor: o mesmo de 3.p, com `talk` em `LW_BRIDGE_CAPABILITIES` e a resposta por IA ligada (`LW_LLM_ENABLED`, `LW_LLM_REPLY_ENABLED`); sem IA, a resposta é o template de sempre. Precisa de uma pesquisa semanal (sem ela, ninguém reconhece).

1. **Como governador, `/falar` com vários NPCs comuns** (sem vínculo com você): parte deles (a mesma chance do reconhecimento na rua, maior quanto mais polarizada a aprovação da coorte) responde sabendo que é o governador ("governador" no tratamento).
2. **Opinião:** com aprovação alta na região, quem reconhece fala com simpatia; neutra, sem opinião formada; baixa, com desconfiança ou cobrança, sem ofensa.
3. **Sempre a mesma pessoa:** fale de novo com quem não reconheceu: continua sem reconhecer; quem reconheceu continua reconhecendo.
4. **Por SMS:** mande mensagem para um NPC que reconheceu cara a cara: pelo número, ele não sabe quem é.
5. **Deputados:** `/falar` (ou SMS) com um deputado: ele sempre sabe que é o governador, pela política; do partido do governador, apoia; senão, a opinião da coorte.
6. **Quem escreveu antes:** responda um SMS que um NPC mandou por iniciativa própria (a repórter, item c): ele sabe com quem fala, com fala neutra.
7. **Com vínculo:** vice, secretários, equipe, família e funcionários falam como antes (cada um pelo próprio caminho).
8. **Parser:** com IA, o contexto do parser traz o vínculo (`requester.relationship`) de quem reconheceu.

### 3.r Imprensa pede declaração (presença, item c)

No motor: o mesmo de 3.p, mais `LW_GOV_PRESS_ENABLED=true` (padrão). No boot, o log avisa "repórter de política criada" na primeira vez; se o número 5550100300 estiver com outro cidadão, avisa a cada boot que a imprensa não manda SMS. Para testar rápido, `LW_GOV_PRESS_INTERVAL_S=60`.

1. **Diretório:** no npwd, o contato da Lívia Prado (5550100300) aparece.
2. **Fato do governo:** sancione ou vete um projeto aprovado pelo painel, ou assine um decreto de verba. Em até um minuto (tick rápido), chega um SMS da Lívia (ou `Governadora, ...`): `Governador, aqui é Lívia Prado, do Diário de San Andreas.` e a pergunta sobre o fato ("virou lei", "foi vetado", "assinou um decreto..."). Projeto aprovado pela Assembleia também gera pergunta ("vai sancionar ou vetar?"), mas só enquanto ele espera a decisão: sancionado ou vetado antes do pedido, a pergunta é sobre a lei ou o veto.
3. **Um por fato e por intervalo:** dois fatos seguidos geram dois pedidos, o mais antigo primeiro, com o intervalo entre eles; o mesmo fato nunca é perguntado de novo.
4. **Responder:** responda o SMS: a repórter sabe o que perguntou (o pedido entra no histórico da conversa) e que fala com o governador (papel público "contato", também no parser), e a conversa segue como com qualquer NPC.
5. **Fora:** offline, sem celular, fato do seed ou com mais de 48 h virtuais: nada. Com a ponte parada mais de 5 minutos, o pedido expira sem chegar. `LW_GOV_PRESS_ENABLED=false`: nada (a assessoria segue).
6. **Banco:** `npc_proactive_messages` com `channel = 'gov_press'` e `subject_key` `bill:<projeto>:<status>` ou `decree:<evento>`; `bridge_commands` com `idempotency_key` `gov:press:<id do governador>:<assunto>` e `deadline`.

### 3.o Voz no jogo (capacidade voice)

No motor: `LW_VOICE_ENABLED=true`, `voice` (e `talk`) em `LW_BRIDGE_CAPABILITIES`, `LW_VOICE_PIPER_EXE` e `LW_VOICE_PIPER_VOICES_DIR` apontando para o Piper e as vozes `pt_BR-faber-medium-v1` e `pt_BR-cadu-medium-v1`, e `LW_VOICE_KOKORO_WORKER` para o Kokoro persistente (Dora, Alex, Santa; instalação e medição em `tools/kokoro/README.md`) (o `tools/dev-up.ps1` sobe o whisper-server). Na ponte: `ensure lw_voice` depois da `lw_bridge` e `setr lw_voice_enabled 1`. O lote `npm run voice:pregen -- --manifest <arquivo>` adianta as falas fixas do Kokoro (sem ele, elas saem na hora, 2 a 4 s depois da legenda); `npm run voice:pregen -- --prologue` gera as falas fixas das mulheres do prólogo (Fátima, Lívia, Nair, Helena e Denise), que então saem com voz já na primeira vez. No boot o motor aquece o Faber do elenco, o Cadu e as três vozes do Kokoro (log `voz: vozes aquecidas` com `piper: 7` e `kokoro: 3`).

1. **Microfone:** `/lw_voz_teste` e fale por 2 segundos. Esperado: no chat aparece `Microfone OK na NUI: <dispositivo>, pico 0.xx` com o pico acima de 0.02. Pico muito baixo, `getUserMedia falhou` ou `NUI sem navigator.mediaDevices`: diga a linha inteira (ela também sai no F8).
2. **Fala do NPC com voz:** chame o Carlos e fale com ele (`/falar` ou o microfone). Esperado: a resposta sai com a voz do Faber, a boca mexe junto e a legenda termina com o áudio (não antes). Perto, o volume é cheio; a 15 m, bem mais baixo; virando a câmera, o som troca de lado. Fala repetida vem do cache na hora (log `source: cache`).
3. **Vozes por personagem:** fale com dois ou três NPCs diferentes (o Carlos, um secretário pelo celular ou de perto, alguém da rua). Esperado: o Carlos e os secretários falam com o Faber (o elenco vem do cargo, não do nome); um NPC da rua fala com o Cadu, o Alex ou o Santa, mesmo que se chame Otávio ou Rafael; cada um sempre com a mesma voz. Uma mulher fala sempre com a Dora: a legenda sai na hora e a voz chega 2 a 4 s depois na primeira vez (na segunda, vem junto, do cache). Nunca uma mulher sem voz nem com a voz do Faber. Duas falas seguidas com voz atrasada: o áudio de uma não toca por cima do da outra nem fora de ordem; o que chegaria muito depois da legenda não toca.
4. **Push-to-talk:** segure U (Configurações > Teclas > FiveM, "Falar no microfone"), fale "bom dia" perto do Carlos e solte. Esperado: aparece "Você: bom dia" e o Carlos responde como no `/falar`.
5. **Escolha da história por voz:** quando uma cena abrir uma escolha para a voz (com o NPC que confirma, como o Roberto), diga a opção pelo nome ou "a segunda". Esperado: vale como o clique. Diga algo ambíguo ("a segunda, mas antes quero ouvir o secretário"): o NPC da cena pergunta "O senhor quer dizer: ...?"; responda "sim" (vale), "não, a primeira" (vale a primeira da tela) ou "esquece" (cancela). "Me dá um segundo" e "Primeiro, eu quero ouvir..." não escolhem nada. "Não quero a segunda", "A segunda não" e "Eu não escolho a primeira" também não: o NPC pergunta "Então qual é a sua escolha?". "Esquece, quero a segunda": o NPC pergunta se é a segunda. Nenhum pop-up aparece. Duas falas seguidas sem esperar a resposta: a segunda mostra "Espere a resposta da fala anterior."
6. **Voz no prólogo:** com a voz ligada, rode o prólogo (`/lw_prologo reiniciar`). Esperado: as falas da cena (Roberto, Carlos, seguranças, a fala dos cenários na estrada) saem com voz e legenda juntas, na ordem, e a cena espera a última antes do próximo cartão. Na escolha do juramento, o menu abre e o microfone também vale: diga a opção (ou "sim" depois da pergunta do NPC que falou por último na cena) e o menu fecha sozinho, como no clique. "Não quero <opção>" não escolhe nem pergunta por ela: o NPC pergunta "Então qual é a sua escolha?". Clicar no menu depois de falar (ou o contrário) não aplica duas vezes.
7. **Motor fora:** pare o motor e fale com um NPC. Esperado: a fala sai só com legenda (aviso uma vez no log da ponte), sem travar a fila.

### 3.o2 Fala de espera que esconde a latência da IA (VOZ-02, `LW_VOICE_FILLER_ENABLED`)

Pré-requisitos: tudo do 3.o funcionando (voz, Piper, Kokoro, microfone), o LLM ligado (`LW_LLM_ENABLED=true`: com o parser de regras não há fala de espera) e `LW_VOICE_FILLER_ENABLED=true` no `engine.env`. Rode UMA vez, com a voz ligada, `npm run voice:pregen -- --fillers` (1090 áudios: leva uns 20 a 40 minutos e disputa CPU com o jogo; rode antes de abrir o GTA). Guarde o relatório: `failed` tem de ser `[]` e `outside_range` lista as frases cujo áudio saiu fora de 0,7 a 5 s (anote qual e a voz). Sem o lote, só o Piper (Carlos e os secretários, Cadu da rua) enche sozinho, uma frase por vez em todo o serviço, e o Kokoro (Dora, Alex, Santa) não tem fala de espera; o boot avisa `voice.filler_audio_missing` com o que falta.

1. **Cumprimento no primeiro contato, rua:** chegue perto de um morador (voz do Cadu ou do Faber de rua) e fale com o microfone ("bom dia, tudo bem?"). Esperado: assim que você solta a tecla, antes de a IA responder, ele diz uma frase de uns 3 s na voz dele com a legenda ("Oi! Tudo bem por aí? Pode falar."), e só depois vem a resposta. A resposta **não cumprimenta de novo** (nada de "Opa, amigo!" depois do "Oi!"): ela continua dali ("Em que posso ajudar?"). A resposta não corta a frase nem toca por cima.
2. **Serviço (o Carlos e os seguranças):** fale com o Carlos (motorista) e com um segurança da escolta. Esperado: a frase é de quem atende o governador ("Pois não, governador? Pode falar.", "Às ordens, governador. Estou ouvindo."), **nunca** de visita ou surpresa ("Que bom encontrar...", "Não esperava..."). Os seguranças variam com o temperamento (o tenso "Diga, governador. Estou de olho em tudo."). Fale cinco vezes seguidas: nenhuma frase repete duas vezes seguidas; as seguintes são de quem pensa ("Um momento, governador, vou verificar.") só depois de uma pergunta ou pedido. Diga "valeu, obrigado" e depois "tchau": só um reconhecimento curto ("Compreendido, governador."), nunca "deixa eu ver". Espere mais de 5 minutos sem falar e volte: o cumprimento volta.
3. **Resposta pronta antes do fim da frase:** use uma pergunta curta ("tudo bem?"). Esperado: a resposta espera a frase de espera terminar (legenda e voz), com a pausa curta de sempre entre as duas, sem sobrepor áudio.
4. **Registro frio:** com um NPC que está mal com você (insulte o NPC antes, ou use um que o diretor político deixou hostil), fale com ele. Esperado: frase seca e curta ("Hum. Fala.", "O que você quer?"), mesmo se for o motorista ou um segurança.
5. **Mulher (Dora) e rua (Alex, Santa):** fale com uma. Com o lote rodado, a frase sai na hora na voz certa. Sem o lote, nenhuma frase, e a resposta sai como no 3.o item 3 (legenda na hora, voz 2 a 4 s depois). Esperado: nunca a frase de espera atrasa a resposta.
6. **Pedestre de rua (`/falar` com o diálogo de roteiro, `ambient_talk`):** nenhuma fala de espera.
7. **IA fora:** pare o LLM (ou tire a chave) e fale com o Carlos. Esperado: a frase de espera sai e depois a resposta de sempre do motor (a resposta neutra ou a das regras), sem erro no F8.
8. **Voz da ponte desligada (`lw_voice_enabled 0`):** nenhuma frase aparece (sem voz, uma frase de espera só em legenda não esconde nada); o log da ponte mostra `filler_dropped` no resultado do comando.
9. **Motor lento:** com o motor demorando mais de 1 s para entregar o áudio, a frase some em silêncio e a resposta sai sem atraso; o log de debug da ponte diz o motivo (`voz: fala de espera descartada (no_audio)`).
10. **Resposta anterior ainda tocando (R1):** faça uma pergunta longa, com resposta de mais de 5 s, e fale de novo logo que a legenda aparecer. Esperado: nenhuma frase de espera por cima da voz da resposta anterior, e o áudio dela (Kokoro tardio, Dora, Alex, Santa) toca inteiro, sem ser cortado.
11. **IA com o disjuntor aberto (R6):** derrube o LLM até o motor logar o disjuntor aberto e fale com o Carlos. Esperado: nenhuma frase de espera; a resposta das regras sai na hora.

### 3.s Estado quebrado: caixa, dívida e nota de crédito (LW_GOV_FISCAL_CRISIS)

No motor: `LW_GOV_ENABLED=true`, `LW_ECON_ENABLED=true` e `LW_GOV_FISCAL_CRISIS=true`, com o governo semeado (`npm run seed -- --gov`). Não precisa de nada novo na ponte: o painel só ganha seções, um bloco de indicadores no Gabinete v2 e uma ação.

1. **Boot:** o log (warn) mostra `governo: estado inicial da crise fiscal semeado` com `first_week` (a semana seguinte), `previous_balance_cents`, `opening_cents` e quantas leis fiscais futuras a crise passou a cobrir; o mesmo vai para `system_alerts` (`gov.fiscal_crisis_seeded`). Reiniciar o motor não semeia de novo. Com a crise semeada e `LW_GOV_FISCAL_CRISIS=false`, o boot avisa `gov.fiscal_crisis_sticky` e o tesouro segue em modo crise.
2. **/governo, Resumo:** além de "Tesouro do estado", aparece "Contas do estado": Caixa negativo, Dívida pública, Juros por semana, Déficit por semana, `Nota de crédito: B-, perspectiva negativa`, `Saúde fiscal: 22 de 100`, Atrasados, `Folha atrasada: $ … (9 dias)` e `Fornecedores vencidos: $ … (até 15 dias)`. Os valores seguem a proporção do roteiro sobre a receita semanal do modelo (caixa = 18/9,3 da receita, dívida = 620/9,3). No Gabinete v2, o bloco "Crise fiscal" (caixa, dívida, juros, déficit, saúde e atrasados) aparece com as cores certas (verde para cima em caixa e saúde, para baixo em juros, déficit e atrasados) e nenhum `gov.panel_data_invalid` é gravado.
3. **/governo, Fiscal:** seção "Dívida e nota" (estoque, taxa média, juros, próxima revisão, `Nota que os números pedem hoje: C (déficit)`, `Taxa de títulos novos: 0,60% por semana`, emissão possível até a revisão, limite do cheque especial) e a opção "Emitir títulos". Emita um valor pequeno: aviso de sucesso com a taxa e a semana em que o dinheiro entra. Acima do que cabe até a revisão (22 semanas de receita na B-, 8 na C, nada na D), volta `out_of_range`.
4. **Fechamento da semana:** no banco, `gov_crisis_weeks` ganha a linha da semana (receita, juros, pagamentos, atrasos, leituras da nota, saúde). No ledger da conta do tesouro aparecem `gov:interest:`, `gov:pay:` (folha antes de fornecedor, só o que venceu) e, se houve emissão, `gov:bond:`; nenhum `gov:spend:`. A folha da semana vence no dia de pagamento (fechamento da semana do dia 5 do mês). O saldo nunca passa do limite do cheque especial. Nos gráficos do Gabinete v2, a despesa dessas semanas é o que foi pago (contas + juros).
5. **Nota:** 12 dias depois do seed, a primeira revisão grava `gov_credit_ratings` (`review_no = 1`) e, sem ajuste, rebaixa para C (o déficit de 78% da receita pede C); depois, a cada 14 dias. Emitir muito leva a D (juros e estoque); sem ação, os fornecedores acumulam e a nota chega a D. Cortar o custeio até fechar o déficit segura a B-.
6. **Penalidade:** quando a folha atrasa 8 dias ou mais por conta do governo do jogador (o atraso herdado do seed não conta), `opinion_snapshots` ganha a pesquisa da semana 1 a 3 pontos abaixo da anterior na renda média, metade na baixa e nada na alta.
7. **Conferência:** `gov_treasury_checks` das semanas da crise com `ok = true`.

### 3.t Prólogo "A Posse", parte (a): estacionamento do tribunal até o embarque (capacidade story)

No motor: `LW_GOV_ENABLED=true`, `LW_STORY_PROLOGUE_ENABLED=true` e `story` em `LW_BRIDGE_CAPABILITIES` (com `escort` e `LW_GOV_ESCORT_ENABLED=true`, a comitiva vem junto; com `talk`, o Carlos fala ele mesmo). O seed com `--gov` cria o motorista e a equipe. O prólogo começa para o personagem que vira governador NESTE login (mundo novo, mandato sem titular); quem já era governador fica como legacy. Para testar com o personagem que já é governador: `/lw_prologo reiniciar` (admin, ace `command.lw_prologo`).

1. **Entrada:** crie o personagem (ou `/lw_prologo reiniciar`). A abertura roda UMA vez: espere na escolha do apartamento e na tela do illenium o tempo que quiser (mais de 1 minuto) e confira que nada acontece por trás; só uns 2,5 s depois de fechar a criação, a tela escurece, você aparece no estacionamento do tribunal (Rockford Hills; coordenada aproximada, ajuste na linha `story:tribunal_estacionamento` de `places`) de terno, com o Roberto ao lado e dois seguranças (o Tavares e outro) junto ao meio-fio. No `bridge_commands`, uma só `story.scene` do `p1_estacionamento` com `result.data.shown = true`. Fade-in de 3 s e a legenda: `Roberto: Bom dia, senhor. A posse é às dez. O trânsito lá embaixo já travou.` Objetivo no topo: "Acompanhe o Roberto até o carro", com rota no mapa. Fique parado no estacionamento durante a abertura: nada é cortado (a legenda do Roberto, o objetivo, os peds e o terno ficam), e o passo seguinte só vem depois de ela terminar (no `world_events`, um `story.signal` `scene_done` com o `seq` da abertura).
2. **Roupa:** antes do terno aparece o aviso "Roupa guardada": a roupa de antes está no guarda-roupa do illenium como outfit "Roupa anterior" (confira e vista de volta depois). Máscara, mochila, colete, decalques e chapéu saem com o terno. O terno fica salvo no personagem (reloge e confira). Reconectar ou `/lw_prologo pular` não guarda outra "Roupa anterior"; `/lw_prologo reiniciar` já de terno também não. Se o terno não ficar bom no seu modelo, troque com `setr lw_story_outfit_governor_suit_m '[[11,4,0],[4,10,0],[6,10,0],[8,4,0],[3,4,0],[7,12,2]]'` (componente, drawable, textura).
3. **O carro:** o Roberto anda até o meio-fio e diz `O Carlos já está encostando com o carro. Vamos, senhor?`; um segurança: `Área limpa. Pode vir, governador.` O carro oficial (Carlos) nasce escondido e chega em até 1 minuto, com a escolta se ligada.
4. **A porta:** com o carro parado, o Carlos diz `Bom dia, governador. O caminho tá aberto.` e o segurança `Cabeça baixa, senhor.` Objetivo: "Entre no carro". Sem entrar, a cada 30 s o Roberto repete `Senhor, precisamos ir. O carro está esperando.` (no máximo 3 vezes).
5. **Embarque (CP1):** ao entrar, o Carlos diz `Vamos para a Legion Square, governador. Chegamos em poucos minutos.`, o objetivo vira "A caminho da posse", o carro segue para a Legion Square e os peds de cena somem quando você não está olhando. (A chegada, a multidão e a posse estão no 3.u.)
6. **Reconectar:** saia e entre de novo antes do embarque: a cena recomeça no estacionamento. Depois do embarque: você volta à chegada da Legion Square (o carro não espera).
7. **Admin:** `/lw_prologo pular` vai ao próximo checkpoint (do estacionamento, à chegada da posse) e corta a cena que estiver rodando; `/lw_prologo encerrar` termina a história (o próximo login não refaz); com `setr lw_story_skip_prologue 1` na ponte, a cena nunca roda e a história fecha como pulada.
8. **Banco:** `story_runs` (passo, checkpoint `CP1`, `attempt`), `story_transitions` (start, arrived, tick, resume, skip...), `bridge_commands` `story.scene` com `idempotency_key` `story:<run>:<seq>`, tarefas `PICKUP_PLAYER`/`DRIVE_TO` do Carlos com `transition_caused_by` `story:<run>`.

### 3.u Prólogo "A Posse", partes (b) e (c): comboio, Legion Square, escadaria, juramento, decisões e gabinete (capacidade story)

Mesma configuração do 3.t. Continua do embarque (CP1).

1. **Comboio (P3):** uns 10 s depois da saída, a ligação: `Denise (telefone): Nada de improviso no discurso.` e `O Otávio ligou de novo. Das dívidas de campanha a gente fala depois da posse.` Uns 22 s depois da saída, um posto sem combustível (bombas com cavalete, fila de três carros parada no pátio, motoristas impacientes) aparece na beira da pista uns 200 m à frente, sem nada nas faixas (o comboio passa sem desviar), e o Carlos diz ao passar `Mais um posto sem combustível, governador. Tem fila aí desde ontem.`; uns 55 s depois, uma obra parada (tapumes, betoneira desligada, operários à toa) e `Essa obra parou faz dois meses. Dizem que o Estado não pagou a empreiteira.` Entre os dois, uns 38 s depois da saída, a escolta cansada: `Escolta (rádio): Central, equipe dois na escuta. Terceiro turno seguido, sem rendição.` e o Carlos: `O pessoal da escolta não folga faz três semanas, governador. Não tem gente para render.` Confira que nada nasce na sua frente de perto e que os peds ficam no chão. O carro vai até o desembarque (linha `story:posse_desembarque` de `places`, por padrão 26 m atrás do lugar da posse; acerte para a rua fora da praça) e nem ele nem a escolta entram na multidão. Se o carro falhar no caminho, o Roberto avisa uma vez e você segue por conta própria; chegar a pé a 40 m da praça abre a P4 (de carro, só quando a ida termina). Sem chegada em 10 min reais, a cena corta para a praça.
2. **Legion Square (P4):** chegando de carro, a tela escurece e clareia com você ainda sentado no carro parado no desembarque; objetivo "Desça do carro" (a ida fica em andamento, com o carro parado; ao descer ela termina e o carro vai embora fora da vista). Sem descer em 45 s, a tela escurece e você aparece fora dele. Chegando a pé (o carro ficou pelo caminho) ou pelo pulo/retomada, a tela escurece e você aparece 18 m atrás do lugar (coordenada aproximada, ajuste na linha `story:posse_legion_square` de `places`; o heading é a direção da escadaria). A praça aparece: 60 pedestres dos dois lados do corredor (32 aplaudindo, 11 do sindicato no lado norte, todos com placa e gritando de tempos em tempos, 17 filmando atrás; ninguém da vaia comemora), os deputados do banco no degrau em blocos por partido, Ademar no púlpito com a Dora ao lado, a Lívia afastada, a Fátima olhando para o carro, o Otávio na primeira fila, o Juvenal junto à van da rádio Voz do Deserto (um furgão branco, sem a pintura da Weazel) e a Nair; na chegada, um dos dois seguranças está sem fôlego, mãos nos joelhos. A praça tem bem menos pedestres e carros comuns que o normal (a cena limpa 70 m e baixa a densidade até o fim do prólogo); o carro oficial e os da escolta continuam lá; todos os peds de pé no chão. Ao descer, Roberto: `Caminhe ao meu lado, senhor, pela esquerda.` e anda até a escadaria. Objetivo: "Caminhe até a escadaria". Ao passar pela primeira fila, o Otávio diz baixo `Governador, os nossos compromissos continuam de pé. A gente conversa com calma.` (uma vez).
3. **Escadaria (P5, CP2):** ao chegar ao pé da escadaria: Ademar `A Assembleia o aguarda.`, Fátima `Espero que o senhor cumpra o que prometeu.`, Lívia `Prefiro ver o senhor cumprir a prometer.`, Nair `Governador, o senhor vai manter o Porto Livre?` Só quando a última legenda (a da Nair) termina aparece o cartão **Porto Livre** (P-B), que não fecha com ESC: "Sim.", "Vamos ver." ou "Ficar em silêncio", cada um com a consequência curta. A escolha grava a flag `porto_promessa` (`sim`, `duvida`, `silencio`).
4. **Juramento (P6):** depois da resposta, o cartão **Juramento** com o texto fixo (só no cartão, não na legenda) e uma opção só: `Juro.` (não fecha com ESC). Escolher é o CP3 e grava a flag `prologo_concluido`: legenda `Governador: Juro.`, Ademar `Declaro empossado o Governador do Estado de San Andreas.` e, só quando essa legenda termina, o cartão **Discurso de posse** (P-C): obras (prioridade: infraestrutura), segurança (prioridade: segurança) ou contas em dia (orçamento mais apertado). O cartão não promete número. A escolha grava `tom_discurso`, e os efeitos (aprovação por região, orçamento) vão para `story_decision_effects` como `pending`, esperando o estado quebrado (PR 113) aplicá-los; a aprovação ainda não muda.
4a. **Relatório de transição (P7):** Roberto `Gabinete em vinte minutos, senhor.`; o Carlos encosta atrás da multidão (objetivo "Vá até o carro"). Ao embarcar, a Helena conta o relatório como quem fala (`Governador, o relatório da transição. Vou resumir o que importa para hoje.`, uma frase sobre o caixa do Estado e outra sobre a última pesquisa) e a Denise: `Abre o /governo. É a sua mesa.` Objetivo: "Chegar ao Palácio Estadual" (o prédio da prefeitura do seed). Sem embarque em 4 min, ou sem carro, a Helena e a Denise falam por telefone e você vai por conta própria. Chegar a 40 m (ou o carro chegar) grava `capitulo = 1` e o prólogo termina (os peds somem quando você não olha).
5. **Admin:** `/lw_prologo pular` vai de checkpoint em checkpoint (comboio ou praça → escadaria; escadaria → juramento; depois do "Juro.", ao relatório por telefone); o juramento não pula, e pular não aplica decisão não tomada. Encerrar a história (pular tudo) grava `prologo_concluido = true` e `capitulo = 1`, sem decisões; o governador que já existia (legacy) também ganha as duas. `/lw_prologo reiniciar` começa a tentativa nova sem as flags da anterior (`prologo_concluido`, `capitulo`, `porto_promessa` e `tom_discurso` ficam `null`).
6. **Reconectar:** durante o comboio ou na praça, você volta à chegada da praça; na escadaria, volta ao pé da escadaria com a praça montada (já respondida a P-B, segue ao juramento); depois do "Juro.", só o cartão do discurso volta; no P7, o relatório vem por telefone; terminado, o prólogo não refaz.
7. **Desempenho:** a praça põe até 100 peds locais (60 + até 30 deputados + 10 do elenco) e baixa a densidade do ambiente (pedestres 15%, carros 25%) até o fim do prólogo. Confira o FPS ao chegar e que, depois do "Juro.", a cidade volta ao normal. Com o `qbx_density` rodando, a ponte baixa a densidade pelo export dele (sem laço próprio); depois do "Juro." ou com `stop lw_bridge` no meio da praça, a densidade volta à base (0,8).
8. **Banco:** `story_transitions` com `p3_comboio`, `p4_legion`, `p5_escadaria` (CP2), `p6_juramento`, `p6_jurado` (CP3), `p7_saida`, `p7_relatorio` e `completed`; `story_decisions` (`p_b`, `p_c`, três opções e a escolha); `story_flags` (`porto_promessa`, `prologo_concluido`, `tom_discurso`, `capitulo`); `story_decision_effects` (uma linha por decisão escolhida, `pending`).

## 4. Limpeza

As chaves de idempotência ficam no KVP do recurso (`money:<idempotency_key>`), no banco de KVP do
servidor. Em ambiente de teste podem ficar; não apague em produção (é o que impede cobrança dupla).
Registros `done` mais antigos que `lw_money_kvp_ttl_days` (padrão 30) são apagados por uma limpeza automática
(1 min após o start e depois a cada 6 h). Registros `applying` (estado incerto) nunca são apagados.
Os registros de dedupe do celular (`phone:send:<id do comando>`) são apagados pela própria ponte
depois de `lw_phone_dedupe_ttl_days` (padrão 7 dias): limpeza 1 min após o start e depois a cada 6 h.
Registros malformados não são apagados (só logados), para nunca reabrir um reenvio.


O orquestrador físico usa as chaves `lw:phys_journal` (ids de comandos npc.* e resultados, últimos 500) e
`lw:phys_entities` (entidades no mundo, para o `bridge_restart`). Podem ficar; apagar `lw:phys_journal` faz a
ponte esquecer comandos já executados (um reenvio do motor seria reexecutado).
