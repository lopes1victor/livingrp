# Contrato motor ↔ ponte (v0.5)

Versão: **v0.5** (rascunho da guardiã do plano; mudanças entram por PR que altere este arquivo e os dois lados).

- v0.1: telefonia do NPC via npwd (ADR 0003): `phone.message.inbound` ajustado, evento `phone.call.inbound`, `phone.send_message` com `to_number` e dedupe persistente, comando `phone.suggest_contact`, formato dos números de NPC em §4.
- v0.2: orquestrador físico do NPC (ADR 0002): comandos `npc.*` e evento `npc.entity.state` (linhas marcadas **v0.2**), regras físicas em §2.
- v0.3 e v0.4: **reservadas** ao ADR 0009 (polícia: `player.jail`; `npc.transport_prisoner`, `npc.dismount`). O ADR 0011 §5.1 pressupõe as duas antes da v0.5; este PR chegou antes delas e a guardiã decide no merge se troca a ordem (nota no ADR 0009). Nada da v0.5 depende delas.
- v0.5: painel do governador (ADR 0011 §5): evento `gov.action`, comando `gov.panel` (linhas marcadas **v0.5**), regras do painel em §2. O motor só emite `gov.panel` com `LW_BRIDGE_CONTRACT_VERSION` ≥ 0.5.
- **Regra a partir daqui: extensão nova = capacidade nomeada, não número de versão.** O número fica em v0.5 mais as capacidades que a ponte declara em `LW_BRIDGE_CAPABILITIES` (lista separada por vírgula, vazia por padrão no código); o motor só usa a extensão se o nome estiver na lista. Não se reserva número de versão para extensão (o `>=` numérico com buracos faria o motor presumir que a ponte implementa versões intermediárias que ela não tem). Capacidades em uso: `rush` (`driving_style:"rush"`, apressar; o motor só pede o apressar com `LW_RUSH_ENABLED=true` **e** `rush` na lista). Premissa: motor e ponte saem do mesmo repositório e são implantados juntos; as mudanças de comportamento sem campo novo do teste ao vivo do motorista (04/12) não têm portão e valem para as duas pontas na mesma versão: `npc.dematerialize` com jogador a bordo PARA o carro com segurança e espera ele sair (não recusa mais com `passenger_aboard`); `npc.materialize` empurra a `coords` para dentro da faixa de spawn e amplia o raio antes de falhar `no_hidden_spawn`; `arrived`/`ok` com `detail:"double_parked"` também quando a ponte força a chegada (voltas, tempo perto do destino ou batidas repetidas); `GET /v1/health` ganha `time_scale` (a ponte sincroniza o relógio do jogo com `lw_sync_game_clock 1`). Migração 0042: `places.boarding_*`.

## Decisão de transporte

O servidor FiveM (Lua) não tem cliente WebSocket nativo confiável. Por isso a ponte **puxa** comandos por HTTP long-poll e **empurra** eventos por HTTP POST. O motor não chama a ponte. WebSocket fica reservado para painel admin/observabilidade.

- Base URL: convar `lw_engine_url` (padrão `http://127.0.0.1:4100`).
- Autenticação: header `Authorization: Bearer <token>`. Na ponte, convar `lw_engine_token` definido num cfg **não versionado** (ex.: `lw_secrets.cfg`, já coberto por `*.secret.cfg`/`.gitignore`). No motor, env `LW_BRIDGE_TOKEN` (arquivo `.env` não versionado). Requisição sem token válido → `401`.
- Corpo JSON UTF-8. Datas ISO-8601 UTC. Dinheiro sempre em **centavos inteiros**.
- Identidade do jogador: `citizenid` do Qbox. Identidade de NPC: `citizen_id` (UUID do motor).
- Prefixo de versão: `/v1`.

## 1. Eventos (ponte → motor)

`POST /v1/bridge/events`

```json
{ "events": [ { "id": "uuid-v4", "type": "player.loaded", "occurred_at": "2026-12-03T04:20:00Z", "payload": { } } ] }
```

Resposta `200`: `{ "accepted": ["uuid"], "duplicates": ["uuid"], "rejected": [{ "id": "uuid", "reason": "..." }] }`.
Idempotente por `id`: reenviar não tem efeito. A ponte reenvia com backoff até receber `accepted` ou `duplicates` (fila local em memória, limite configurável).

