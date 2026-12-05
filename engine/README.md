# Living World Engine

Motor do Living World (Node 24 + TypeScript ESM, Fastify, zod, pino, `pg`). Guarda o estado
persistente do mundo no PostgreSQL e expõe a API da ponte FiveM (`docs/CONTRACT.md`).

## Subir dependências

Na raiz do repositório:

```bash
docker compose up -d --wait   # postgres:16 em 127.0.0.1:55432, redis:7 em 127.0.0.1:56379
```

## Configurar

```bash
cd engine
cp .env.example .env          # .env não é versionado; troque LW_BRIDGE_TOKEN
npm ci
```

Variáveis (validadas por zod em `src/config.ts`): `LW_DATABASE_URL`, `LW_REDIS_URL`,
`LW_BRIDGE_TOKEN` (≥ 32 caracteres), `LW_ADMIN_TOKEN` (opcional; liga o painel; ≥ 32 caracteres e
diferente do token da ponte), `LW_HOST` (127.0.0.1), `LW_PORT` (4100),
`LW_TIME_SCALE` (1), `LW_TICK_FAST_S`/`LW_TICK_MEDIUM_S`/`LW_TICK_SLOW_S`/`LW_TICK_DEMOGRAPHIC_S`
(60/900/3600/86400 s virtuais), `LW_CLOCK_CHECKPOINT_MS` (1000), `LW_COMMAND_GRACE_S` (60),
`LW_COMMAND_EXEC_TIMEOUTS` (JSON `{"tipo": s}`), `LW_MONEY_RETENTION_DAYS` (29), `LW_AI_STALE_RESERVATION_S` (900),
`LW_AGENT_WORKER_POLL_MS` (1000), `LW_AGENT_WORKER_CONCURRENCY` (4), `LW_AGENT_INBOUND_MAX_AGE_S`
(3600), `LW_AGENT_TURN_TIMEOUT_MS` (20000), `LW_AGENT_MEMORY_TOKENS` (200; 0 = sem memórias no contexto do agente), `LW_AGENT_BRIEF_CHARS` (600; 0 = sem resumo do mundo), `LW_LOG_LEVEL` (info). Variáveis já definidas no ambiente têm
precedência sobre o `.env`.

Relações, atos sociais e carma (ADR 0010; validadas em `src/domain/relations/config.ts`):
`LW_REL_ENABLED` (true), `LW_REL_TEMPERAMENT_VERSION` (1), meias-vidas `LW_REL_ANGER_HALFLIFE_H` (12),
`LW_REL_GRUDGE_HALFLIFE_D` (30), `LW_REL_AFFECTION_HALFLIFE_D` (60), `LW_REL_TRUST_HALFLIFE_D` (90),
`LW_REL_ACT_WINDOW_H` (24), `LW_REL_REPEAT_FACTOR_POS`/`_NEG` (0,5/0,7), `LW_REL_POSITIVE_CAP` (10),
`LW_REL_MAX_PAIRS_PER_SUBJECT` (200), `LW_REL_PRUNE_AFTER_D` (180), `LW_REL_PRUNE_EPSILON` (2),
`LW_REL_CONFIRM_WINDOW_MSGS` (1), `LW_REL_UPSET_DECLINE` (true), `LW_PRESSURE_ARREST_MAX_PER_DAY` (3),
`LW_KARMA_HALFLIFE_D` (365), `LW_REL_WORKER_POLL_MS` (5000), `LW_REL_CONFIRM_WINDOW_H` (24),
reputação conhecida `LW_REP_HALFLIFE_D` (120), `LW_REP_MEMORY_SCALE` (10), `LW_REP_PAIR_WEIGHT` (0,6) e
prazo padrão de compromisso `LW_COMMITMENT_DEFAULT_DEADLINE_H` (72).

Agressão autônoma de NPC (ADR 0013, fatia AGR-02; validadas em `src/domain/aggression/config.ts`;
**desligada por padrão**): `LW_AGR_ENABLED` (false), `LW_AGR_MAX_STEP` (3), `LW_AGR_TRIGGER_RADIUS_M`/
`_WITNESS_RADIUS_M`/`_POLICE_RADIUS_M` (15/30/80), `LW_AGR_ENCOUNTER_CHECK_S` (30), `LW_AGR_STEP_DWELL_S`
(8), `LW_AGR_HYSTERESIS` (10), `LW_AGR_FALL_HP`/`_BRAWL_STOP_MARGIN_HP` (100/30), `LW_AGR_NPC_COOLDOWN_H`/
`_PAIR_COOLDOWN_H`/`_PAIR_COOLDOWN_VERBAL_H` (24/72/2), `LW_AGR_MAX_SCENES_PER_DAY`/`_MAX_VS_PLAYER_PER_DAY`
(2/1), `LW_AGR_MIN_REAL_GAP_MIN` (20), `LW_AGR_LETHAL_P`/`_LETHAL_MAX_PER_WEEK` (0,03/1), `LW_AGR_FIREARM_P`
(0,02), `LW_AGR_GRACE_MIN` (30), `LW_AGR_SCENE_MAX_S` (90) e `LW_BRIDGE_CONTRACT_VERSION` (0.2; a cena só
nasce com a v0.7 e um emissor do `npc.confront`, que chegam na AGR-03).

## Rodar

```bash
npm run migrate   # aplica engine/migrations/NNNN_*.sql pendentes (reexecutável)
npm run seed      # Carlos + família Ramos e população do MVP (idempotente; rode depois do migrate)
npm run seed -- --gov   # idem + governo do estado (ADR 0011); automático com LW_GOV_ENABLED=true
npm run dev       # tsx watch
# ou
npm run build && npm start
```

- `GET /v1/health` — público: `{ ok, version, virtual_time }`.
- `/v1/bridge/*` — exige `Authorization: Bearer $LW_BRIDGE_TOKEN` (401 sem token).
  - `GET /v1/bridge/ping` e `GET /v1/bridge/npc-numbers` (CONTRACT §4).
  - `POST /v1/bridge/events` — ingestão idempotente (contrato §1).
  - `GET /v1/bridge/commands?after=&wait=` — long-poll (contrato §2).
  - `POST /v1/bridge/commands/{id}/result` — resultado idempotente (200 / 409; resultado tardio
    sobre final incerto → 200 `reconciled`).
