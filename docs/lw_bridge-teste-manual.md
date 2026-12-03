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
| Chave reutilizada | mesma `idempotency_key` com outro `amount_cents` | `rejected` "idempotency_key já usada com outro payload" |
| Saldo insuficiente | cobrar mais que o saldo do banco | `failed` "saldo insuficiente" `{charged:false}`; saldo intacto |
| Centavos quebrados | `amount_cents: 2550` | `rejected` "múltiplo de 100" |
| Jogador offline | `citizenid` de alguém fora do jogo | `rejected` "jogador offline" |
| Deadline | `"deadline_s": -1` no corpo do `/mock/commands` | `failed` "deadline" |
| Não implementado | `{"type":"npc.drive_to","payload":{}}` | `rejected` "não implementado" |
| Tipo desconhecido | `{"type":"server.exec","payload":{}}` | `rejected` "tipo de comando desconhecido" |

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

## 4. Limpeza

As chaves de idempotência ficam no KVP do recurso (`money:<idempotency_key>`), no banco de KVP do
servidor. Em ambiente de teste podem ficar; não apague em produção (é o que impede cobrança dupla).
Registros `done` mais antigos que `lw_money_kvp_ttl_days` (padrão 30) são apagados por uma limpeza automática
(1 min após o start e depois a cada 6 h). Registros `applying` (estado incerto) nunca são apagados.
Os registros de dedupe do celular (`phone:send:<id do comando>`) são apagados pela própria ponte
depois de `lw_phone_dedupe_ttl_days` (padrão 7 dias): limpeza 1 min após o start e depois a cada 6 h.
Registros malformados não são apagados (só logados), para nunca reabrir um reenvio.