| type | payload |
|---|---|
| `player.loaded` | `{ citizenid, name, phone_number, coords?:{x,y,z}, heading? }` (ver notas abaixo) |
| `player.dropped` | `{ citizenid, reason }` |
| `player.position` | `{ citizenid, coords:{x,y,z}, heading, in_vehicle_net_id? }` (no máx. 1 a cada `lw_position_interval_ms`, padrão 5000) |
| `phone.message.inbound` | `{ from_citizenid, from_number, to_number, text, npwd_conversation_id?, has_embed }` — jogador escreveu para um número de NPC. `from_number` vem do Qbox (`charinfo.phone`), não do cliente. O npwd não entrega o id da mensagem; a idempotência é o `id` do evento, gerado uma vez pela ponte. `text` pode ser vazio só quando `has_embed` |
| `phone.call.inbound` | `{ from_citizenid, from_number, to_number, outcome: "auto_declined" \| "voice_requested" }` — jogador ligou para um número de NPC. `auto_declined`: no MVP (ou com a voz desligada, ou o motor fora/lento visto pela ponte) a ponte responde com SMS fixo (convar `lw_phone_call_reply`) e a ligação cai como indisponível. `voice_requested` (ADR 0005): voz ligada e motor saudável; a ponte **não** manda o SMS e o motor decide (abre sessão de voz ou responde por `phone.send_message`). `answered`/`missed` reservados |
| `gov.action` (v0.5) | `{ citizenid, action, params? }` — clique no painel do governador. `citizenid` é o que o **servidor** da ponte resolveu pelo `source` (o do cliente é ignorado); `action` = `<grupo>.<verbo>` em `[a-z_]` (até 64), ex.: `panel.view`, `budget.decree`; `params` objeto com até 12 chaves `[a-z_]` (até 32), valores inteiro, booleano ou texto de uma linha até 100, JSON até 2000 caracteres (sem params: o campo some e o motor usa `{}`). O `id` do evento é gerado uma vez por clique e é a chave de idempotência. O motor responde com `gov.panel` |
| `npc.entity.state` (v0.2) | `{ citizen_id, task_id, command_id?, state, coords:{x,y,z}, heading, detail?, state_seq, speed_mps?, distance_remaining_m?, citizenid?, seat?, jump? }` onde `state` ∈ `materialized`, `dematerialized`, `en_route`, `arrived`, `player_entered_vehicle`, `player_left_vehicle`, `stuck`, `vehicle_destroyed`, `ped_dead`, `player_unreachable`, `left_relevance` (ver notas abaixo) |

Notas sobre `player.loaded`:
- `phone_number` está sempre presente (string). Personagem sem número vem como `""`.
- `coords` e `heading` só vêm quando o ped já existe. A ponte espera até 15 s e não envia posição inventada. Sem eles, use o primeiro `player.position`.
- Quando a ponte reinicia com jogadores em jogo, ela **reemite** `player.loaded` (com novo `id`) para cada um. O motor deve tratar isso como **ressincronização** (idempotente por `citizenid`), não como novo login. Um `player.loaded` para quem já está online no motor não é erro.
- Se o jogador sai antes de o `player.loaded` ser emitido, a ponte não emite nenhum dos dois.

Notas sobre `npc.entity.state` (v0.2):
- `state_seq`: inteiro crescente por `citizen_id` (continua crescendo após reinício da ponte; base no relógio em ms). O motor ordena por ele e ignora `state_seq` menor que o último visto. (Não confundir com o `seq` de comandos do §2.)
- `coords`/`heading`: posição física da entidade (ou a última conhecida, se ela já não existe).
- `left_relevance`: a entidade saiu do escopo de todos os jogadores (sem dono OneSync por mais de `lw_npc_orphan_grace_ms`) e está congelada; volta a ser possível dirigir quando alguém se aproximar. Falha de spawn não vira estado (está no resultado do `npc.materialize`).
- `en_route` sai no máximo a cada `lw_position_interval_ms`, com `distance_remaining_m`; com o motor fora, a fila guarda só o mais recente por cidadão.
- `player_entered_vehicle` / `player_left_vehicle` trazem `citizenid` e (na entrada) `seat`. Quando o último jogador sai, a ponte tranca o carro.
- `detail` padronizado: `entity_lost` (entidade sumiu sem a ponte apagar), `ped_left_vehicle`, `dropped`, `bridge_restart`, `safety_ttl`, `forced`, `now`, `double_parked` (em `arrived`: não conseguiu encostar em 30 s e parou onde estava), e em `stuck`: `recover:1` (reaplicou a tarefa), `recover:2` (ré + reaplicou), `recover:3` (salto sem testemunha, com `jump:{from:{x,y,z}, to:{x,y,z}, distance_m}` para o motor contabilizar o tempo de deslocamento), `recover:3:skipped` (havia testemunha ou o salto não confirmou; o próximo stuck desiste). No máximo 3 saltos por comando: no 4º degrau de salto a ponte desiste com `failed stuck`, `route_blocked`, `vehicle_disabled`. Um `stuck` **sem** `detail` (ou com `route_blocked`/`vehicle_disabled`) é definitivo e acompanha o `failed` do comando.
- Safety TTL: entidade sem comando ativo por mais de `lw_npc_idle_ttl_s` é desmaterializada quando escondida (`dematerialized {detail:"safety_ttl"}`).
- Depois de `ped_dead`/`vehicle_destroyed`/`stuck` definitivo/`route_blocked`/`vehicle_disabled` a entidade é **terminal**: fica parada e só `npc.dematerialize` é aceito. Se o dematerialize não apagar (prazo ou `passenger_aboard`), ela continua terminal; só um dematerialize bem-sucedido seguido de novo `npc.materialize` volta a permitir `npc.drive_to`.

