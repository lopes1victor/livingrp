# lw_bridge: teste manual no servidor local

Recurso: `resources/[livingworld]/lw_bridge`. Contrato: `docs/CONTRACT.md` (v0).

## 0. Testes automáticos (antes de tudo)

Precisa só do Docker. No Git Bash, na raiz do repositório:

```bash
sh "resources/[livingworld]/lw_bridge/tests/run.sh"
```

Faz `luac -p` (Lua 5.4) em todos os `.lua` do recurso e roda o `busted` em `tests/*_spec.lua`
(fila/backoff, dedupe de comandos, deadline, validação, dinheiro com idempotência, guarda de segurança).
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
| Chave reutilizada | mesma `idempotency_key` com outro `amount_cents` | `rejected` "idempotency_key já usada com outro payload" |
| Saldo insuficiente | cobrar mais que o saldo do banco | `failed` "saldo insuficiente" `{charged:false}`; saldo intacto |
| Centavos quebrados | `amount_cents: 2550` | `rejected` "múltiplo de 100" |
| Jogador offline | `citizenid` de alguém fora do jogo | `rejected` "jogador offline" |
| Deadline | `"deadline_s": -1` no corpo do `/mock/commands` | `failed` "deadline" |
| Não implementado | `{"type":"npc.drive_to","payload":{}}` | `rejected` "não implementado" |
| Tipo desconhecido | `{"type":"server.exec","payload":{}}` | `rejected` "tipo de comando desconhecido" |

## 4. Limpeza

As chaves de idempotência ficam no KVP do recurso (`money:<idempotency_key>`), no banco de KVP do
servidor. Em ambiente de teste podem ficar; não apague em produção (é o que impede cobrança dupla).
Registros `done` mais antigos que `lw_money_kvp_ttl_days` (padrão 30) são apagados por uma limpeza automática
(1 min após o start e depois a cada 6 h). Registros `applying` (estado incerto) nunca são apagados.
