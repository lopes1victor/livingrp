# Contrato motor ↔ ponte (v0.1)

Versão: **v0.1** (rascunho da guardiã do plano; mudanças entram por PR que altere este arquivo e os dois lados).

- v0.1: telefonia do NPC via npwd (ADR 0003): `phone.message.inbound` ajustado, evento `phone.call.inbound`, `phone.send_message` com `to_number` e dedupe persistente, comando `phone.suggest_contact`, formato dos números de NPC em §4.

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
| `phone.call.inbound` | `{ from_citizenid, from_number, to_number, outcome: "auto_declined" }` — jogador ligou para um número de NPC; no MVP a ponte responde com SMS fixo (convar `lw_phone_call_reply`) e a ligação cai como indisponível. `answered`/`missed` reservados para quando houver voz |
| `npc.entity.state` | `{ citizen_id, task_id, command_id?, state, coords:{x,y,z}, heading, detail? }` onde `state` ∈ `materialized`, `dematerialized`, `en_route`, `arrived`, `player_entered_vehicle`, `player_left_vehicle`, `stuck`, `vehicle_destroyed`, `ped_dead`, `player_unreachable` |

Notas sobre `player.loaded`:
- `phone_number` está sempre presente (string). Personagem sem número vem como `""`.
- `coords` e `heading` só vêm quando o ped já existe. A ponte espera até 15 s e não envia posição inventada. Sem eles, use o primeiro `player.position`.
- Quando a ponte reinicia com jogadores em jogo, ela **reemite** `player.loaded` (com novo `id`) para cada um. O motor deve tratar isso como **ressincronização** (idempotente por `citizenid`), não como novo login. Um `player.loaded` para quem já está online no motor não é erro.
- Se o jogador sai antes de o `player.loaded` ser emitido, a ponte não emite nenhum dos dois.

## 2. Comandos (motor → ponte)

`GET /v1/bridge/commands?after=<seq>&wait=25`

Long-poll: responde assim que houver comandos com `seq > after`, ou `{ "commands": [] }` após `wait` segundos.

```json
{ "commands": [ { "seq": 42, "id": "uuid", "type": "npc.drive_to", "issued_at": "...", "deadline": "...", "payload": { } } ] }
```

A ponte guarda o maior `seq` processado. Ao reiniciar começa com `after=0`; o motor só devolve comandos **pendentes** (sem resultado final), e a ponte ignora `id` já executado (idempotência dos dois lados).

`POST /v1/bridge/commands/{id}/result`

```json
{ "status": "ok" | "failed" | "rejected", "detail": "texto curto", "data": { }, "reported_at": "..." }
```

`rejected` = a ponte não aceitou (payload inválido, recurso ausente). `failed` = tentou e falhou (carro destruído, rota travada). Reenviar o mesmo resultado é idempotente (`200`); um resultado diferente para comando já finalizado → `409`. "Mesmo resultado" compara só `status` e `data`; `detail` e `reported_at` ficam **fora** da comparação (a ponte mantém `reported_at` fixo nos reenvios, mas o motor não deve depender disso).

| type | payload | data no resultado |
|---|---|---|
| `npc.materialize` | `{ citizen_id, task_id, ped_model, vehicle?:{ model, plate, color? }, coords, heading }` | `{ ped_net_id, vehicle_net_id? }` |
| `npc.drive_to` | `{ citizen_id, task_id, destination:{x,y,z}, arrive_radius_m, driving_style: "normal" \| "careful", target_citizenid? }` | `{ coords }` |
| `npc.wait_for_player` | `{ citizen_id, task_id, citizenid, timeout_s }` | `{ entered: bool }` |
| `npc.dematerialize` | `{ citizen_id, task_id }` | `{ coords }` (última posição física) |
| `phone.send_message` | `{ from_number, to_citizenid, to_number, text }` — `from_number` precisa estar na lista de §4; `to_number` obrigatório (o npwd endereça pelo número); `text` com 1 a 500 caracteres | `{ delivered: bool, online: bool }` — `delivered` = aceito pelo npwd (`emitMessage` não confirma entrega); `online` = jogador estava em jogo |
| `phone.suggest_contact` | `{ to_citizenid, number, display_name, avatar_url? }` — `number` da lista de §4; `display_name` 1 a 64 caracteres; `avatar_url` só `https://` | `{ shown: bool }` — `false` se o jogador não tem celular; `rejected` `player_offline` se offline; `failed` `client_timeout` se o cliente não responder em `lw_phone_contact_timeout_ms` (padrão 10 s) |
| `money.charge_player` | `{ citizenid, account: "bank", amount_cents, reason, idempotency_key }` | `{ charged: bool }` |
| `money.pay_player` | `{ citizenid, account: "bank", amount_cents, reason, idempotency_key }` | `{ paid: bool }` |

Regras:
- A ponte **não decide** nada de negócio: executa, mede e reporta. Ela pode recusar por segurança (modelo inválido, coordenadas fora do mapa, jogador offline — exceto `phone.send_message`, ver regras de telefonia).
- A ponte **nunca executa código** recebido (`load`, `loadstring`, `ExecuteCommand` com texto do motor etc.).
- Comandos de dinheiro: a ponte guarda as `idempotency_key` já aplicadas (KVP do servidor) para não cobrar duas vezes após reinício.
- Comando com `deadline` vencido → resultado `failed` com `detail: "deadline"`. **Exceção:** se o handler tem estado persistido para o comando (ex.: a `idempotency_key` de dinheiro já aplicada ou incerta), o resultado gravado **sempre vence o deadline**, porque o efeito já aconteceu. Um comando reentregue após reinício devolve o resultado original, nunca `deadline`.
- Tolerância de relógio: a ponte considera o comando vencido quando `deadline + lw_deadline_grace_s <= agora` (relógio do servidor FiveM; padrão 2 s, máx. 60). O motor deve dar ao `deadline` folga maior que a defasagem esperada entre os relógios.