## 2. Comandos (motor → ponte)

`GET /v1/bridge/commands?after=<seq>&wait=25`

Long-poll: responde assim que houver comandos com `seq > after`, ou `{ "commands": [] }` após `wait` segundos.

```json
{ "commands": [ { "seq": 42, "id": "uuid", "type": "npc.drive_to", "issued_at": "...", "deadline": "...", "payload": { } } ] }
```

A ponte guarda o maior `seq` processado. Ao reiniciar começa com `after=0`; o motor só devolve comandos **pendentes** (sem resultado final), e a ponte ignora `id` já executado (idempotência dos dois lados).

O `seq` segue a ordem de COMMIT no motor: um comando nunca aparece com `seq` menor que um já entregue. O motor registra cada entrega (primeira entrega e número de entregas); comando já entregue e ainda sem resultado continua sendo devolvido a `after=0`.

`POST /v1/bridge/commands/{id}/result`

```json
{ "status": "ok" | "failed" | "rejected", "detail": "texto curto", "data": { }, "reported_at": "..." }
```

`rejected` = a ponte não aceitou (payload inválido, recurso ausente). `failed` = tentou e falhou (carro destruído, rota travada). Reenviar o mesmo resultado é idempotente (`200`); um resultado diferente para comando já finalizado → `409`, **exceto** quando o final gravado é incerto (`failed` com `data.uncertain = true`, ex.: `execution_timeout` do motor): aí o primeiro resultado real da ponte é aceito como **reconciliação** (`200` com `reconciled: true`), registrado à parte (o final original não é reescrito) e repassado ao domínio; reenviar a mesma reconciliação → `200`, outra diferente → `409`. "Mesmo resultado" compara só `status` e `data`; `detail` e `reported_at` ficam **fora** da comparação (a ponte mantém `reported_at` fixo nos reenvios, mas o motor não deve depender disso).

| type | payload | data no resultado |
|---|---|---|
| `npc.materialize` (v0.2) | `{ citizen_id, task_id, ped_model, relevant_citizenid, coords, heading, max_snap_m?, vehicle?:{ model, plate, color?:{primary,secondary}, condition?:{ fuel_pct, engine_health, body_health } } }` — `coords`/`heading` = âncora lógica | `{ ped_net_id, vehicle_net_id?, coords, heading, snapped_m }` |
| `npc.drive_to` (v0.2) | `{ citizen_id, task_id, destination:{x,y,z}, arrive_radius_m?, driving_style?: "normal" \| "careful" \| "rush", target_citizenid?, passenger_citizenid?, park?: bool, timeout_s? }` | `{ coords, heading, parked: bool, distance_m }` |
| `npc.wait_for_player` (v0.2, F2-09) | `{ citizen_id, task_id, citizenid, timeout_s, seats?: number[] }` | `{ entered: bool, seat? }` (`entered:false` por timeout é `ok`) |
| `npc.dematerialize` (v0.2) | `{ citizen_id, task_id, mode?: "when_hidden" \| "now", timeout_s?, away_hint?:{x,y,z} }` | `{ coords, heading, hidden: bool, vehicle_condition?:{ fuel_pct, engine_health, body_health } }` (última posição física) |
| `phone.send_message` | `{ from_number, to_citizenid, to_number, text }` — `from_number` precisa estar na lista de §4; `to_number` obrigatório (o npwd endereça pelo número); `text` com 1 a 500 caracteres | `{ delivered: bool, online: bool }` — `delivered` = aceito pelo npwd (`emitMessage` não confirma entrega); `online` = jogador estava em jogo |
| `phone.suggest_contact` | `{ to_citizenid, number, display_name, avatar_url? }` — `number` da lista de §4; `display_name` 1 a 64 caracteres; `avatar_url` só `https://` | `{ shown: bool }` — `false` se o jogador não tem celular; `rejected` `player_offline` se offline; `failed` `client_timeout` se o cliente não responder em `lw_phone_contact_timeout_ms` (padrão 10 s) |
| `gov.panel` (v0.5) | `{ citizenid, reply_to?, title, sections: [{ title, rows: [{ label, value }] }], options: [{ label, action, params, inputs?: [{ name, label, type: "number" \| "text", min?, max?, default? }] }], notice?: { code, text } }` — árvore genérica de menu (ver regras do painel). `reply_to` = `id` do `gov.action` respondido | `{ shown: bool }`; `rejected` `player_offline` se o jogador não está em jogo; `failed` `client_timeout` se o cliente não responder em `lw_gov_panel_timeout_ms` (padrão 10 s) |
| `money.charge_player` | `{ citizenid, account: "bank", amount_cents, reason, idempotency_key }` | `{ charged: bool }` |
| `money.pay_player` | `{ citizenid, account: "bank", amount_cents, reason, idempotency_key }` | `{ paid: bool }` |

