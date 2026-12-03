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
npm run dev       # tsx watch
# ou
npm run build && npm start
```

- `GET /v1/health` — público: `{ ok, version, virtual_time }`.
- `/v1/bridge/*` — exige `Authorization: Bearer $LW_BRIDGE_TOKEN` (401 sem token).
  Por ora só `GET /v1/bridge/ping`.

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