- `/admin` e `/v1/admin/*` — painel admin (F1-15), só com `LW_ADMIN_TOKEN` definido (senão 404).
  A página em `/admin` (arquivos em `engine/admin/`) não traz dado nenhum: pede o token e o
  operador, e toda leitura e ação vai à API com `Authorization: Bearer $LW_ADMIN_TOKEN`.
  Leitura: cidadãos (posição, status, emprego, veículo), contas e extratos, `money_requests`
  (os `uncertain` primeiro) e, pelo gancho `extensions` (`src/http/admin/world-listings.ts`),
  eventos do mundo, tarefas e comandos da ponte (`GET /v1/admin/events|tasks|commands`; só `limit`,
  1..200, dos mais recentes; parâmetro desconhecido como `offset` dá 400).
  **Privacidade** (`src/http/admin/privacy.ts`): eventos, comandos (payload, resultado e
  conciliação) e tarefas mostram só os campos da lista de PERMITIDOS de cada tipo; o resto (texto,
  telefone, nome do personagem, `reason`, campo novo como transcrição de voz, tipo desconhecido)
  vem mascarado. `detail` aparece só se for código da lista fechada `KNOWN_DETAIL_CODES` (com
  sufixo conhecido); `test/admin-privacy.test.ts` exige uma decisão para todo campo do contrato.
  De JOGADOR, a lista e a ficha mascaram nome, telefone, nascimento, posição, emprego, domicílio e
  histórico de posição; os pedidos de dinheiro mascaram `citizenid` e `reason`, e o extrato, a
  descrição das liquidações. A busca `q` casa jogador só por id ou citizenid exatos (nome e
  telefone só de NPC) e jogadores são ordenados por id, para a busca e a ordem não servirem de
  oráculo. Revelar é sempre `POST` com `operator` e `note` no corpo (a nota não vai para URL
  nem log de acesso), gravado em `admin_actions`: `POST /v1/admin/events|tasks|commands/reveal`
  (`world.reveal`), `POST /v1/admin/citizens/:id/reveal` (`citizen.reveal`),
  `POST /v1/admin/citizens/search/reveal` (busca por nome/telefone de jogador, `citizen.search`) e
  `POST /v1/admin/money-requests/:id/reveal` (`money_request.reveal`). Ações, sempre com nota e causa `admin:<operador>`:
  conciliar um pedido `uncertain` (`POST /v1/admin/money-requests/:id/resolve`) e corrigir a
  posição de um NPC (`POST /v1/admin/citizens/:id/position`, salto direto com `directJump`
  autorizado pelo operador). As duas são idempotentes e gravam operador, causa e nota em
  `admin_actions` (só inserção), inclusive as repetições; a correção de posição grava a linha
  na mesma transação da mudança.
  Freio por IP, com o token conferido primeiro: token errado ou ausente conta só como falha e,
  depois de 10, recebe 429 com `retry-after` até o fim do minuto; o limite de 300 requisições
  por minuto vale só para requisições com o token certo. Tentativas erradas, quantas forem, não
  trancam o operador.
  **Papel do banco em produção:** o "só inserção" de `admin_actions` (e das outras tabelas
  append-only) é feito por trigger, e o dono da tabela pode desligar trigger ou forjar linhas.
  Rode o motor com um papel que **não** seja dono das tabelas (nem superusuário), com só
  `INSERT`/`SELECT` em `admin_actions`; as migrações rodam com o papel dono, à parte.
  **Não publique `/admin` nem `/v1/admin/*` na internet.** O motor escuta em `127.0.0.1`; para
  usar de outra máquina, prefira um túnel SSH. Se precisar mesmo expor, só atrás de um proxy
  reverso com TLS e limite por cliente no próprio proxy (atrás dele todos chegam ao motor com o
  IP do proxy, e o freio por IP deixa de separar clientes). Gere `LW_ADMIN_TOKEN` aleatório e
  troque-o se vazar.

## Eventos, comandos e relógio (B1)

- **Eventos** (`src/events/`): cada evento é validado (zod, `src/bridge/contract.ts`) e gravado em
  `world_events` com `ON CONFLICT (id) DO NOTHING`; se for novo, os handlers de domínio
  registrados em `EventHandlerRegistry` rodam **na mesma transação**. Falha inesperada → 503 e a
  ponte reenvia (o que já entrou volta como `duplicates`). Handlers com `{ replay: true }`
  também rodam em `replayEvents`; os demais (efeito externo) nunca são re-executados.
- **Comandos** (`src/commands/`): `enqueueCommand(client, …)` valida o payload e grava em
  `bridge_commands` na transação de quem decidiu. O `seq` é alocado sob advisory lock até o
  COMMIT (ordem de seq = ordem de commit; o long-poll nunca pula comando) e um trigger dispara
  `NOTIFY lw_bridge_commands`, que acorda o long-poll (LISTEN numa conexão dedicada). Resultado
  repetido compara só `status`+`data`. **Deadline = prazo para começar**: o long-poll grava a
  entrega (`delivered_at`, `delivery_count`); só comando nunca entregue expira como
  `failed`/`deadline` (após deadline + `LW_COMMAND_GRACE_S`). Entregue e sem resultado tem teto
  de execução (`timeout_s` do payload, senão padrão por tipo / `LW_COMMAND_EXEC_TIMEOUTS`) e
  termina `failed`/`execution_timeout` com `data.uncertain = true`; um resultado da ponte que
  chegue depois de um final incerto é gravado em `reconciliation` (200) e chama `onResult` com
  `reconciliation: true`. Handler de resultado que lança erro roda isolado num SAVEPOINT: o
  resultado fica gravado, o erro vai para `handler_error` (alerta; `POST /result` responde 200 com
  `warning`) e a varredura de prazos segue para os próximos comandos; um comando cuja finalização
  falha `MAX_FINALIZE_FAILURES` vezes vira `failed`/`handler_error` incerto. Resultados `money.*`
  vão para o ledger (`src/commands/money-results.ts`); `player_offline` é reentregue com a mesma
  chave após espera de 5 s, 30 s e 120 s (`not_before`). Dinheiro: entregue até a retenção mesmo com deadline vencido; nunca
  entregue e mais velho que isso → `failed`/`money_retention` incerto.
  **Enfileire sempre no fim da transação** (o INSERT segura o lock de seq até o COMMIT); em
  handlers de evento/tick use `ctx.enqueueCommand`, que adia o INSERT para o fim.
  `withTransaction` refaz a transação em deadlock/serialização (40P01/40001).
  `classifyResult` dá a leitura de negócio (`uncertain` = conciliar; `retryable` = `player_offline`).
  `DELETE`/`TRUNCATE` em `bridge_commands` são bloqueados; o banco também exige tipo do contrato
  e payload objeto.
- **Relógio** (`src/clock/`): `VirtualClock` (monotônico, escala `LW_TIME_SCALE`) persiste em
  `world_clock` por checkpoint; ao religar retoma do maior instante já gravado, sem contar o tempo
  desligado. **Toda gravação de hora virtual usa `clock.stamp(client)`** dentro da própria
  transação: o carimbo avança `world_clock` junto com o dado, então a retomada nunca fica antes
  de nada gravado. A migração 0006 repete a regra por trigger (`lw_world_clock_advance`) em
  `world_events`, `ledger_transactions`, `money_requests`, `memories` e `tasks`; **tabela nova com
  hora virtual precisa do mesmo trigger**. O health só lê: devolve o maior entre o relógio e o último checkpoint.
  `TickScheduler` roda os ticks `fast/medium/slow/demographic` exatamente uma vez por
  número (`world_ticks`, mesma transação dos handlers de `TickRegistry`; linhas semeadas pela
  migração). Um `pg_try_advisory_lock` numa conexão dedicada (`PgLeaderLock`) elege o agendador
  **por mundo/banco**; o checkpoint do relógio não depende da eleição.
- **Redis**: conexão aberta em segundo plano (`src/runtime.ts`), fora do caminho crítico: o motor
  sobe e mantém relógio, ticks, eventos e comandos com o Redis fora do ar.
- **Ordem de locks (única em todo o motor): 1) linha de `world_clock` → 2) advisory lock do
  `seq` de `bridge_commands`.** Quem grava hora virtual carimba com `clock.peek` (sem lock) e,
  no FIM da transação, persiste o relógio com `clock.stamp(client, t)` **antes** de enfileirar
  comandos; o tick faz o checkpoint antes dos comandos. O trigger de `seq` (0002) trava a linha
  do relógio antes do advisory, então até um INSERT de comando "solto" segue a ordem. Os triggers
  da 0006 são `DEFERRED` (rodam no COMMIT), e a linha do relógio fica travada só no fim da
  transação. Evento duplicado não toca no relógio. Teste de carga: `test/lock-order.test.ts`
  (6 emissores + ticks enfileirando comandos, 0 deadlocks).
- **Snapshot/replay** (`src/events/snapshot.ts`): projeções puras `(estado, evento) → estado`
  sobre `world_events` em ordem de `ingest_seq`, com snapshots em `world_snapshots`. Exemplo:
  `presenceProjection` (jogadores online e posição).

## Observabilidade (D2, F1-14)