Regras:
- A ponte **não decide** nada de negócio: executa, mede e reporta. Ela pode recusar por segurança (modelo inválido, coordenadas fora do mapa, jogador offline — exceto `phone.send_message`, ver regras de telefonia).
- A ponte **nunca executa código** recebido (`load`, `loadstring`, `ExecuteCommand` com texto do motor etc.).
- Comandos de dinheiro: a ponte guarda as `idempotency_key` já aplicadas (KVP do servidor) para não cobrar duas vezes após reinício.
- **`deadline` é o prazo para a ponte COMEÇAR a executar**, não para terminar. A ponte verifica antes de começar e, se vencido, reporta `failed` com `detail: "deadline"`. Depois de começar, executa até o fim mesmo que o deadline passe.
- O motor só finaliza sozinho como `failed`/`deadline` o comando **nunca entregue** cujo `deadline + folga` venceu. Comando entregue e sem resultado tem um **teto de execução**, contado da primeira entrega: `timeout_s` do payload quando existir, senão um padrão por tipo configurado no motor, mais a folga. Ao estourar, o motor finaliza como `failed` com `detail: "execution_timeout"` e `data.uncertain = true`; um resultado da ponte que chegue depois vira reconciliação (ver acima).
- Comando com `deadline` vencido → resultado `failed` com `detail: "deadline"`. **Exceção:** se o handler tem estado persistido para o comando (ex.: a `idempotency_key` de dinheiro já aplicada ou incerta), o resultado gravado **sempre vence o deadline**, porque o efeito já aconteceu. Um comando reentregue após reinício devolve o resultado original, nunca `deadline`.
- Tolerância de relógio: a ponte considera o comando vencido quando `deadline + lw_deadline_grace_s <= agora` (relógio do servidor FiveM; padrão 2 s, máx. 60). O motor usa uma folga própria (`LW_COMMAND_GRACE_S`, padrão 60 s) **maior ou igual** ao máximo de `lw_deadline_grace_s`: até `deadline + folga` ele continua entregando o comando não entregue (quem decide se ainda dá para começar é a ponte) e só depois o finaliza.
- Dinheiro: o motor nunca expira comando de dinheiro por `deadline` (continua entregável até a retenção, abaixo); entregue e sem resultado segue o teto de execução (termina incerto).
- **`detail` é sempre um código estável** (inglês, `snake_case`, sem texto livre), porque o motor decide por ele (ex.: `player_offline` ⇒ retryable).
  - **Sufixo `:<sub>`:** um código pode trazer um ou mais sufixos separados por `:`, também em `snake_case`/dígitos, que detalham sem mudar o significado do código base: `spawn_error:vehicle\|plate\|ped\|seat`, `recover:1..3`, `recover:3:skipped`. O motor deve decidir pelo **código base** (antes do primeiro `:`) e tratar o sufixo como informação; código base desconhecido = tratar como falha genérica do tipo, nunca como sucesso.
  - Códigos comuns a todos os tipos:
    - envelope inválido (`rejected`): `invalid_command`, `invalid_command_id`, `invalid_seq`, `invalid_type`, `invalid_payload`, `invalid_deadline`;
    - `rejected` `not_implemented` (tipo do contrato ainda sem handler na ponte) e `unknown_command_type` (tipo fora do contrato);
    - `failed` `bridge_internal_error` (erro inesperado na ponte; o efeito não aconteceu, salvo quando vier `data.uncertain`) e `failed` `deadline`.
  - A suíte da ponte (`tests/detail_codes_spec.lua`) varre todos os `.lua` de `modules/` e `server/`, inclusive `detail` montados com fallback (`detail or 'x'`, `err or 'x'`), e recusa o que não seguir esta regra.

