# Contrato motor ↔ ponte (v0)

Versão: **v0** (rascunho da guardiã do plano; mudanças entram por PR que altere este arquivo e os dois lados).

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
| `phone.message.inbound` | `{ from_citizenid, from_number, to_number, text, npwd_message_id? }` — jogador escreveu para um número de NPC |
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
| `phone.send_message` | `{ from_number, to_citizenid, text }` | `{ delivered: bool }` |
| `money.charge_player` | `{ citizenid, account: "bank", amount_cents, reason, idempotency_key }` | `{ charged: bool }` |
| `money.pay_player` | `{ citizenid, account: "bank", amount_cents, reason, idempotency_key }` | `{ paid: bool }` |

Regras:
- A ponte **não decide** nada de negócio: executa, mede e reporta. Ela pode recusar por segurança (modelo inválido, coordenadas fora do mapa, jogador offline).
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

## 3. Saúde

`GET /v1/health` (sem token) → `{ "ok": true, "version": "...", "virtual_time": "..." }`. A ponte checa no start e loga se o motor estiver fora.

## 4. Números de telefone de NPC

O motor atribui a cada NPC contratável um número npwd (`phone_number` em `citizens`). A ponte mantém um mapa número→NPC recebido via `GET /v1/bridge/npc-numbers` (`{ numbers: [{ number, citizen_id, display_name }] }`), atualizado no start e a cada 60 s. Mensagens de jogadores para esses números viram `phone.message.inbound`; respostas chegam como `phone.send_message`.