- **Logs estruturados** (pino, JSON). Os caminhos principais logam com os mesmos nomes de campo
  (`src/observability/log-fields.ts`): `caused_by` sempre e, quando houver, `event_id`,
  `command_id`, `task_id`, `citizen_id` (e `citizenid` do jogador). Buscar um id junta a
  história: `evento aceito` → `agente: decisão` → `tarefas: plano gravado`/`transição` →
  `comando enfileirado` → `comando reentregue à ponte` → `comando finalizado`. Ticks logam
  `tick atrasado` (warn) quando o atraso passa do próprio intervalo, e `tick executado` em debug
  com `duration_ms`/`lag_ms`. Payload, texto de mensagem, telefone e nome **não** vão para o log.
- **Métricas**: `GET /v1/admin/metrics?window_s=3600&virtual_days=7`, com o token do painel admin
  (`LW_ADMIN_TOKEN`). JSON com eventos/s, comandos pendentes e em voo por tipo, resultados por
  status/código de detail, ticks (último feito, no banco; duração e atraso, na memória do
  processo líder), tarefas por tipo/status, falhas físicas (detail de comando, estados de entidade,
  motivo de tarefa, taxa de stuck do `npc.drive_to`), pedidos de dinheiro abertos/`uncertain`,
  erros do ledger, uso do orçamento de IA e **custo por NPC por dia virtual** (documento §15, de
  `ai_usage.virtual_day`). `detail` e motivo de falha só aparecem se forem código da lista fechada
  (`KNOWN_DETAIL_CODES` do painel + motivos de tarefa, `src/observability/codes.ts`); o resto vira
  `other`, nos logs e no `/metrics`. Evento recusado loga só o id se for UUID e a classe do motivo
  (`invalid_envelope`/`unknown_type`/`invalid_payload`), nunca o valor recusado. A resposta fica 5 s
  em cache por parâmetros (LRU de 50 entradas); a migração 0018 indexa as janelas de tempo (BRIN em
  `world_events.received_at`). **Produção:** a 0018 usa `CREATE INDEX` comum (o runner aplica cada
  migração numa transação, e `CONCURRENTLY` não roda em transação): durante a criação as escritas em
  `world_events`/`bridge_commands` esperam. O BRIN leva segundos com milhões de linhas; num banco
  muito grande, crie os três índices antes com `CREATE INDEX CONCURRENTLY IF NOT EXISTS` (mesmos
  nomes) e a migração vira no-op. Sem Prometheus por ora.
- **Replay de conferência**: `npm run replay -- --from <ISO> --to <ISO> [--keep] [--source <url>]`
  ou `--from-seq <n> --to-seq <n>` (faixa exata de `ingest_seq`). A janela por hora usa
  `received_at` (início da transação de ingestão): numa transação longa, um evento na borda pode
  cair do lado errado; para janela exata, use as faixas de seq.
  Cria uma base descartável `lw_replay_*` no mesmo servidor, copia `world_events` até o fim da janela,
  roda `replayEvents` na janela e compara as projeções (`REPLAY_PROJECTIONS`) da réplica com as
  da origem, e o último snapshot salvo com o cálculo do zero. Imprime JSON (só caminhos das
  diferenças, nunca valores) e sai com 1 se algo divergir. A origem só é lida; a base (que tem
  cópia de dados de jogador) é apagada no fim, também em Ctrl+C/SIGTERM. Se um encerramento à força
  deixar alguma, `npm run replay -- --cleanup [--older-than-min 60]` apaga as antigas. Cuidado com
  `--older-than-min 0` num servidor compartilhado: apaga também o replay **em andamento** de outra
  pessoa (a idade vem do `COMMENT ON DATABASE` de cada base). Handlers `{ replay: true }` são registrados em `registerReplayableHandlers`
  (`src/events/replay-check.ts`), a mesma função que o runtime chama.
- **Simulação da economia** (calibração F4-01): `npm run econ:sim -- [--weeks 8] [--gov] [--json] [--keep]`
  cria uma base descartável `lw_econsim_*` no servidor de `LW_DATABASE_URL`, roda o seed padrão (o mesmo
  de `npm run seed`, `src/seed/world.ts`), fecha as semanas com a configuração `LW_ECON_*` do ambiente
  e imprime por semana a fração endividada, a renda mínima, a distribuição do saldo, E1–E5 (E6 com
  `--gov`) e os alertas. Sai com 1 se a meta falhar. Detalhes em `docs/economia-calibracao.md`.
- **Orçamento de IA no runtime**: `startEngine` cria o `PgAiBudget` (tetos e preços do env, ver
  `.env.example`), loga os usos sem teto efetivo e fecha reservas órfãs mais velhas que
  `LW_AI_STALE_RESERVATION_S` no tick lento (`ai_budget:expire_stale`). `engine.aiBudget` é a
  instância para quem chamar a IA.

## Testar

Com o docker-compose no ar:

```bash
npm run lint      # tsc --noEmit
npm test          # vitest
```

Cada arquivo de teste cria um banco `lw_test_*` próprio no Postgres do compose, aplica as
migrações do zero e o remove no fim. Outra instância pode ser usada com `LW_TEST_DATABASE_URL`.
O Redis dos testes pode ser trocado com `LW_TEST_REDIS_URL`.

A suíte roda em duas fases (`vitest.config.ts`), para não estourar prazo quando várias suítes
dividem o mesmo Postgres:

1. `rapidos` + `migracoes`, em paralelo (`LW_TEST_MAX_WORKERS`, padrão 4). `migracoes` são os
   arquivos que aplicam/reaplicam migrações dentro do teste (prazo de 90 s).
2. `mundo`, depois da fase 1: testes de mundo inteiro (população de 1.000, motor completo em
   HTTP, CLIs como processo filho, replay), no máximo 3 arquivos por vez, prazo de 180 s.

`LW_TEST_HEAVY` escolhe as fases: `on` (padrão), `off` (só a fase 1, para o ciclo rápido de
desenvolvimento) ou `only` (só a fase 2). No PowerShell: `$env:LW_TEST_HEAVY='off'; npm test`.

Testes que montam o mesmo mundo várias vezes usam `createTestDatabaseFrom` (`test/helpers/db.ts`):
migrações e seed rodam uma vez por execução num banco-modelo (`lw_test_tpl_*`) e cada teste
ganha uma cópia (`CREATE DATABASE ... TEMPLATE`). Os modelos são apagados no fim da execução.

Modelos e clones guardam a hora de criação em `COMMENT ON DATABASE` (`lw_test criado em <ISO>`).
Se uma execução for interrompida, o `globalSetup` da próxima apaga os `lw_test_*` (modelos e
clones) de outras execuções com mais de 30 minutos e sem conexão. Se o modelo ainda tiver conexão
na hora da cópia, o erro lista os processos (`pg_stat_activity`) que o seguram.

`LW_TEST_MAX_WORKERS` aceita um inteiro de 1 a 32; outro valor interrompe a suíte com erro.

`LW_TEST_EXCLUDE` tira arquivos de todos os projetos (globs de `test/` separados por vírgula; o
`--exclude` da CLI não chega aos projetos). O CI (`.github/workflows/engine.yml`) usa isso para deixar
de fora os testes que medem tempo de parede, como `test/activity-perf.test.ts`.

Os prazos ficam no projeto (`test/helpers/suite-groups.ts`). Um `vi.setConfig` no arquivo
substitui o prazo do projeto; `test/suite-config.test.ts` falha se um arquivo baixar o prazo do
seu grupo, e todo padrão das listas de grupos precisa achar arquivos.

## Ponta a ponta sem FXServer (`test/e2e/`)