Regras físicas (`npc.*`, **v0.2**; ADR `docs/adr/0002-orquestrador-fisico-npc.md`):
- Comandos `npc.*` são de **longa duração**: o resultado só é enviado quando a ação física termina. O progresso vai por `npc.entity.state`. Reentregar um comando em execução não o reexecuta (e não gera resultado novo).
- No máximo **um comando físico ativo por `citizen_id`**. Um novo `npc.*` aceito para o mesmo cidadão encerra o anterior com `failed {detail:"superseded"}`. Não existe `npc.abort`: para cancelar, envie outro comando (ex.: `npc.dematerialize`).
- **Todo comando recebe exatamente um resultado.** Comando que não faz sentido no estado atual → `rejected` com `detail` `not_materialized` (nada no mundo) ou `invalid_state` (ex.: `npc.materialize` com o cidadão já materializado; qualquer comando além de `npc.dematerialize` depois de ped morto/carro destruído/stuck).
- **Dedupe persistido:** a ponte guarda em KVP os `id` de comandos físicos aceitos e seus resultados. Após reinício, um comando reentregue devolve o resultado gravado (vence o `deadline`); um comando que estava **em execução** quando a ponte caiu recebe `failed {detail:"bridge_restart"}` e nunca é reexecutado.
- **Startup da ponte:** a ponte apaga as entidades físicas remanescentes e emite `npc.entity.state` `dematerialized {detail:"bridge_restart"}` para cada cidadão que tinha no mundo. `citizen_id`, `task_id`, `command_id` e `coords` vêm **só do registro do servidor em KVP**: state bags de entidade podem ser escritos por clientes. A ponte só apaga uma entidade marcada se o `citizen_id` **e** o net id dela estiverem no registro do servidor; marca fora do registro (ou com net id que não bate) é **ignorada e registrada em log, sem apagar** — senão um cliente poderia marcar o carro de outro jogador para a ponte apagar. O motor trata como volta ao deslocamento abstrato e reemite o que ainda precisar.
- Segurança: `ped_model` e `vehicle.model` só da lista permitida (`lw_npc_ped_models`, `lw_npc_vehicle_models`); coordenadas fora dos limites do mapa → `rejected`; `vehicle.plate` 1–8 caracteres `[A-Z0-9 ]`.
- Recusas por payload (`rejected`): `invalid_payload`, `invalid_citizen_id`, `invalid_task_id`, `model_not_allowed` (ped ou veículo fora da lista), `invalid_heading`, `invalid_relevant_citizenid`, `invalid_max_snap_m`, `invalid_vehicle`, `invalid_plate`, `invalid_color`, `invalid_condition`, `invalid_arrive_radius_m`, `invalid_driving_style`, `invalid_target_citizenid`, `invalid_passenger_citizenid`, `invalid_park`, `invalid_timeout_s`, `invalid_citizenid`, `invalid_seats`, `invalid_mode`. Coordenadas: `missing_coords`, `invalid_coords`, `coords_out_of_map` (em `coords`); com prefixo do campo em `destination_*` e `away_hint_*` (ex.: `destination_coords_out_of_map`).
- Parâmetros físicos da ponte (convars, não de negócio): `lw_npc_min_spawn_m` (120), `lw_npc_max_spawn_m` (350, sempre < 424), `lw_npc_max_snap_m` (250), `lw_npc_orphan_grace_ms` (10000), `lw_npc_idle_ttl_s` (300), `lw_npc_max_physical` (30, faixa 1–50), `lw_npc_probe_timeout_ms` (3000), `lw_npc_dematerialize_timeout_s` (120).
- **Teto físico: quem manda é o motor.** O teto por região do motor (`LW_PHYS_MAX_PER_REGION`, ADR 0004 §7.5) é a regra de negócio: tem prioridade e adia em vez de falhar. O `lw_npc_max_physical` da ponte é só rede de segurança global e nunca deve bater primeiro. Regra: `lw_npc_max_physical ≥ LW_PHYS_MAX_PER_REGION × regiões com jogador`. Com um único jogador (decisão de produto), basta ≥ 2 × o teto, para o jogador na divisa de duas regiões; daí o padrão 30. Se a ponte ainda assim recusar com `rejected capacity`, o motor adia o pedido (`region_density_cap`, motivo `bridge_capacity`) e pede de novo depois de um intervalo, sem gastar tentativa.