Regras de dinheiro (`money.charge_player` / `money.pay_player`):
- `amount_cents`: inteiro positivo e **múltiplo de 100**. O Qbox guarda dinheiro em unidades inteiras; a ponte não arredonda, e um valor quebrado volta `rejected`. A ponte também recusa acima de `lw_money_max_cents`.
- `account`: só `"bank"` por enquanto.
- `reason`: texto de 1 a 200 caracteres.
- `idempotency_key`: 1 a 128 caracteres em `[A-Za-z0-9-_:.]`, única por operação. A impressão digital da chave é `tipo|citizenid|account|amount_cents`. Ela **não inclui `reason`**: a mesma chave com outro `reason` devolve o resultado gravado. Com outro tipo, jogador ou valor, volta `rejected`.
- A chave só é consumida quando o dinheiro se moveu (ou pode ter se movido). Jogador offline (`rejected`) e saldo insuficiente (`failed`, `{charged:false}`) não a consomem; o motor pode tentar de novo com a mesma chave.
- **Resultado incerto:** se a ponte caiu entre registrar a intenção e confirmar, ou o adaptador lançou erro no meio, o resultado é `failed` com `data.uncertain = true` (e `charged`/`paid: false`), sem nova tentativa. O motor deve tratar isso como "requer conciliação manual", não como "não cobrado".
- Retenção: a ponte apaga chaves aplicadas mais antigas que `lw_money_kvp_ttl_days` (padrão 30). O motor não deve reentregar comandos de dinheiro mais velhos que isso.

Regras de telefonia (`phone.*`):
- `phone.send_message`: o npwd não deduplica, então a ponte grava o `id` do comando em KVP **antes** de chamar o npwd. Comando repetido (inclusive após reinício) devolve o resultado gravado sem reenviar; o resultado gravado vence o `deadline`. Se havia gravação sem resultado (queda no meio), responde `failed` `unknown_after_restart` e **não** reenvia.
- `phone.send_message`, **resultado incerto:** `failed` com `unknown_after_restart` ou `npwd_error` traz `data.uncertain = true` (e `delivered: false`): a mensagem pode ou não ter sido gravada no npwd. O motor não deve reenviar automaticamente com outro `id` (risco de duplicar); se reenviar, assume a duplicata. Nos demais `failed`/`rejected` nada foi enviado e `uncertain` não vem. `phone.suggest_contact` não usa `uncertain` (não grava nada; repetir é inofensivo).
- `phone.send_message`: jogador offline **não** é motivo de recusa; a mensagem fica gravada no npwd e aparece quando ele abrir o app (`online: false`). A ponte recusa (`rejected`) se o jogador estiver online com outro número (`to_number_mismatch`). Códigos de `detail` (fixos, em inglês): `invalid_payload`, `invalid_citizenid`, `unknown_from_number`, `invalid_to_number`, `to_number_mismatch`, `text_empty`, `text_too_long`, `text_invalid`, `npwd_unavailable`, `npwd_error`, `unknown_after_restart`; em `phone.suggest_contact` também `unknown_number`, `invalid_display_name`, `invalid_avatar_url`, `player_offline`, `client_timeout`.

## 3. Saúde

`GET /v1/health` (sem token) → `{ "ok": true, "version": "...", "virtual_time": "..." }`. A ponte checa no start e loga se o motor estiver fora.

## 4. Números de telefone de NPC

O motor atribui a cada NPC contratável um número npwd (`phone_number` em `citizens`, único) e é a autoridade sobre ele. A ponte mantém um mapa número→NPC recebido via `GET /v1/bridge/npc-numbers` (`{ numbers: [{ number, citizen_id, display_name }] }`), atualizado no start, a cada 60 s (convar `lw_phone_refresh_s`) e quando o `npwd` reinicia. Se a busca falhar, a ponte mantém a lista anterior.

- Formato: **10 dígitos, só números**, casando `^5550\d{6}$` (ex.: Carlos `5550100001`, exibido `555-010-0001`). O `qbx_core` gera `AAA` (100–999) + `BBBBBBB` (1000000–9999999), então o 4º dígito nunca é `0` e a faixa não colide com números de jogadores. O npwd compara números como string exata.
- A ponte ignora (com log) entradas fora do padrão, com `citizen_id` que não é UUID, `display_name` inválido (1 a 64 caracteres, uma linha), número repetido ou número já usado por jogador online (`qbx_core:GetPlayerByPhone` / `npwd:getPlayerData`).
- Para cada número a ponte registra `exports.npwd:onMessage` (→ `phone.message.inbound`) **e** `exports.npwd:onCall` (→ SMS fixo + `phone.call.inbound`), uma única vez por ciclo de vida do npwd, e registra de novo quando o `npwd` reinicia. Número que sai da lista deixa de gerar eventos (os handlers consultam o mapa atual; não há API para desregistrar).
- Respostas do NPC chegam como `phone.send_message`; o contato no celular é sugerido com `phone.suggest_contact` (o jogador confirma no app Contatos).