`FakeBridge` (`test/e2e/fake-bridge.ts`) simula a `lw_bridge` falando o `docs/CONTRACT.md` por HTTP
de verdade contra o motor completo (`startEngine`) num banco descartável (`test/e2e/harness.ts`):

- emite `player.loaded`, `player.position`, `phone.message.inbound` e `npc.entity.state` (com `state_seq`);
- consome comandos por long-poll e responde por **roteiro** (`bridge.script(tipo, fn)`): ok, `failed`
  (com `uncertain`), `rejected player_offline`, atraso, sem resposta, resultado repetido ou divergente;
- reproduz as garantias da ponte real: dedupe por id (journal que sobrevive a `restart()`), carteira
  Qbox falsa idempotente por `idempotency_key`, `after=0` depois de reiniciar, `restart({ crash: true })`
  → `failed bridge_restart` na reentrega;
- valida cada comando com as **regras da ponte real** (`test/e2e/bridge-rules.ts`: mesmos `detail`), aplica o `deadline` (com `lw_deadline_grace_s`) e, no crash, responde como os journals da ponte (dinheiro: `failed` + `uncertain`);
- `world.stopEngine()`/`startAgain()` derrubam e religam o motor na mesma porta e no mesmo banco;
- `installNpcAutopilot(bridge)`: roteiros físicos plausíveis para `npc.*` (gancho para os cenários do Carlos, C3).

```bash
npx vitest run test/e2e   # com o docker-compose no ar
```

## Migrações

- Arquivos `migrations/NNNN_nome.sql`, aplicados em ordem; cada um numa transação junto com
  seu registro em `schema_migrations` (versão, nome, checksum SHA-256).
- Um advisory lock impede dois processos migrando ao mesmo tempo.
- **Nunca edite uma migração já aplicada**: o runner recusa checksum diferente. Crie outra.
- A 0002 pode ser aplicada depois da 0003/0004 (ordem de merge). Ela cria CHECKs em
  `bridge_commands` (tipo do contrato e payload objeto): num banco de dev com linhas fora do
  padrão nessa tabela a migração falha — recrie o banco (`DROP/CREATE DATABASE` dentro do
  container, nunca `docker compose down -v`) ou corrija as linhas antes.

## Invariantes garantidos pelo banco

- Ledger: soma zero, ≥ 2 lançamentos e moeda única por transação (checado no COMMIT);
  lançamentos só na mesma transação SQL que criou o cabeçalho (transação contábil fechada
  não aceita nada novo); só acréscimo (UPDATE/DELETE/TRUNCATE bloqueados); moeda e titular
  de conta com lançamentos não mudam.
- `bridge_commands`: conteúdo imutável; resultado final não pode ser reescrito.
- No máximo uma tarefa de deslocamento ativa por cidadão.

**Produção:** essas proteções são triggers; o dono das tabelas pode desabilitá-las
(`ALTER TABLE ... DISABLE TRIGGER`). Em produção o motor deve conectar com um papel de
aplicação **sem ownership** (só DML), e as migrações com o papel dono. Em dev o compose usa
um único usuário.

O `postinstall` do esbuild (dependência de tsx/vitest) está negado em `allowScripts`: o
binário vem do pacote opcional da plataforma e o script não é necessário.

## Cidadãos (domínio)

- Código em `src/domain/citizens/`: formatos zod (`schemas.ts`: `logical_position`, agenda
  semanal, traços, `caused_by`), números de NPC (`phone.ts`) e repositório/serviço
  (`repository.ts`).
- Mudança de posição só por `moveCitizen`: um lugar por vez, causa obrigatória, sem
  teletransporte lógico (sair de um lugar exige `in_transit`; trajeto termina só no destino
  declarado ou em `coords` como interrupção; `coords → at_place` só a até 150 m). Veículo do
  trajeto: travado, só do dono, utilizável, fora de outro deslocamento e no mesmo lugar do
  cidadão; acompanha o cidadão na partida e na chegada/interrupção.
  **C3/C4 devem sempre passar `expectedFrom`** (controle otimista).
- **Salto direto** (ignorar as regras acima) só com `directJump: { authorizedBy, logger }`
  **e** causa `admin:`/`seed:`; o prefixo sozinho não dá privilégio. Cada uso gera log `warn`
  com quem autorizou. Quem pode usar: seed, CLI/painel admin (D3) e correções feitas por
  pessoas; nunca código que age a partir de intenção do agente ou de evento da ponte.
- Morte: `markCitizenDead` (grava `status_caused_by` e `citizen_status_log`). Em trânsito exige
  `finalPosition` (coords ou o destino declarado); o banco recusa cidadão não vivo em
  `in_transit` (CHECK `citizens_not_in_transit_unless_alive`). **Nota para C6:** morte e
  chegada podem disputar o mesmo cidadão; quem reporta a morte passa `expectedFrom` e, em
  `position_conflict`, relê o cidadão e repete com a posição nova.
- No banco, toda mudança de `logical_position` (cidadão/veículo) e de `status` (cidadão)
  precisa da causa daquela mudança, definida na **mesma transação**:
  `SELECT lw_set_cause('position_cause' | 'status_cause', '<tipo>:<id>')`. O trigger recusa
  causa ausente ou definida em outra transação (guarda o id da transação; uma causa de sessão
  "pendurada" não é herdada), consome a causa (vale uma mudança só), carimba a hora e grava
  `citizen_position_log` / `vehicle_position_log` / `citizen_status_log`. Inclui "ressuscitar"
  (`status = 'alive'`). CHECK valida a forma mínima da posição (`at_place` exige `place_id`
  etc.). Quando o cidadão sai de um `in_transit` com veículo por qualquer caminho, o trigger
  `citizens_vehicle_follow` deixa o veículo (se ainda estava nesse trajeto) onde o cidadão
  ficou, com a mesma causa.
- **Ordem de travas: cidadão → veículo.** O serviço e o trigger `citizens_vehicle_follow`
  travam nessa ordem; qualquer escrita fora do serviço que toque os dois (ex.: guincho que
  também mexe no motorista) deve seguir a mesma ordem, ou pode dar deadlock (`40P01`).
- Números npwd de NPC: `^5550\d{6}$` (ex.: `5550100001`), fora da faixa que o qbx_core gera
  para jogadores. CHECK `citizens_npc_phone_format`.
- Seed: `src/seed/carlos.ts` (UUIDs fixos, `ON CONFLICT DO NOTHING`; lugares com a origem das
  coordenadas em `places.source`).

## Agente (ADR 0004, F2-04 parte 1)

`src/domain/agent/` é um módulo **puro**: não acessa banco, HTTP do motor nem a ponte.

- `intent.ts` — schema `Intent`/`ParsedTurn` (zod), igual ao ADR.
- `parser/rules/` — `RuleBasedIntentParser` (padrão; normalização pt-BR e tabela de padrões).
- `parser/llm/` — `LlmIntentParser` opcional (structured outputs do `@anthropic-ai/sdk`), wire
  schema achatado, prompt, circuit breaker e leitura do env. Recai nas regras em qualquer falha.
- `validate/` — `validate()` (regras R01–R15 sobre um snapshot tipado), `GistGuard`, ETA.
- `reply/` — templates pt-BR, `ReplyGuard` e avisos a terceiros por `NotifyTopic`;
  `reply/llm/` — `LlmReplyComposer` opcional (ADR 0004 §6), ligado por `LW_LLM_REPLY_ENABLED`.
- `budget/` — interface `AiBudget` e `InMemoryAiBudget` (a versão persistente vem com as tarefas).