Detalhe dos comandos físicos:
- **`npc.materialize`** — `coords`/`heading` são a **âncora lógica** (posição na rota abstrata); a ponte escolhe um nó de estrada **fora da visão** do jogador relevante, entre `lw_npc_min_spawn_m` e `lw_npc_max_spawn_m` dele e a até `max_snap_m` da âncora, e nunca relaxa a regra de invisibilidade. `relevant_citizenid` é obrigatório (jogador cujo escopo/bucket usar). `vehicle.condition.fuel_pct` vira o state bag `fuel` (ox_fuel); `engine_health`/`body_health` são aplicados pelo cliente dono como `min(atual, pedido)` (nunca consertam dano). Falhas: `no_hidden_spawn`, `probe_timeout`, `spawn_error:vehicle\|plate\|ped\|seat`, `player_unreachable`, `plate_check_unavailable`, `deadline`, `superseded`, `cancelled` (a criação foi interrompida no meio e o que já tinha sido criado foi apagado; normalmente o motor recebe `superseded` ou `deadline` antes, mas se `cancelled` chegar, nada ficou no mundo: tratar como `spawn_error`). Recusas: `capacity`, `plate_conflict` (placa de veículo de jogador em `player_vehicles`), `vehicle_type_unknown`, `invalid_state`.
- **`npc.drive_to`** — `target_citizenid` = seguir a posição atual do jogador (destino atualizado a cada 5 s se ele andou > 30 m). `park` (padrão `true` quando há `target_citizenid`): ao entrar em `arrive_radius_m`, encosta no acostamento (nó de estrada mais próximo do destino, 3 m à direita) e espera parar (< 0,5 m/s por 2 s) → `arrived` + `ok {parked:true}`; sem conseguir em 30 s, para onde está → `arrived {detail:"double_parked"}` + `ok {parked:false}` (detail `double_parked`). Sem `park`: `arrived` ao entrar no raio, `parked:false`. Ao chegar, pisca-alerta ligado. `passenger_citizenid`: estado `CARRYING` (levar o jogador); se ele sair do carro, `player_left_vehicle` e o carro tranca quando o último sai (o motor decide se aborta). Escada de stuck: `stuck {detail:"recover:1..3"}`; no fim, `failed stuck`. Falhas: `stuck`, `route_blocked` (3 escadas de stuck em 3 min no mesmo raio de 50 m; **ou** 3 sondas seguidas do dono sem rota, mas só quando o destino está a até 350 m (longe do destino vale só a regra das escadas, mesmo durante uma escada de stuck) — a sonda `CalculateTravelDistanceBetweenPoints` devolve 100000 também em viagem longa ou com nós não carregados, e fora dessas condições esse valor é tratado como "desconhecido" e não conta), `vehicle_disabled` (motor < 100 ou ≥ 2 pneus estourados, sem progresso por 30 s), `vehicle_destroyed`, `ped_dead`, `player_dropped` (alvo ou passageiro saiu), `deadline` (inclui `timeout_s`), `superseded`. Recusas: `not_materialized`, `invalid_state`, `no_vehicle`. **Chegada forçada** (teste ao vivo 04/12): se o carro não entra no raio mas fica a até 60 m do destino por 25 s, dá 3 voltas pela zona ou sofre 3 batidas dentro dela, a ponte declara `arrived {detail:"double_parked"}` + `ok {parked:false}` em vez de rodar até o `deadline`. O destino é encaixado no nó de via mais próximo (`GetClosestVehicleNodeWithHeading`, até 80 m) antes de dirigir.
- **`npc.wait_for_player`** — para (pisca-alerta), **destranca** o carro (`qbx_vehiclekeys:SetLockState`) e oferece no `ox_target` a opção "Entrar como passageiro" (só para o `citizenid` esperado; banco livre na ordem de `seats`, padrão `[1,2,0]`; o banco do motorista nunca). Detecção no servidor a cada 500 ms. Entrou em qualquer banco de passageiro → `ok {entered:true, seat}` (o evento `player_entered_vehicle` sai do monitor de ocupantes). Estourou `timeout_s` → `ok {entered:false}` (não é falha física; o carro volta a trancar). Falhas: `player_dropped`, `deadline`, `superseded`, `ped_dead`/`vehicle_destroyed`. Recusas: `not_materialized`, `invalid_state`, `no_vehicle`, payload (`timeout_s` 1–600, `seats` inteiros 0–6).
- **`npc.dematerialize`** — aceito em qualquer estado com entidade (inclusive após falha). `when_hidden`: apaga quando nenhum jogador do bucket está a menos de `lw_npc_min_spawn_m` e nenhum cliente no escopo vê a entidade; enquanto isso o NPC sai dirigindo (`away_hint` ou vaguear). Estourou `timeout_s`: apaga assim que o critério de distância passar, com `detail:"forced"`. `now`: apaga na hora mesmo que alguém veja (`detail:"now"`, decisão do motor). Órfã (fora do escopo de todos): apaga direto. Quebrada (ped morto/carro destruído): **não sai dirigindo** e também espera ficar escondida (sem sumir à vista); estourou `timeout_s`, mesmo critério de `forced`. **Jogador dentro do carro**: nunca apaga com ele dentro. A ponte **freia o carro** (parada segura, pisca-alerta) e espera o jogador sair; se estourar `timeout_s`, responde `failed {detail:"passenger_aboard"}` (o motor reenvia depois). Passado o dobro de `timeout_s` sem jogador a bordo e sem conseguir sair da vista, apaga mesmo à vista (`detail:"forced"`). Sem entidade: `ok {detail:"already_gone"}` com `data: { hidden: true, coords?, heading? }` — `coords`/`heading` só vêm quando a ponte ainda lembra a última posição física (mesma execução da ponte); senão ficam ausentes. `vehicle_condition.fuel_pct` é sempre um número de 0 a 100.

