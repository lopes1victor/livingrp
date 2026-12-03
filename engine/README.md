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
`LW_BRIDGE_TOKEN` (≥ 32 caracteres), `LW_HOST` (127.0.0.1), `LW_PORT` (4100),
`LW_TIME_SCALE` (1), `LW_LOG_LEVEL` (info). Variáveis já definidas no ambiente têm
precedência sobre o `.env`.

## Rodar

```bash
npm run migrate   # aplica engine/migrations/NNNN_*.sql pendentes (reexecutável)
npm run seed      # Carlos + família Ramos (idempotente; rode depois do migrate)
npm run dev       # tsx watch
# ou
npm run build && npm start
```

- `GET /v1/health` — público: `{ ok, version, virtual_time }`.
- `/v1/bridge/*` — exige `Authorization: Bearer $LW_BRIDGE_TOKEN` (401 sem token).
  `GET /v1/bridge/ping` e `GET /v1/bridge/npc-numbers` (CONTRACT §4).

## Testar

Com o docker-compose no ar:

```bash
npm run lint      # tsc --noEmit
npm test          # vitest
```

Cada arquivo de teste cria um banco `lw_test_*` próprio no Postgres do compose, aplica as
migrações do zero e o remove no fim. Outra instância pode ser usada com `LW_TEST_DATABASE_URL`.

## Migrações

- Arquivos `migrations/NNNN_nome.sql`, aplicados em ordem; cada um numa transação junto com
  seu registro em `schema_migrations` (versão, nome, checksum SHA-256).
- Um advisory lock impede dois processos migrando ao mesmo tempo.
- **Nunca edite uma migração já aplicada**: o runner recusa checksum diferente. Crie outra.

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
- `reply/` — templates pt-BR, `ReplyGuard` e avisos a terceiros por `NotifyTopic`.
- `budget/` — interface `AiBudget` e `InMemoryAiBudget` (a versão persistente vem com as tarefas).

O LLM fica desligado por padrão (`LW_LLM_ENABLED=false`). Para ligar, defina `LW_LLM_MODEL`
(sem padrão no código) e `ANTHROPIC_API_KEY` no ambiente. Os testes do agente não usam rede
nem chave: o cliente é falso e o teste `test/arch/no-llm-side-effects.test.ts` (ARC-01) garante
que nenhum módulo que importa o SDK alcança `pg`, banco, ledger, ponte ou HTTP.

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