O LLM fica desligado por padrão (`LW_LLM_ENABLED=false`). Para ligar, defina `LW_LLM_MODEL`
(sem padrão no código), um teto global efetivo (preços > 0 com `LW_AI_MONTHLY_BUDGET_USD` > 0, ou
`LW_AI_MONTHLY_TOKENS` > 0) e `ANTHROPIC_API_KEY` no ambiente; sem isso o motor loga e usa só
regras. Os testes do agente não usam rede nem chave: o cliente é falso e o teste
`test/arch/no-llm-side-effects.test.ts` (ARC-01) garante que nenhum módulo que importa o SDK
alcança `pg`, banco, ledger, ponte ou HTTP. A única exceção são as raízes de composição
(`runtime.ts`, `main.ts`), que alcançam o SDK só pela `parser/factory.ts` para injetar o parser.

### Resposta pelo LLM (ADR 0004 §6, opcional)

Com `LW_LLM_REPLY_ENABLED=true` (padrão `false`) e o LLM ligado com teto global, a resposta
deixa de ser só o template: o `LlmReplyComposer` põe em palavras a decisão já gravada, com o
mesmo cliente, modelo e orçamento do parser (`purpose = 'reply'`). Ele recebe a persona do NPC
(nome, idade, ocupação, jeito, família da casa), como o NPC conhece quem escreveu (família,
patrão, alguém que já escreveu ou desconhecido; nunca pelo que o contato diz de si), o tom do par
(ADR 0010), as últimas trocas do par pelo tempo virtual e a mensagem original delimitada, só como
tom (sem os sinais `<` e `>`). A saída é `{ text, stance }` (até 280 caracteres; `stance` ∈
`coming`/`not_coming`/`neutral`). O stance é conferido contra a decisão e o plano: sem ida real
(tarefa de movimento, ou corrida em andamento relatada) nunca `coming`; aceite com movimento nunca
`not_coming`. Depois, o `ReplyGuard` (números, em algarismos ou por extenso, só de
`reply_facts`; sem aceite, inclusive coloquial, em recusa, pergunta, conversa ou contraproposta;
sem recusa em aceite; tamanho; sem URL nem marcação) e o `ImmersionGuard`. Guarda reprovada, timeout, erro ou orçamento esgotado:
template, com o motivo em `agent_decisions.reply_target.composed` e as contagens
`reply_compose_total` e `reply_guard_rejections_total` em `/v1/admin/metrics`.

A chamada acontece fora de transação, antes da 2ª transação (`decision:<id>:reply`). Antes de
chamar, a decisão é reivindicada (`reply_target.composing_at`, com expiração acima do prazo do
LLM): outra raia, a varredura de respostas pendentes ou outra instância não chamam o LLM de novo
nem enviam o template por cima. A varredura roda as respostas pendentes na raia do NPC, sem
esperar o LLM. O texto fica gravado em `reply_target.composed`: o reprocesso o reaproveita. Pergunta meta, pergunta de confirmação social e limite de mensagens ficam sempre no
template. O texto nunca altera estado. Desligado, nada muda.

### Worker de turno (ADR 0004 §4.1/§4.5, PER-04)

- A ingestão só grava o `phone.message.inbound` e, depois do COMMIT (`ctx.afterCommit`), acorda o
  `AgentTurnWorker` (`src/agent/TurnWorker.ts`). O turno roda fora da transação do evento.
- Fila reconstruível: mensagem sem `agent_decisions` e sem marcador (`agent.inbound_ignored`,
  `agent.turn_failed`), recebida há menos de `LW_AGENT_INBOUND_MAX_AGE_S`. Nada fica só em
  memória; a varredura periódica (`LW_AGENT_WORKER_POLL_MS`) cobre reinícios e outras instâncias.
  Mais velha que a janela: marcador `inbound_stale`, sem resposta.
- `AgentService.processInbound`: preparo (transação curta, contexto só do NPC) → parse fora de
  transação (LLM sob o orçamento; falhou, recai nas regras com `fallback_reason` `timeout`,
  `schema_invalid` ou `api_error`; com o LLM ligado o prazo é elevado acima de
  `LW_LLM_TIMEOUT_MS × (1 + LW_LLM_MAX_RETRIES)`) →
  decisão numa transação (lock do evento → lock do NPC → relógio → seq) → resposta numa 2ª
  transação, `phone.send_message` com chave `decision:<id>:reply` e `agent_decisions.replied_at`.
- Reinício entre a decisão e a resposta: o worker recompõe a resposta da decisão gravada
  (`agent_decisions.decision`, `reply_target`), sem reparsear.
- Ordem por cidadão: grupos por número do NPC em série, na ordem de `ingest_seq`; dentro do lock
  do NPC, mensagem anterior ainda pendente adia a posterior (`deferred`). NPCs diferentes rodam
  em paralelo até `LW_AGENT_WORKER_CONCURRENCY`. Erro transitório deixa o evento na fila (backoff).
- Erro não transitório em qualquer fase do turno (contexto, parse, decisão) vira
  `agent.turn_failed` com resposta neutra: a fila do NPC nunca trava.