Regras de dinheiro (`money.charge_player` / `money.pay_player`):
- `amount_cents`: inteiro positivo e **múltiplo de 100**. O Qbox guarda dinheiro em unidades inteiras; a ponte não arredonda, e um valor quebrado volta `rejected`. A ponte também recusa acima de `lw_money_max_cents`.
- `account`: só `"bank"` por enquanto.
- `reason`: texto de 1 a 200 caracteres.
- `idempotency_key`: 1 a 128 caracteres em `[A-Za-z0-9-_:.]`, única por operação. A impressão digital da chave é `tipo|citizenid|account|amount_cents`. Ela **não inclui `reason`**: a mesma chave com outro `reason` devolve o resultado gravado. Com outro tipo, jogador ou valor, volta `rejected`.
- A chave só é consumida quando o dinheiro se moveu (ou pode ter se movido). Jogador offline (`rejected`) e saldo insuficiente (`failed`, `{charged:false}`) não a consomem; o motor pode tentar de novo com a mesma chave.
- **Resultado incerto:** se a ponte caiu entre registrar a intenção e confirmar, ou o adaptador lançou erro no meio, o resultado é `failed` com `data.uncertain = true` (e `charged`/`paid: false`), sem nova tentativa. O motor deve tratar isso como "requer conciliação manual", não como "não cobrado".
- Retenção: a ponte apaga chaves aplicadas mais antigas que `lw_money_kvp_ttl_days` (padrão 30). O motor não deve reentregar comandos de dinheiro mais velhos que isso.
- Códigos de `detail` (fixos, em inglês):
  - `rejected`: `invalid_payload`, `invalid_citizenid`, `invalid_account`, `invalid_amount` (não inteiro ou ≤ 0), `amount_not_multiple_of_100`, `amount_over_limit` (> `lw_money_max_cents`), `invalid_reason`, `invalid_idempotency_key`, `idempotency_key_conflict` (chave já usada com outro tipo, jogador ou valor), **`player_offline`** (retryable no motor: reenfileira com a mesma chave);
  - `failed` sem `uncertain` (nada se moveu, a chave não é consumida): `insufficient_funds`, `balance_unavailable`, `qbx_refused`;
  - `failed` com `data.uncertain = true` (conciliar): `unknown_after_restart` (a ponte caiu entre gravar a intenção e confirmar) e `adapter_error` (o adaptador do Qbox lançou erro no meio).

Regras de telefonia (`phone.*`):
- `phone.send_message`: o npwd não deduplica, então a ponte grava o `id` do comando em KVP **antes** de chamar o npwd. Comando repetido (inclusive após reinício) devolve o resultado gravado sem reenviar; o resultado gravado vence o `deadline`. Se havia gravação sem resultado (queda no meio), responde `failed` `unknown_after_restart` e **não** reenvia.
- `phone.send_message`, **resultado incerto:** `failed` com `unknown_after_restart` ou `npwd_error` traz `data.uncertain = true` (e `delivered: false`): a mensagem pode ou não ter sido gravada no npwd. O motor não deve reenviar automaticamente com outro `id` (risco de duplicar); se reenviar, assume a duplicata. Nos demais `failed`/`rejected` nada foi enviado e `uncertain` não vem. `phone.suggest_contact` não usa `uncertain` (não grava nada; repetir é inofensivo).
- `phone.send_message`: jogador offline **não** é motivo de recusa; a mensagem fica gravada no npwd e aparece quando ele abrir o app (`online: false`). A ponte recusa (`rejected`) se o jogador estiver online com outro número (`to_number_mismatch`). Códigos de `detail` (fixos, em inglês): `invalid_payload`, `invalid_citizenid`, `unknown_from_number`, `invalid_to_number`, `to_number_mismatch`, `text_empty`, `text_too_long`, `text_invalid`, `npwd_unavailable`, `npwd_error`, `unknown_after_restart`; em `phone.suggest_contact` também `unknown_number`, `invalid_display_name`, `invalid_avatar_url`, `player_offline`, `client_timeout`.

Regras do painel do governador (`gov.*`, **v0.5**; ADR `docs/adr/0011-instituicoes-governo-jogavel.md` §5):
- **A ponte só mostra e repassa.** `gov.panel` é uma árvore genérica de menu: a ponte desenha com o `ox_lib` (`lib.registerContext`; seção com mais de 8 linhas vira submenu; `inputs` abrem `lib.inputDialog`) e devolve a opção escolhida como `gov.action` com `action` e `params` da opção mais os valores digitados. Nenhum texto por visão nem regra de negócio no Lua.
- Limites do `gov.panel`: `title` e `label` até 80 caracteres, `value` até 120, uma linha; até 8 seções, 40 linhas por seção, 20 opções, 8 entradas por opção; `notice.code` `[a-z_]`, `notice.text` até 200. Fora disso, `rejected` `invalid_payload` (ou `invalid_citizenid`).
- `/governo` (e tecla configurável) abre o painel: é um `gov.action` `panel.view` sem params. Só com `lw_gov_enabled` (padrão 0); desligado, o comando avisa o jogador e não emite nada, e o `gov.panel` fica sem handler (`rejected` `not_implemented`).
- **Limite de taxa na ponte**, por jogador, em janela deslizante: ações de mudança `lw_gov_action_rate` (padrão `5/10s`) e a leitura `panel.view` `lw_gov_view_rate` (padrão `30/10s`). O excesso é descartado sem ir ao motor (o jogador recebe um aviso). O motor repete o limite das ações de mudança (`rate_limited`) como defesa.
- **Resposta do motor** (`notice.code`): `ok` (ação aplicada) ou um código de recusa da lista fechada do ADR 0011 §5.3: `not_governor`, `out_of_range`, `wrong_phase`, `deadline_passed`, `decree_limit`, `invalid_appointee`, `too_many_bills`, `rate_limited`, mais `unsupported_action` (ação ainda sem implementação no motor; a quem não é governador ela volta `not_governor`). Quem não é o governador em exercício recebe as visões públicas (Projetos e Pessoas) com `not_governor` e o título marcado `(leitura)`.
- **Idempotência:** o motor grava cada ação de mudança em `gov_actions` (chave = `id` do evento, com o resultado e o painel devolvido); o mesmo `id` não executa duas vezes e o comando de resposta usa a chave `gov:panel:<id do evento>`. `panel.view` não grava nada.

## 3. Saúde

`GET /v1/health` (sem token) → `{ "ok": true, "version": "...", "virtual_time": "..." }`. A ponte checa no start e loga se o motor estiver fora.

## 4. Números de telefone de NPC

O motor atribui a cada NPC contratável um número npwd (`phone_number` em `citizens`, único) e é a autoridade sobre ele. A ponte mantém um mapa número→NPC recebido via `GET /v1/bridge/npc-numbers` (`{ numbers: [{ number, citizen_id, display_name }] }`), atualizado no start, a cada 60 s (convar `lw_phone_refresh_s`) e quando o `npwd` reinicia. Se a busca falhar, a ponte mantém a lista anterior.

- Formato: **10 dígitos, só números**, casando `^5550\d{6}$` (ex.: Carlos `5550100001`, exibido `555-010-0001`). O `qbx_core` gera `AAA` (100–999) + `BBBBBBB` (1000000–9999999), então o 4º dígito nunca é `0` e a faixa não colide com números de jogadores. O npwd compara números como string exata.
- A ponte ignora (com log) entradas fora do padrão, com `citizen_id` que não é UUID, `display_name` inválido (1 a 64 caracteres, uma linha), número repetido ou número já usado por jogador online (`qbx_core:GetPlayerByPhone` / `npwd:getPlayerData`).
- Para cada número a ponte registra `exports.npwd:onMessage` (→ `phone.message.inbound`) **e** `exports.npwd:onCall` (→ SMS fixo + `phone.call.inbound`), uma única vez por ciclo de vida do npwd, e registra de novo quando o `npwd` reinicia. Número que sai da lista deixa de gerar eventos (os handlers consultam o mapa atual; não há API para desregistrar).
- Respostas do NPC chegam como `phone.send_message`; o contato no celular é sugerido com `phone.suggest_contact` (o jogador confirma no app Contatos).