- Destinatário validado e normalizado contra o contrato de `phone.send_message` (número só com
  dígitos, citizenid alfanumérico) antes de criar tarefa; inválido ⇒ `agent.inbound_ignored`
  (`reply_target_invalid`), sem tarefa nem comando. Erro permanente ao enfileirar a resposta
  (`InvalidCommandError`/`ZodError`) ⇒ `agent.reply_failed` + `replied_at` preenchido (desfecho
  final). Erro de rede ou de conexão (SQLSTATE transitório ou sem SQLSTATE, como "Connection
  terminated", `ECONNRESET`) é transitório: a resposta fica pendente e o worker repete.
- Mensagens velhas demais são marcadas na partida e a cada 60 s, com `pg_try_advisory_xact_lock`
  no lock do evento (4101): evento com turno numa transação, ou em andamento nesta instância, fica
  para a próxima varredura.
- Limitações conhecidas entre instâncias: (1) duas instâncias podem chamar o LLM para o mesmo
  evento (o lock do evento só vale dentro de cada transação; só uma decisão é gravada, a outra é
  descartada como `duplicate`, mas o custo da chamada fica); (2) a ordem das RESPOSTAS de duas
  mensagens seguidas do mesmo NPC pode inverter entre instâncias (as decisões saem na ordem, a 2ª
  transação de cada uma corre em paralelo).

## Memória e contexto do agente (ADR 0004 §4.2 e §9, F2-03)

- Migração `0011_memoria.sql`: delta sobre `memories` (tipo, sujeito/predicado, confiança,
  arquivamento, substituição, vocabulário de `source`, idempotência por
  `(citizen_id, caused_by, kind, predicate, subject_ref)`).
- `src/domain/memory/`: `writeMemory` (sempre com fonte e causa; reprocessar não duplica; fato
  novo substitui o anterior do mesmo sujeito+predicado), `PgMemoryRetriever` e
  `PgSelfStateReader` fixados no NPC, `summarizeMemories` (resumo por template que arquiva sem
  apagar).
- `src/domain/agent/perception/`: `ContextAssembler` puro (só memórias do próprio NPC e com
  fonte, residência privada, limite de tokens).

## Rotina fora de cena (C4)

- `src/domain/routine/`: handler `routine` no **tick médio** (`registerRoutine`, ligado em
  `runtime.ts`). Para cada NPC vivo com agenda: se o ETA do trajeto passou, chega; depois
  decide o alvo pela agenda (`routineTargetAt`: bloco atual com lugar, ou o próximo bloco com
  lugar durante deslocamento/almoço sem lugar) e, se não estiver lá, parte em `in_transit`.
- ETA = distância em linha reta × 1,3 ÷ velocidade (carro próprio 11 m/s se estiver no mesmo
  lugar e utilizável; senão a pé 1,4 m/s), mínimo 60 s (`DEFAULT_TRAVEL` em `plan.ts`).
- Toda mudança usa `moveCitizenTx` (na transação do tick) com `expectedFrom` e causa
  `tick:medium:<n>`. Reprocessar o mesmo tick não move de novo; erro num cidadão é isolado
  (savepoint) e vira log `error` com `alert: 'routine_citizen_failed'`.
- Não move quem tem tarefa de deslocamento ativa (`accepted`/`en_route`/`arrived`/
  `in_progress`, ADR 0004) nem quem está materializado (último `npc.entity.state` ≠
  `dematerialized`). Ganchos em `RoutineGuards` (`guards.ts`) para C3/C6 trocarem a consulta.

## Emprego jogador ↔ NPC (C5)

- `src/domain/employment/` + migração `0008`. Contratação em **dois turnos**: o NPC propõe
  e o DecisionCommitter (C3) grava a oferta (`createJobOffer`: `job_offers` `pending` com
  valor em centavos, unidade `daily`/`weekly`, expiração em hora virtual e
  `idempotency_key`); o jogador confirma (`confirmJobOffer`), que consome a oferta e cria o
  contrato em `occupations` (empregado do jogador) com o valor **da oferta**. Oferta vencida,
  substituída ou recusada não vira contrato; confirmar de novo devolve o mesmo contrato.
- Quem decide aceitar na confirmação é um `HireDecider` (o Validator do #17 entra aqui);
  regras duras (NPC vivo, disponível, sem contrato) valem sempre.
- **Vários contratantes:** um NPC autônomo pode ter até 3 contratos abertos (um por jogador;
  índice `occupations_one_open_contract_per_pair`); "um deslocamento por vez" evita conflito
  físico (ADR 0004 CON-01). Ao lotar sai de `available_for_hire`; ao sair um, volta.
- Folha (`payroll`, **tick lento**): cada período vencido vira `requestChargePlayer`
  (`salary:<ocupação>:<n>`) + `money.charge_player` pelo enqueue adiado do tick; o dinheiro só
  entra na conta do NPC quando a ponte confirma. Falha → aviso do NPC por mensagem; 2 períodos
  resolvidos seguidos com falha → demissão por regra (`nonpayment`), cobrando antes o devido.
- **Regra do jogador offline:** cobrança que não chega ao jogador (player_offline, reentregas do
  B3 e até 3 envios da folha esgotados) vira falta 3 dias virtuais após o vencimento. Logo, um
  contratante diário offline por ~4–5 dias é demitido por falta de pagamento sem ter recusado; o
  NPC avisa com "não consegui te cobrar" (diferente de "não caiu").
- `endContract` (demissão pelo empregador, pedido do NPC, falta de pagamento, admin): cobra os
  períodos completos vencidos e o parcial pró-rata por dia completo (arredondado para baixo em
  dólares); o NPC perde a renda desse contrato e volta a `available_for_hire`.
- Ordem de travas: NPC → oferta/contrato.

## PICKUP fora de cena (viagem abstrata)

- Ao aceitar um `PICKUP_PLAYER` com o NPC fora de cena, ele parte de onde está (interrompendo
  um trajeto da rotina no ponto interpolado, se houver) em `in_transit` até o ponto de
  embarque, de carro próprio se o carro estiver junto. ETA = distância × fator de rota ÷
  velocidade (`travelSeconds`, o mesmo da rotina), gravado em `tasks.eta_virtual`.
- Tick rápido (`tasks:travel` → `TaskEngine.advanceTravel`): avança a posição lógica ao longo
  do trajeto (`advanceTransitTx`, histórico com causa `task:<id>`; o carro acompanha) ou registra
  a chegada ao embarque. Quando o ponto atual entra em `LW_MATERIALIZE_RADIUS_M` (padrão 300 m)
  do último `player.position` do solicitante — válido por `LW_PLAYER_POSITION_TTL_S` (30 s
  reais); sem posição fresca o NPC não materializa e espera —, sai `npc.materialize` ancorado nesse ponto, com
  `relevant_citizenid`; o `npc.drive_to` vem no materialize ok (encadeamento por resultados do
  #35, um comando físico em voo por cidadão). Fora do raio, segue abstrato; chegou ao embarque
  sem o jogador → "Cheguei em ..., cadê você?" uma vez por tarefa.
- `left_relevance` (materializado, a caminho): conta tentativa, `npc.dematerialize`; o fim do
  episódio (evento `dematerialized` ou resultado ok, o primeiro com `dematerialize_sent`) volta
  à viagem abstrata. Rematerializa só após 120 s (reais E virtuais) e com o jogador a ≤ 0,7 × raio; no
  limite de `LW_TASK_MAX_ATTEMPTS`, `failed(materialize_failed)`.
- Ponte reiniciada (`bridge_restart` no resultado, ou a entidade some por evento): o PICKUP a
  caminho volta à viagem abstrata contando UMA tentativa por queda (o evento e o resultado da
  mesma queda são um episódio só), com a mesma histerese; no limite, `failed(bridge_restart)`.
- **Dono da posição:** com o PICKUP a caminho (viagem abstrata ou episódio físico em andamento),
  só `syncFromPhysicalTx`/`startTravel` gravam posição; a posição final do #37
  (`recordEndPosition`) só age na conclusão/encerramento e também passa pela checagem de salto.
- O tick só regrava a posição interpolada quando o NPC andou ≥ 25 m ou a cada 5 min virtuais.
- Ao desmaterializar, a posição lógica passa a ser a reportada pela ponte (`syncFromPhysicalTx`)
  se for plausível (≤ velocidade do carro × tempo desde o materialize × 1,5 + 250 m); senão,
  alerta `position_jump` (evento `task.position_jump`) e fica a âncora do materialize.
- A rotina (C4) não move quem tem a tarefa ativa (gancho `RoutineGuards`).

### Densidade física por região (F3-08, `src/tasks/density.ts`)

- Teto de NPCs fisicamente materializados por região: `LW_PHYS_MAX_PER_REGION` (padrão 15, faixa
  10–20, documento §5.5). Ocupa vaga quem a tarefa mais recente com situação física marca como
  `materialize_sent`, `materialized` ou `dematerialize_sent` (o pedido em voo já conta; terminal
  encerrada há mais de 24 h não conta), mais os NPCs do ponto de extensão `PhysicalAmbient`
  (ambientação da camada A do ADR 0007, vazio por ora). A região é a do ponto do `npc.materialize`
  (`params.physical_region`, herdada pelos sucessores); o padrão de região por ponto é ilustrativo
  (ao norte de y = 1300 é `sandy_shores`) e trocável (`regionOf`).
- Sem vaga, o pedido **não falha**: fica adiado com `params.materialize_deferred` (código
  `region_density_cap`) e um evento `task.materialize_deferred` no primeiro adiamento. O PICKUP
  segue a viagem abstrata e pede de novo a cada tick rápido no raio; os outros esperam em
  `queued` e o tick rápido (`tasks:density_retry`) reavalia.
- Prioridade: tarefa com jogador, depois `slice_protagonist`, depois o mais perto do jogador
  (empate pelo id). Pedido adiado fresco (reavaliado há ≤ 180 s virtuais) e de prioridade maior
  segura a vez. Sem vaga, o de menor prioridade da extensão que não esteja em tarefa ativa de
  PICKUP/DRIVE_TO recebe o pedido de sair (sempre fora da visão: `npc.dematerialize` `when_hidden`).
  O teto nunca tira NPC de tarefa: um episódio físico em curso (retry, entidade herdada) mantém a vaga.
- Episódio que acaba sem entidade sai da conta na hora: `npc.materialize` que falha de vez grava
  `physical: 'none'`; `npc.dematerialize` que falha numa tarefa encerrada também, com `system_alerts`
  `physical.dematerialize_failed`.
- **O teto do motor manda.** O `lw_npc_max_physical` da ponte é rede de segurança (padrão 30, regra
  `≥ LW_PHYS_MAX_PER_REGION × regiões com jogador`). Um `rejected capacity` da ponte vira adiamento
  (`region_density_cap`, `reason: 'bridge_capacity'`), sem gastar tentativa; pede de novo depois de 15 s reais.
- Índices parciais da contagem e da fila dos adiados: migração 0027.
- Trava: advisory `physical:region:<r>` tomada sem esperar (`pg_try_advisory_xact_lock`); ocupada,
  o pedido fica para o próximo tick. Dois pedidos nunca passam juntos e não há ciclo de travas
  com o tick que percorre vários cidadãos.
- `/v1/admin/metrics` → `physical`: `max_per_region`, `physical_npcs` (por região, do banco),
  `deferred_requests` e `full_since` (do líder). O tick rápido (`tasks:density_watch`) grava um
  `system_alerts` `physical.region_density_full` por episódio quando o teto fica cheio por mais de
  `LW_PHYS_FULL_ALERT_MIN` minutos reais.

## Camadas de atividade A/B/C (ADR 0007, F3-07)

- **Estado**: `citizen_activity` (camada, relevância, `next_a_at`, `next_b_at`), `citizen_activity_log`
  (trocas) e `activity_jobs` (fila). Só NPC **individualizado** tem linha: um trigger em `citizens`
  (`INSERT` e `UPDATE OF population_tier`) cria a linha em A, ou a remove no rebaixamento para coorte.
- **Ticks só enfileiram** (`src/activity/ticks.ts`), com `lock_timeout`/`statement_timeout` locais:
  rápido ⇒ `layer_c_step` (quem está em C) e `layer_a` (chegadas no ETA); médio ⇒ `relevance` e
  `layer_a`; lento ⇒ `layer_b_plan` (só com `LW_ACTIVITY_B_ENABLED`). Chaves de idempotência por tick
  ou por vaga de plano; no máximo um job **pendente** por (cidadão, tipo).
- **Worker** (`src/activity/worker.ts`, todas as instâncias): claim com lease por job, trabalho numa
  transação própria que só fecha com o lease, backoff e `dead` após `LW_ACTIVITY_JOB_MAX_ATTEMPTS`
  (`activity.job_dead` em `world_events`), reaper de lease vencido e retenção em lotes.
- **Camadas**: mensagem/ligação para o NPC ou materialização sobem para C na hora (`activity.promote`,
  `replay: false`), com teto `LW_ACTIVITY_C_MAX` (interação nunca é negada: acima do teto conta
  `cOverCap`). A descida segue a histerese do ADR pelo job `relevance`. `layer_a` roda a rotina (C4)
  por cidadão. Posição mudada por algo que não é a rotina (tarefa, ponte, admin) ou tarefa de
  deslocamento terminada puxa `next_a_at` para agora (trigger); fora do lugar da agenda, o `layer_a`
  confere de novo em 15 min virtuais. Com o padrão, a rotina do Carlos fica igual à do `main`
  (teste de paridade, inclusive depois de uma tarefa).
- **Camada B** (desligada por padrão): plano por regras com o evento sintético `agent.plan_due` (id
  uuidv5 da vaga; não é tipo da ponte), `agent_decisions.channel = 'plan'`, sem resposta ao jogador.
  Com `LW_ACTIVITY_B_USE_LLM` e um planner LLM, usa o `PgAiBudget` com o subteto `plan:global`.
- Variáveis (`src/activity/config.ts`): `LW_ACTIVITY_ENABLED` (true), `LW_ACTIVITY_B_ENABLED` (false),
  `LW_ACTIVITY_B_USE_LLM` (false), `LW_ACTIVITY_C_MAX` (20), dwell de C/B (10/60 min), janelas, lotes,
  timeouts do tick (200/2000 ms), lease/heartbeat/tentativas (60 s/10 s/5), workers por camada,
  retenções, `LW_ACTIVITY_WEIGHTS` (JSON dos pesos) e `LW_INSTANCE_ID`.
- **Desempenho** (follow-up do #46, ADR 0007 §7c): a relevância lê as posições dos jogadores uma vez
  por passada (varredura solta no índice da 0009) e faz uma consulta de sinais por NPC; o worker
  reivindica 8 jobs curtos por vaga. Com 1000 NPCs e um jogador a 1 Hz: ~2,6 ms por NPC na passada
  (`test/activity-perf.test.ts`, grupo `mundo`).
- **Presença sem sinal**: NPC "materializado" sem `npc.entity.state` há mais de
  `LW_NPC_PRESENCE_TIMEOUT_MIN` (30 min reais), sem tarefa ativa e sem indício de entidade no mundo
  fica `unknown`: a rotina volta a agir, e o `layer_a` (ou o tick da rotina sem as camadas) grava
  `npc.presence_unknown` e o alerta `physical.presence_unknown` uma vez por episódio. Seguram a
  presença: tarefa ativa; último estado terminal ou `player_entered_vehicle`; dematerialize sem ok
  na última tarefa física; jogador a até `LW_MATERIALIZE_RADIUS_M` das últimas coords da entidade.
- **Ordem de travas**: cidadão → trava de C → linha de `citizen_activity` em todos os caminhos (o
  gatilho de posição trava o cidadão primeiro). Exceção: a linha da vítima da promoção para C, com
  `SKIP LOCKED`.
- **Teste de desempenho**: `test/activity-perf.test.ts` registra os tempos em `[perf]`; só reprova
  acima de 5 ms por NPC com `LW_PERF_ASSERT=1`.

## População híbrida (ADR 0006, F3-01/F3-02/F3-05)

- Migração 0017: `regions` (Los Santos, Sandy Shores), `population_cohorts` (células região ×
  faixa etária × sexo × renda × trabalho), livro demográfico só de inserção
  (`demographic_events` + `demographic_moves`, partidas dobradas), `population_reconciliations`
  e `system_alerts`. Cidadão NPC ganha `sex` e `population_tier` (jogador: `NULL`, não conta).
- Mudar `size` de célula, camada, região ou status contado de um NPC exige um evento aberto
  nesta transação (`openEvent` → GUC `lw.demographic_event`). No COMMIT, triggers diferidos
  conferem o balanço do evento por tipo, R2 (célula = Σ movimentos) e R3 (cidadão por região).
- `seedPopulationMvp`: fecha sempre em 1.000 (LS 803, SS 197): as coortes recebem a meta da região
  menos os individualizados vivos ali (Carlos e família, se vivos); roda uma vez só; e o catálogo
  de residências ilustrativas (`res:<região>:NNN`, validar in-game).
- `generateIndividuals`: promove até 10% por região em domicílios (casa livre, idades e sexo da
  célula de origem), determinístico pela semente (`LW_POP_SEED`, padrão `mvp`). Domicílio
  incompleto não grava nada. MVP: 100 individuais + 900 em coortes. Geradores concorrentes são
  serializados por região (`pg_advisory_xact_lock`) e a casa é conferida de novo depois do `FOR UPDATE`.
- Morte de individual: evento `death:<id>:<n>` (um por episódio; quem voltou por imigração pode
  morrer de novo). NPC `aggregated` só entra com evento `demotion`/`adjustment` da transação.
- Migração de região (`migrateIndividuals`, evento `internal_migration`): se o domicílio inteiro
  migra, o domicílio vai junto (região nova e casa livre do catálogo de lá, ou sem casa); se migra
  só parte, quem migra sai do domicílio (`left_at`). Cada membro que migra parte, no mesmo
  COMMIT, numa viagem abstrata (`in_transit`, causa `demographic:<evento>`) até a casa nova (sem casa:
  ponto público de chegada da região, `arrival:<região>` do seed da população), com ETA de carro
  (`travelSeconds`) igual para o domicílio; quem tem carro no mesmo lugar leva o carro. A chegada é
  fechada no ETA pela camada A (ADR 0007) ou, sem camadas, por `runRoutineArrivals`. Membro em
  deslocamento recusa a migração; reprocessar a mesma chave não faz nada.
- Reconciliação R1–R3: o tick `demographic` só enfileira (`tick:demographic:<n>`, idempotente);
  o `ReconciliationWorker` roda fora do tick (REPEATABLE READ READ ONLY). Divergência →
  `ok = false` + alerta `population.reconciliation_failed`; erro → alerta, nunca derruba o tick.
  O job nunca corrige: correção é evento `adjustment` com `admin:` e motivo.
- **Promoção por importância (F3-06, migração 0019):** o gatilho chama `requestPromotion` (pontos
  por tipo: hire/family/office 100, offender 80, witness 60, story 50, role 20 por dia virtual
  distinto). O `PromotionWorker` avalia cada `subject_key` sob `pg_advisory_xact_lock`: limiar 50
  na janela de 14 dias virtuais; pedido ≥ 100 é obrigatório; abaixo disso respeita a meta
  (10% × 1,2) e a cota de 10 por região e dia, senão fica `deferred` até o próximo tick
  `demographic`. Evento `promote:<subject_key>:<id do pedido que cruzou>`; o mesmo `subject_key`
  re-promove o MESMO cidadão depois de um rebaixamento. Sem célula: `failed` + alerta. O promovido
  novo nasce sem casa e sem posição conhecida.
- **Rebaixamento:** domicílio inteiro num evento `demotion` (`demote:<household>:tick:<N>` ou
  `demote:<household>:admin:<request_id>`; sem domicílio, `citizen:<id>`), nunca apaga. Proteções:
  emprego com jogador, qualquer contrato vigente, conversa com jogador nos últimos 30 dias (memória
  `told_by:`/`conversation:` de jogador ou decisão do agente), tarefa aberta, saldo ≠ 0, memória
  importante ou citação recente, pedido de promoção aberto/recente, `demotion_locked_reason` (o seed
  grava `slice_protagonist` na família do Carlos) e jogador no domicílio. O tick rebaixa até 5
  domicílios por região acima de meta × 1,2. Agregado sai da rotina, da agenda da ponte
  (`npc-numbers`) e do agente: mensagem para ele vira `agent.inbound_ignored` (`npc_aggregated`) e
  resposta R04, sem turno.
- **Migração (F3-04, handler `population.migration`, depois dos fluxos do F3-03 no tick
  `demographic`):** emigração e imigração das coortes por faixa etária (desempregado emigra 2×;
  imigrante entra no perfil da célula) e migração interna de célula para a célula equivalente da
  outra região (`internal[origem][destino]`), com carry e PRNG semeado como no F3-03 (chaves
  `emigration`, `immigration`, `to:<região>`, marcador `mtick`). Individualizados migram por
  domicílio inteiro, só se todos os membros vivos estão livres (sem trava, tarefa, deslocamento,
  materialização, contrato aberto ou proposta pendente; fora do slice). Emigrar: `emigrated` com
  evento `emigration`, empregos sem contrato encerrados, casa liberada (`place_id` nulo); nada é
  apagado e ninguém sai do domicílio (`left_at` fica nulo). Migração interna: só domicílio sem
  emprego e com casa livre no destino. Imigrante vira individualizado só pela promoção. Taxas em
  `LW_POP_MIGRATION_RATES`. Ponto de extensão `emigrationMultiplier` (desligado) para o indicador
  de aperto financeiro do ADR 0008 §6.
- O banco (migração 0021) confere o tipo do evento: morrer só com `death`, emigrar só com
  `emigration`, trocar a região de um NPC só com `internal_migration`/`immigration` (ou
  `adjustment` em todos).
- Parâmetros: `LW_POP_*` (ver `.env.example`), com os padrões do ADR. A cota da promoção não
  obrigatória é serializada por região (advisory lock), então várias instâncias não a estouram.
- O banco exige `demotion`/`adjustment` para virar `aggregated` e `promotion`/`adjustment` para
  voltar a `individual`.
- **API admin (§10):** `GET /v1/admin/population/summary` (só números),
  `POST /v1/admin/population/adjustments` e `POST /v1/admin/population/demotions` (idempotentes por
  `request_id`, nota obrigatória, `admin_actions` na mesma transação; jogador nunca aparece).
- A rotina e o agente toleram NPC sem casa ("casa" sem resposta vira pergunta; sem posição, a
  rotina ignora).

## Consequências da morte de NPC (F3-03, parte 1)

- No mesmo COMMIT do óbito (`markCitizenDeadTx` → `applyDeathConsequencesTx`), na ordem de locks
  cidadão → ocupações → cobranças/comandos → vínculos de domicílio:
  - toda ocupação aberta do morto é encerrada com `ended_reason = 'death'` (contrato do C5, emprego
    comum e ocupação autônoma); cobranças de salário não entregues à ponte são canceladas;
  - cada posto de empregado vira uma vaga `open` em `job_vacancies` (`vacancy:death:<ocupação>`:
    cargo, salário, agenda, empregador, região; nunca o nome de quem ocupava). Não é preenchida
    automaticamente;
  - sucessão em `business_successions` (`pending`): negócio próprio (ocupação autônoma) e, se o
    morto empregava outros cidadãos, uma sucessão `employer` com essas ocupações (seguem abertas);
  - o vínculo de domicílio ganha `left_at`, `left_reason = 'death'` e `left_caused_by`: o morto sai
    da composição familiar e da regra de nascimento.
    `left_reason` por enquanto só aceita `death`: a emigração entre regiões (F3-04) leva o domicílio
    inteiro e não grava `left_at`.
- `reprocessDeathConsequences` refaz tudo para quem já está morto, sem duplicar (chaves únicas). A
  migração 0024 tira do domicílio quem já estava morto.
- **Óbitos anteriores ao #52** (`src/domain/citizens/deathReprocess.ts`): no boot, antes do
  agendador, `reprocessPendingDeaths` acha os mortos com consequência pendente (ocupação aberta,
  posto sem vaga, negócio sem sucessão, empregados sem sucessão `employer`, vínculo de domicílio
  aberto) e os reprocessa, um por transação. Cada um que mudou ganha um evento
  `citizen.death_reprocessed` (ids e contagens, sem nome; `caused_by` = `boot:death_reprocess`).
  As consequências levam a hora virtual do óbito (último evento `death`; sem ele, a do mundo), não a
  do boot; só a auditoria leva a hora do boot. Teto de 200 mortos por boot, com a duração no log: o
  resto segue no tick lento (`citizens.death_reprocess`, até 20 por tick, cada um num SAVEPOINT).
  Rodar de novo não acha pendência e não grava nada. Com duas instâncias, a trava do cidadão e as
  chaves únicas de vaga e sucessão mantêm a correção.
- **Hora da saída do domicílio**: `left_at` continua em hora real (como `joined_at`), e
  `left_virtual_at` (0030) guarda a hora virtual do óbito ou da migração interna, o mesmo relógio da
  vaga e da sucessão. Saídas antigas sem hora virtual confiável (migração interna anterior à 0030,
  morto sem evento `death`) ficam com NULL: "saiu, hora virtual desconhecida".
- **Ordem de travas**: cidadão → ocupações → cobranças/comandos → domicílio. Exceção: o óbito de um
  empregador trava as ocupações dos empregados sem travar esses cidadãos antes (sem ciclo hoje;
  ver `src/domain/citizens/death.ts`).
- Fora daqui: herança (ADR 0008, #48), preencher vagas e resolver sucessões.
