# ADR 0007 — Camadas de atividade (A/B/C) e ticks por relevância

- Status: **proposto** (spike para F3-07; Fase 3). Revisão 2, depois da revisão do PR #15.
- Data: 2026-12-03
- Contexto no plano: PLAN.md §3 (tempo virtual com ticks rápidos/médios/lentos; custo de IA limitado), §5 itens 2, 4 e 6; documento §5.3 (camadas A, B e C; promoção e rebaixamento sem perder identidade), §5.5 (10–20 NPCs físicos), §12 (fora do raio de relevância o deslocamento é abstrato), §15 (frequências por benchmark; "não rodar IA generativa para todas as pessoas por tick"; escalonar por relevância, proximidade, importância e prioridade).
- Encaixa em: agendador de ticks do PR do F1-07 (branch `feat/F1-07-eventos-relogio`: `engine/src/clock/scheduler.ts`, `engine/src/events/registry.ts`, tabela `world_ticks` da migração 0002); ADR 0002 (orquestrador físico: materializa e desmaterializa); ADR 0004 (agente: `IntentParser`, `Validator`, `DecisionCommitter`, orçamento de IA); ADR 0005 (voz: `agent_decisions.channel`, `purpose` de `ai_usage`); ADR 0006 (PR #13: `population_tier`; só `individual` participa).

## 1. Contexto

### 1.1 O que o documento pede

| Camada | O que faz | Custo |
|---|---|---|
| **A** — simulação de baixo custo | rotina, sono, despesas, trabalho, deslocamento abstrato, estados familiares, por regras e agenda | muito baixo; todos os individualizados |
| **B** — planejamento periódico | decisões mais complexas com IA e contexto persistente, em janelas de minutos ou horas virtuais | médio; poucos por vez, com orçamento |
| **C** — interação ativa | linguagem natural, voz, percepção, atuação física perto de jogadores ou eventos | alto; dezenas no máximo (10–20 físicos no MVP) |

NPCs sobem e descem de camada sem perder identidade nem memória.

### 1.2 O que o agendador do F1-07 garante (lido no código da branch)

| Propriedade | Como | Consequência para as camadas |
|---|---|---|
| Quatro tipos de tick (`fast`, `medium`, `slow`, `demographic`) com intervalos em **segundos virtuais** (`LW_TICK_FAST_S=60`, `LW_TICK_MEDIUM_S=900`, `LW_TICK_SLOW_S=3600`, `LW_TICK_DEMOGRAPHIC_S=86400`) | `TickScheduler` + `world_ticks` | Os ticks já existem; as camadas só registram handlers (`TickRegistry.register(kind, name, fn)`). |
| **Exatamente uma vez** por `(tipo, número)` | `UPDATE world_ticks ... WHERE last_tick_no = N-1` e **todos os handlers na mesma transação** | Um handler que falha desfaz o tick inteiro e o tick é tentado de novo na próxima passada: **um NPC com problema travaria o relógio de todos**. Um handler que espera um lock segura o relógio pelo mesmo motivo. |
| Contexto do handler | `ctx.virtualTime`, `ctx.causedBy = 'tick:<kind>:<n>'` | Toda causa gerada por tick usa esse formato. |
| Recuperação de ticks atrasados em ordem, até `maxCatchUp=100` por passada | `runDue` | Depois de o motor ficar parado, centenas de ticks rodam em sequência rápida; handler caro vira gargalo. |
| Um agendador ativo entre instâncias | `PgLeaderLock` (advisory lock do Postgres, por mundo/banco; o Redis não participa) | Os **handlers de tick** não precisam de trava contra outra instância. O **worker** desta ADR roda em todas as instâncias e precisa de lease próprio (§4.3). |
| Handlers de evento com `replay` | `EventHandlerRegistry.on(type, name, fn, { replay })`, padrão `false` | Handlers desta ADR que gravam estado de camada são registrados com `replay: false` (§6). |

### 1.3 Detalhe do esquema que limita escrita em lote

A migração 0003 (F1-10, no `main`) exige causa em toda mudança de `logical_position`: quem escreve faz `set_config('lw.position_cause', ..., true)`, e o trigger `lw_position_take_cause` **limpa a variável depois de cada linha**. Um `UPDATE` em lote que mova vários cidadãos falha na segunda linha. Portanto, mover cidadãos é sempre **um por vez** (ou um `set_config` por linha), o que reforça a decisão 2 abaixo.

## 2. Decisões

1. **Camada é estado persistido por cidadão** (`citizen_activity`), calculado por um **escore de relevância** com histerese; sobe por evento e desce por job de relevância.
2. **Handlers de tick só enfileiram.** Dentro da transação do tick, cada handler faz SQL limitado e determinístico, com `lock_timeout` e `statement_timeout` locais: escolhe quem está "devido" e insere jobs idempotentes em `activity_jobs`. O trabalho de cada NPC roda fora do tick, num worker, **uma transação de trabalho por job**. Nenhuma chamada a LLM, HTTP ou ponte dentro do tick.
3. **Jobs calculam pelo relógio na hora em que rodam.** `layer_a`, `relevance` e `layer_c_step` leem a hora virtual atual do relógio ao executar; o `virtual_time` do job só diz "devido desde" (ordem e métrica de atraso). Por isso juntar ou pular ticks atrasados não muda o resultado, e um job pendente antigo vale pelo tick mais novo.
4. **Coalescência só sobre `pending`.** No máximo um job **pendente** por `(cidadão, tipo)`. Um job `running` nunca é tocado pelo tick; enquanto ele roda, o tick pode criar um novo pendente, que espera o primeiro terminar.
5. **Camada B tem orçamento, teto próprio e concorrência própria** e usa o pipeline do ADR 0004 com um evento de entrada sintético e determinístico (`agent.plan_due`, §4.5). Regras por padrão; LLM opcional sob um subteto mensal que nunca come o orçamento das conversas.
6. **Camada C é limitada** (`LW_ACTIVITY_C_MAX`, padrão 20), só desce quando o NPC não está materializado (ADR 0002) e **nunca chama LLM pelo tick**: conversa vem por evento.
7. **Só NPCs individualizados têm camada.** Jogador nunca tem linha (trigger). Rebaixados para a coorte (`population_tier = 'aggregated'`, ADR 0006) perdem a linha e não geram job.

## 3. Modelo

### 3.1 Tabelas (delta proposto, migração `000X_camadas_atividade.sql`)

Placeholder de número: 0002 (PR #10, F1-07) e 0005 (complemento do F1-10) estão reservadas; a 0004 é o ledger, já no `main`. O número real sai na implementação. Se a migração do ADR 0006 entrar antes, os `CHECK` de causa abaixo podem chamar `lw_caused_by_ok(...)` dela; o padrão é o mesmo.

```sql
-- Formato de causa do projeto (0001/0004): '<tipo>:<id>', tipo em minúsculas.
-- Usado em layer_caused_by, citizen_activity_log.caused_by e activity_jobs.caused_by.
-- Exemplos: 'event:<uuid>', 'tick:medium:<n>', 'job:<id>', 'admin:<user>', 'migration:000X_camadas_atividade'.

CREATE TABLE citizen_activity (
  citizen_id      uuid PRIMARY KEY REFERENCES citizens (id),   -- sem CASCADE: cidadão nunca é apagado (ADR 0006)
  layer           text NOT NULL CHECK (layer IN ('A','B','C')),
  relevance       numeric(6,2) NOT NULL DEFAULT 0 CHECK (relevance >= 0),
  layer_caused_by text NOT NULL CHECK (layer_caused_by ~ '^[a-z][a-z0-9_]*:\S'),
  layer_since     timestamptz NOT NULL,           -- hora virtual da última troca
  -- Hora virtual do último sinal recebido (mensagem, tarefa, materialização, voz) e do
  -- último cálculo de relevância. O tick médio só recalcula quem tem signal_at > relevance_at,
  -- além de quem está em B ou C (para a relevância poder cair).
  signal_at       timestamptz,
  relevance_at    timestamptz,
  -- Próximas execuções devidas, em hora virtual. NULL = nada agendado.
  next_a_at       timestamptz,
  next_b_at       timestamptz,
  -- Camada fixada por admin ou teste (ignora o escore enquanto não for NULL).
  pinned_layer    text CHECK (pinned_layer IN ('A','B','C')),
  updated_at      timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX citizen_activity_layer_idx  ON citizen_activity (layer);
CREATE INDEX citizen_activity_next_a_idx ON citizen_activity (next_a_at) WHERE next_a_at IS NOT NULL;
CREATE INDEX citizen_activity_next_b_idx ON citizen_activity (next_b_at) WHERE next_b_at IS NOT NULL;

-- Só NPC tem camada. CHECK não enxerga outra tabela, por isso é trigger.
-- Quando a migração do ADR 0006 existir, a mesma função também exige population_tier = 'individual'.
CREATE FUNCTION lw_citizen_activity_npc_only() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM citizens c WHERE c.id = NEW.citizen_id AND c.kind = 'npc') THEN
    RAISE EXCEPTION 'citizen_activity: % não é NPC', NEW.citizen_id USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER citizen_activity_npc_only BEFORE INSERT OR UPDATE OF citizen_id ON citizen_activity
  FOR EACH ROW EXECUTE FUNCTION lw_citizen_activity_npc_only();

-- Histórico das trocas de camada (auditoria e métrica de "flapping").
CREATE TABLE citizen_activity_log (
  id           bigserial PRIMARY KEY,
  citizen_id   uuid NOT NULL REFERENCES citizens (id),
  from_layer   text CHECK (from_layer IS NULL OR from_layer IN ('A','B','C')),   -- NULL = linha criada
  to_layer     text NOT NULL CHECK (to_layer IN ('A','B','C','none')),           -- 'none' = linha removida (rebaixado)
  relevance    numeric(6,2) NOT NULL,
  caused_by    text NOT NULL CHECK (caused_by ~ '^[a-z][a-z0-9_]*:\S'),
  virtual_time timestamptz NOT NULL,
  changed_at   timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX citizen_activity_log_citizen_idx ON citizen_activity_log (citizen_id, changed_at);

CREATE TABLE activity_jobs (
  id            bigserial PRIMARY KEY,
  -- Idempotência por origem (formatos em §3.2). Reenfileirar a mesma origem não duplica.
  dedupe_key    text NOT NULL UNIQUE,
  citizen_id    uuid NOT NULL REFERENCES citizens (id),
  kind          text NOT NULL CHECK (kind IN ('layer_a','layer_b_plan','layer_c_step','relevance')),
  virtual_time  timestamptz NOT NULL,            -- "devido desde" (ordem e atraso); não é a hora do cálculo
  caused_by     text NOT NULL CHECK (caused_by ~ '^[a-z][a-z0-9_]*:\S'),   -- 'tick:<kind>:<n>' ou 'event:<uuid>'
  status        text NOT NULL DEFAULT 'pending'
                  CHECK (status IN ('pending','running','done','skipped','dead')),
  attempts      smallint NOT NULL DEFAULT 0,
  not_before    timestamptz NOT NULL DEFAULT now(),  -- tempo REAL (backoff)
  -- Lease do worker (§4.3). Preenchidos só em 'running'.
  locked_by     text,                             -- '<instance_id>:<worker_n>'
  locked_until  timestamptz,                      -- tempo REAL; renovado por heartbeat
  last_error    text,
  created_at    timestamptz NOT NULL DEFAULT now(),
  finished_at   timestamptz,
  CHECK ((status = 'running') = (locked_by IS NOT NULL AND locked_until IS NOT NULL))
);

-- Fila do worker.
CREATE INDEX activity_jobs_pending_idx ON activity_jobs (kind, virtual_time) WHERE status = 'pending';
-- Coalescência: no máximo UM pendente por (cidadão, tipo). 'running' fica fora do índice de propósito.
CREATE UNIQUE INDEX activity_jobs_one_pending_per_kind
  ON activity_jobs (citizen_id, kind) WHERE status = 'pending';
-- Reaper de lease vencido.
CREATE INDEX activity_jobs_running_idx ON activity_jobs (locked_until) WHERE status = 'running';
-- Retenção (§6.3).
CREATE INDEX activity_jobs_finished_idx ON activity_jobs (finished_at) WHERE status IN ('done','skipped');
```

O estado `failed` da revisão 1 saiu: uma falha volta a `pending` com backoff, ou vira `dead`. Não há estado intermediário que ninguém pega.

### 3.2 Chaves de idempotência (`dedupe_key`)

| Tipo | Origem | Formato | Por quê |
|---|---|---|---|
| `layer_c_step` | tick `fast` | `c:<citizen_id>:fast:<n>` | um por tick; tick reexecutado não duplica |
| `layer_a` | tick `medium` | `a:<citizen_id>:medium:<n>` | idem |
| `relevance` | tick `medium` | `r:<citizen_id>:medium:<n>` | idem |
| `relevance` | evento | `r:<citizen_id>:event:<event_id>` | uma reavaliação por evento (ex.: desmaterialização) |
| `layer_b_plan` | tick `slow` | `b:<citizen_id>:<next_b_at em segundos epoch virtuais>` | **por vaga de plano**, não por tick: a mesma vaga devida em vários ticks lentos é um só plano; a chave também gera o id do evento `agent.plan_due` (§4.5) |

Como os números de tick só crescem (exatamente uma vez do F1-07) e `next_b_at` só avança, uma chave antiga nunca volta a ser gerada. É isso que permite apagar jobs antigos (§6.3) sem perder a idempotência.

### 3.3 Escore de relevância

Calculado por regras, barato, com entradas que o motor já tem ou terá:

| Sinal | Peso padrão | Fonte |
|---|---:|---|
| Materializado agora (ADR 0002, `npc.entity.state` ≠ `dematerialized`) | 100 | eventos da ponte |
| Tarefa ativa com jogador (`tasks` `pending`/`in_progress` com `requester` jogador) | 80 | `tasks` |
| Conversa com jogador nos últimos `LW_ACTIVITY_CHAT_WINDOW_MIN` (10 min virtuais) | 60 | `phone.message.inbound`, `voice.*` (ADR 0005) |
| Distância lógica até o jogador online mais próximo ≤ 500 m / ≤ 2 km | 50 / 20 | `player.position` × `logical_position` |
| Contrato vigente com jogador (ex.: Carlos contratado) | 15 | `occupations.employer_citizen_id` de jogador |
| "Ponto de decisão" pendente (desempregado, dívida, evento relevante recente, mensagem sem resposta) | 30 | flags do domínio |
| Importância narrativa (memórias `importance >= 8` nos últimos 7 dias virtuais) | 10 | `memories` |

Os pesos ficam em config (`LW_ACTIVITY_WEIGHTS`, JSON validado por zod) e serão ajustados por benchmark (documento §15). Todo handler de evento que muda um sinal faz `UPDATE citizen_activity SET signal_at = <hora virtual do evento> WHERE citizen_id = $1 AND (signal_at IS NULL OR signal_at < $2)`.

### 3.4 Escore → camada (com histerese)

| Transição | Condição |
|---|---|
| → **C** | `relevance >= 60` (sobe na hora, por evento) e há vaga em `LW_ACTIVITY_C_MAX` |
| C → B | `relevance < 40` **e** há pelo menos `LW_ACTIVITY_C_MIN_DWELL_MIN` (10 min virtuais) em C **e** o NPC não está materializado |
| → **B** | `30 <= relevance < 60`, ou ponto de decisão pendente |
| B → A | `relevance < 20` e `LW_ACTIVITY_B_MIN_DWELL_MIN` (60 min virtuais) em B |

Sem vaga em C, ficam os de maior escore; o resto continua em B e conta na métrica `activity_c_wanted`. Os limiares diferentes na subida e na descida evitam ficar trocando de camada (flapping). `pinned_layer` ignora tudo isso (testes e admin).

### 3.5 Onde as linhas nascem e morrem

| Momento | O que acontece | Causa gravada |
|---|---|---|
| Migração (backfill) | Uma linha em `A` para cada `citizens.kind = 'npc'` já existente (hoje: Carlos, Marta e Lucas do seed), com `next_a_at` = hora virtual atual de `world_clock`, para o primeiro tick médio já enfileirar `layer_a`. Se a 0006 já estiver aplicada, só `population_tier = 'individual'`. Uma linha em `citizen_activity_log` (`from_layer` NULL) por NPC. | `migration:000X_camadas_atividade` |
| NPC novo, **antes** do ADR 0006 | Trigger `AFTER INSERT ON citizens FOR EACH ROW WHEN (NEW.kind = 'npc')` cria a linha em `A` com `next_a_at` = hora virtual atual. Cobre seed, admin e qualquer criação futura sem depender de quem cria lembrar. | `citizen:<id>` |
| NPC novo, **depois** do ADR 0006 | O mesmo trigger passa a exigir `population_tier = 'individual'`; a promoção da coorte (ADR 0006 §promoção) cria o cidadão já `individual`, e o trigger cria a linha. | `citizen:<id>` |
| Rebaixamento para coorte (ADR 0006) | Na mesma transação do rebaixamento: apaga a linha de `citizen_activity`, marca `skipped` os jobs `pending` dele, grava log com `to_layer = 'none'`. Um job `running` dele descobre na própria transação que a linha sumiu (§4.3) e termina `skipped`. | a causa do rebaixamento (`event:<id>` do livro demográfico) |
| Re-promoção | Mesmo `citizens.id`, mesmas memórias; o trigger (ou a promoção) recria a linha em `A`. O log mostra o histórico inteiro. | `citizen:<id>` ou a causa da promoção |

Jogador nunca tem linha: o trigger da §3.1 recusa. Nada nesta ADR apaga `citizens`.

## 4. Como cada camada usa os ticks

```
evento da ponte ─────────────► promoteToC (upsert citizen_activity, log) — handler replay:false
                                          │
tick fast   (60 s virtuais)  ─► enfileira layer_c_step para quem está em C
tick medium (15 min virtuais)─► enfileira relevance (B, C e quem teve sinal novo)
                               ► enfileira layer_a para quem tem next_a_at <= agora
tick slow   (1 h virtual)    ─► enfileira layer_b_plan para quem tem next_b_at <= agora (até o limite por tick)
tick demographic (1 dia)     ─► nada aqui (ADR 0006 / F3-03)
                                          │
              worker(s) em cada instância ◄┘  claim curto com lease; trabalho fora do claim; retry com backoff; "dead" após N
```

### 4.1 Handlers registrados (na transação do tick)

Todos só SQL, com `LIMIT`, `SELECT DISTINCT ON (citizen_id)` e `ON CONFLICT DO NOTHING`; nenhum loop por NPC em TypeScript com I/O externo; nenhum `FOR UPDATE` em `citizen_activity`.

| Tick | Nome | Seleciona | Limite |
|---|---|---|---|
| `fast` | `activity.c.enqueue` | `layer = 'C'` | `LW_ACTIVITY_C_MAX × 2` |
| `medium` | `activity.relevance.enqueue` | `layer IN ('B','C') OR signal_at > coalesce(relevance_at, '-infinity')` | `LW_ACTIVITY_RELEVANCE_BATCH` (500) |
| `medium` | `activity.a.enqueue` | `next_a_at <= ctx.virtualTime` | `LW_ACTIVITY_A_BATCH` (1000) |
| `slow` | `activity.b.enqueue` | `next_b_at <= ctx.virtualTime`, por relevância desc | `LW_ACTIVITY_B_MAX_PER_SLOW_TICK` (10) |

Forma única dos quatro (exemplo do `layer_a`):

```sql
INSERT INTO activity_jobs (dedupe_key, citizen_id, kind, virtual_time, caused_by)
SELECT DISTINCT ON (ca.citizen_id)
       'a:' || ca.citizen_id || ':medium:' || $tick_no, ca.citizen_id, 'layer_a', ca.next_a_at, $caused_by
  FROM citizen_activity ca
 WHERE ca.next_a_at <= $virtual_time
 ORDER BY ca.citizen_id, ca.next_a_at
 LIMIT $batch
ON CONFLICT DO NOTHING;   -- cobre dedupe_key E activity_jobs_one_pending_per_kind
```

- `ON CONFLICT DO NOTHING` **sem alvo** cobre os dois índices únicos. Se já há um pendente do mesmo tipo para o cidadão, nada muda: o pendente antigo vale pelo tick novo (decisão 3). **Não há `DO UPDATE`**: um `DO UPDATE` sobre a linha pendente pode disputar lock com o worker que está fazendo o claim dela, e o tick esperaria.
- `DISTINCT ON (citizen_id)` garante que o mesmo `INSERT` nunca traz o cidadão duas vezes. Hoje a seleção vem de uma tabela com PK por cidadão, mas o `JOIN` com sinais ou tarefas da implementação pode duplicar; duas linhas iguais no mesmo `INSERT ... ON CONFLICT` falham com "cannot affect row a second time" e derrubariam o tick.
- Um job `running` não está no índice de coalescência: o tick não o lê, não o trava e não espera por ele.

**Timeouts obrigatórios.** Cada handler roda dentro de `withLocalTimeouts(tx, { lock: LW_ACTIVITY_TICK_LOCK_TIMEOUT_MS = 200, statement: LW_ACTIVITY_TICK_STATEMENT_TIMEOUT_MS = 2000 }, fn)`, que lê `current_setting('lock_timeout')` e `current_setting('statement_timeout')`, aplica `set_config(..., true)` e restaura os valores anteriores no fim (inclusive em erro), para não vazar para os outros handlers da mesma transação do tick. O único lock que um handler pode esperar é o de índice único contra um `INSERT` concorrente ainda não confirmado (ex.: job de relevância criado por evento); com o timeout, o tick falha rápido e é tentado na próxima passada, em vez de segurar o relógio. A ADR propõe ao F1-07 aplicar os mesmos limites por padrão a toda transação de tick (§7).

### 4.2 Subida imediata por evento (`promoteToC`)

Registrado com `EventHandlerRegistry.on(type, 'activity.promote', fn, { replay: false })` para: `phone.message.inbound`/`phone.call.inbound` para número de NPC, criação de tarefa com jogador, `npc.entity.state = materialized`, `voice.session.state = opened`. Roda na transação do próprio evento:

1. `SELECT pg_advisory_xact_lock(hashtext('lw:activity:c'))` — serializa só as promoções para C (curtas), para duas promoções simultâneas não lerem a mesma vaga.
2. Conta C. Com vaga: upsert em `C`, `layer_caused_by = 'event:<id>'`, `signal_at` atualizado, log.
3. Sem vaga: o NPC de menor escore em C **sem entidade materializada** desce para B (log com a mesma causa). Se todos estão materializados, o novo entra assim mesmo e a métrica `activity_c_over_cap` sobe: interação com jogador nunca é negada por limite de camada.

`npc.entity.state = dematerialized` não rebaixa na hora: enfileira `relevance` com chave `r:<citizen>:event:<id>`, que aplica a histerese.

### 4.3 Worker (todas as instâncias)

Cada instância do motor roda workers com `instance_id = LW_INSTANCE_ID` (padrão: `hostname:pid:<uuid gerado no boot>`). O lease é por job e por worker; nenhuma instância "limpa" jobs de outra ao subir.

**Claim (transação curta, só isso):**

```sql
UPDATE activity_jobs j
   SET status = 'running', attempts = j.attempts + 1,
       locked_by = $worker_id, locked_until = now() + make_interval(secs => $lease_s)
 WHERE j.id IN (
   SELECT p.id FROM activity_jobs p
    WHERE p.status = 'pending' AND p.not_before <= now() AND p.kind = ANY($kinds)
      AND NOT EXISTS (SELECT 1 FROM activity_jobs r
                       WHERE r.citizen_id = p.citizen_id AND r.kind = p.kind AND r.status = 'running')
    ORDER BY <prioridade do tipo>, p.virtual_time
    LIMIT $n
    FOR UPDATE SKIP LOCKED)
RETURNING j.*;
```

Prioridade: `layer_c_step` > `relevance` > `layer_a` > `layer_b_plan`. O `NOT EXISTS` impede dois jobs do mesmo tipo do mesmo cidadão rodando ao mesmo tempo (o pendente novo espera o `running` acabar).

**Execução (transação de trabalho, separada do claim):**

1. `SELECT ... FROM citizen_activity WHERE citizen_id = $1 FOR UPDATE` — serializa jobs de tipos diferentes do mesmo cidadão. Sem linha (rebaixado) ⇒ job `skipped`.
2. Faz o trabalho; antes de mover o cidadão, `set_config('lw.position_cause', 'job:<id>', true)`.
3. Fecha: `UPDATE activity_jobs SET status = 'done', finished_at = now(), locked_by = NULL, locked_until = NULL WHERE id = $id AND status = 'running' AND locked_by = $worker_id`. **0 linhas ⇒ rollback de tudo** (o lease venceu e o job foi pego de novo; quem tem o lease é quem grava).

**Heartbeat:** jobs que podem demorar (`layer_b_plan` com LLM) renovam `locked_until` a cada `LW_ACTIVITY_JOB_HEARTBEAT_S` (10) com `WHERE locked_by = $worker_id`. Lease padrão `LW_ACTIVITY_JOB_LEASE_S` (60).

**Reaper (qualquer instância, no laço de manutenção):** `running` com `locked_until < now()` volta a `pending` com backoff, ou vira `dead` se `attempts >= LW_ACTIVITY_JOB_MAX_ATTEMPTS` (5). Usa `FOR UPDATE SKIP LOCKED`. Se já existir outro pendente do mesmo `(cidadão, tipo)`, o job vencido vira `skipped` (o pendente cobre o mesmo trabalho, decisão 3).

**Falha:** erro na execução ⇒ rollback do trabalho e, em transação própria, `status = 'pending'`, `not_before = now() + backoff exponencial` (com a mesma regra de "já há pendente ⇒ `skipped`"), ou `dead` + `world_events` `activity.job_dead` + alerta. **O relógio do mundo não para** (PLAN §5 item 6). `layer_b_plan` morto ainda avança `next_b_at` em `LW_ACTIVITY_B_RETRY_AFTER_MIN` (60 virtuais), para a vaga seguinte ter chave nova.

Concorrência por tipo configurável por instância (`LW_ACTIVITY_WORKERS_A=4`, `_B=2`, `_C=4`); B também limitado pelo orçamento de IA (§4.5).

### 4.4 O que cada job faz

**`layer_a` (regras, sem IA)** — calcula "onde o cidadão deveria estar e o que deveria estar fazendo agora", pela agenda (`citizens.schedule`, `occupations.schedule`) e pela **hora virtual atual**:
1. Se está `in_transit` e `eta_virtual <= agora` ⇒ chega (`at_place` no destino).
2. Se a agenda diz outro lugar e não há tarefa de deslocamento ativa (`tasks_one_active_movement_per_citizen`) ⇒ cria deslocamento abstrato com ETA coerente (C4 do BACKLOG).
3. Necessidades simples (sono, refeição) e despesas diárias ficam no tick lento via ledger (C5), não aqui.
4. Grava `next_a_at` = próximo ponto de mudança da agenda (não "daqui a 15 min"): cidadão parado em casa dormindo não gera job até a hora de acordar.
5. Não gera memória para rotina repetida (o ADR 0004 §9 já resume isso).

**`layer_c_step` (tempo, sem IA)** — avança o que depende de tempo para quem está em C: tarefas em andamento (C3), prazos de comandos da ponte, decisão de materializar ou desmaterializar (ADR 0002: o motor decide *quando*). **Não processa conversa e não chama LLM**: mensagens e voz chegam por evento (`phone.message.inbound`, `voice.*`) e disparam o pipeline do ADR 0004/0005 na hora. O runner de `layer_c_step` recebe um contexto **sem** cliente de IA (o tipo não tem o campo), então chamar LLM daqui não compila.

**`relevance`** — recalcula o escore pela hora virtual atual, aplica §3.4, grava `relevance` e `relevance_at`; quando a camada muda, grava `citizen_activity` e `citizen_activity_log` com `caused_by = 'job:<id>'`. Ao entrar em B sem `next_b_at`, agenda `next_b_at` = agora.

**`layer_b_plan`** — §4.5.

### 4.5 Camada B: plano sem mensagem de entrada

O pipeline do ADR 0004 é guiado por um evento de entrada (`agent_decisions.inbound_event_id NOT NULL UNIQUE`) e por um solicitante. O plano periódico não tem nenhum dos dois. Escolha: **evento de entrada sintético e determinístico**, sem mudar a tabela `agent_decisions`.

**Evento `agent.plan_due`.** Tipo novo de `world_events`, gravado pelo próprio motor (não pela ponte):

- `id = uuidv5(LW_UUID_NS_PLAN, dedupe_key)`, com `dedupe_key = 'b:<citizen_id>:<due>'` (§3.2). O namespace é uma constante fixa no código. Mesma vaga ⇒ mesmo id, em qualquer tentativa e em qualquer instância.
- `payload = { citizen_id, due_virtual_time, channel: "plan" }`, `caused_by` = o `caused_by` do job (`tick:slow:<n>`), `virtual_time` = `due`.
- `INSERT ... ON CONFLICT (id) DO NOTHING`.
- **Não** é tipo da ponte: fica fora de `EVENT_TYPES`/`eventPayloadSchemas` (`src/bridge/contract.ts`), então `POST /v1/bridge/events` o recusa como `unknown_type`. Não tem handler no `EventHandlerRegistry` (o schema zod fica em `src/activity/plan.ts`). No replay, nada roda para ele.

Assim a idempotência do ADR 0004 vale sem mudança: `agent_decisions.inbound_event_id UNIQUE` impede duas decisões para a mesma vaga, e as tarefas que o plano criar ficam com `caused_by = 'event:<id do agent.plan_due>'`, no formato do ADR 0004 §4.5. `agent_decisions.channel = 'plan'` (coluna do delta do ADR 0005; o valor `'plan'` entra no `CHECK` dela).

**Fluxo do job** (o LLM fica fora de qualquer transação):

| Passo | Transação | Faz |
|---|---|---|
| 1 | T1 (curta) | Insere `agent.plan_due` (idempotente). Se já existe `agent_decisions` com esse `inbound_event_id` ⇒ job `done` (outra tentativa já decidiu). Se vai usar LLM: **reserva** orçamento (abaixo); se já existe reserva aberta desse evento, **reusa** em vez de reservar de novo. |
| 2 | nenhuma | `ContextAssembler` + `IntentParser` em modo `plan` (regras; LLM só com reserva válida). Heartbeat do lease durante a chamada. |
| 3 | T2 | `FOR UPDATE` em `citizen_activity` e no cidadão; `Validator` em modo `plan`; `DecisionCommitter` (insere `agent_decisions`; conflito no `UNIQUE` ⇒ outra tentativa venceu, libera a reserva e termina `done`); fecha `ai_usage` (`committed` com uso real, ou `released`); agenda `next_b_at`; fecha o job com a checagem de `locked_by`. |

**Sem resposta ao jogador.** Com `channel = 'plan'` o `ReplyComposer` não roda e nenhum `phone.send_message` é enfileirado. Efeitos saem só pelas tarefas e eventos da decisão.

**Validator em modo `plan`.** `validate(...)` ganha `mode: 'turn' | 'plan'` (delta ao ADR 0004 §4.4) e `req` pode ser `null`:

| Regra | Modo `plan` |
|---|---|
| Intenções permitidas | `SEEK_JOB`, `ACCEPT_JOB` (proposta pendente no banco; o ofertante vira `requester_citizen_id`), `DECLINE_OFFER`, `QUIT_JOB` (iniciativa do próprio NPC; R13 não se aplica, R14 sim), `ADJUST_SPENDING`, `NOOP`. São acrescentadas ao schema zod só para o modo `plan`. |
| Qualquer outra intenção (`PICKUP_PLAYER`, `DRIVE_TO`, `NOTIFY_CONTACT`, `CANCEL_TASK`, `SMALL_TALK`, `STATUS_QUERY`) | recusada com o código novo **`R16_NO_REQUESTER`** |
| `clarify` e `negotiate` | não existem sem alguém para perguntar: viram `decline` com `R16_NO_REQUESTER` |
| `outcome` possível | `accept` ou `decline` (ou `reply_only` com `NOOP`, gravado como "nada a fazer") |
| Deslocamento | o plano não move o NPC; muda agenda/estado, e a camada A move |

`next_b_at` depois do plano: +`LW_ACTIVITY_B_INTERVAL_H` (6 h virtuais); +24 h se a decisão foi `NOOP`; agora + 1 tick lento se surgiu ponto de decisão novo.

**Orçamento (I1).** O plano usa `purpose = 'plan'` em `ai_usage` (o valor já está no `CHECK` do delta do ADR 0005; se esta migração vier antes, ela o adiciona). Escopos reservados na mesma transação, em ordem fixa: `global:<YYYY-MM>` → **`plan:global:<YYYY-MM>`** → `npc:<id>:<YYYY-MM-DD>`. O subteto segue o padrão de nome do `voice:global:<YYYY-MM>` do ADR 0005:

| Env | Padrão | Efeito |
|---|---|---|
| `LW_ACTIVITY_B_USE_LLM` | `false` | `false` = plano só por regras |
| `LW_AI_PLAN_MONTHLY_BUDGET_USD` | `2` | teto mensal do plano (escopo `plan:global`); fica dentro do global de `10`, então sobram ao menos 8 para conversa |
| `LW_AI_PLAN_MONTHLY_TOKENS` | `0` (desligado) | teto alternativo em tokens |

Acima do limite suave do ADR 0004 (`LW_AI_SOFT_LIMIT_PCT`, 80% do global), o plano já vai para regras, como `reply` e `summary`. Sem saldo em qualquer escopo ⇒ regras, sem erro.

Para a reserva não dobrar em retentativa, um índice parcial no delta desta migração:

```sql
CREATE UNIQUE INDEX ai_usage_one_open_plan_per_event
  ON ai_usage (inbound_event_id) WHERE purpose = 'plan' AND status IN ('reserved','committed');
```

Uma retentativa encontra a reserva `reserved` da tentativa que caiu e a reusa; uma reserva `committed` só existe se a decisão também foi gravada (mesma T2), e então o passo 1 já termina o job.

## 5. Custo e números de partida (MVP, 100 individualizados)

| Camada | Quantos | Frequência | Jobs/hora virtual |
|---|---:|---|---:|
| A | ~80 | só em mudança de agenda (≈ 6 por dia) | ~20 |
| B | ~15 | 1 a cada 6 h | ~3 (com LLM: ~3 chamadas) |
| C | até 20 | a cada 60 s virtuais | até 1.200 |
| relevância | B + C + quem teve sinal | a cada 15 min | ≤ 140 |

Com `LW_TIME_SCALE=1`, isso é < 1 job por segundo real; com escala 30 (documento §6.6 fala em acelerar o tempo nos testes), ~40 jobs/s, ainda dentro do que um worker Node com Postgres faz, mas **deve ser medido** (D2 do BACKLOG: métrica de atraso de ticks e de fila). Se a fila crescer, o primeiro corte é aumentar `LW_TICK_FAST_S` só para C.

Custo de IA da camada B com LLM: ~3 decisões/hora virtual × custo de um turno do ADR 0004 §10, limitado pelo subteto `plan:global` (§4.5). `layer_c_step` não gasta IA.

## 6. Persistência, reinício e retenção

### 6.1 Reinício

- `citizen_activity` e `activity_jobs` estão no Postgres; Redis não guarda estado de camada.
- Um job `running` de uma instância que caiu fica com lease vencido e volta pelo **reaper** (§4.3), em qualquer instância. Não existe "no start, `running` → `pending`": com duas instâncias, isso devolveria à fila o job que a outra está executando.
- Os jobs são seguros para repetir: A, relevância e C calculam pela hora atual e conferem o estado antes de agir; B é idempotente pelo id do `agent.plan_due` e pela reserva única (§4.5).
- Recuperação de ticks atrasados ⇒ coalescência (§4.1): no máximo um pendente por cidadão e tipo.

### 6.2 Replay

A camada **não** é reconstruída por replay de eventos: é estado derivado, recalculável pelo job `relevance`. Por isso todo handler de evento desta ADR (`activity.promote`, atualização de `signal_at`, enfileiramento de `relevance` por evento) é registrado com `{ replay: false }`, e `agent.plan_due` não tem handler. Um replay não muda `citizen_activity` nem `activity_jobs`. O log de trocas é só auditoria.

### 6.3 Retenção

Os jobs `done` e `skipped` são apagados depois de `LW_ACTIVITY_JOB_RETENTION_H` (24 h reais) pelo laço de manutenção do worker, em lotes (`DELETE ... WHERE id IN (SELECT id ... LIMIT 5000)`), nunca no tick. `dead` fica `LW_ACTIVITY_DEAD_RETENTION_D` (30 dias) para investigação. A idempotência não depende das linhas apagadas, porque as chaves vêm de números de tick e vagas de plano que só crescem (§3.2). `citizen_activity_log` tem poucas linhas (só trocas) e fica `LW_ACTIVITY_LOG_RETENTION_D` (180 dias); particionar por mês fica para quando a métrica pedir. Volume esperado em escala 1: ~30 mil jobs C por dia real, ~1 MB de índice, apagados no dia seguinte.

## 7. Ajustes propostos (não aplicados aqui)

1. **F1-07 (`scheduler.ts`)**: documentar no código que handlers de tick devem ser curtos e só enfileirar, porque rodam todos na transação do tick e uma falha ou espera bloqueia o tick. Aplicar `lock_timeout` e `statement_timeout` locais por transação de tick como padrão (os handlers desta ADR já fazem isso por conta própria, §4.1).
2. **F1-10 (`lw_position_take_cause`)**: registrar no comentário da 0003 que mudanças de posição em lote exigem uma causa por linha; o worker usa um job por cidadão.
3. **ADR 0004**: `Validator` ganha `mode` e `R16_NO_REQUESTER`; intenções de plano no schema zod do modo `plan`; `ReplyComposer` não roda com `channel = 'plan'`. Nenhuma mudança em `agent_decisions` além do valor `'plan'` em `channel`.
4. **CONTRACT**: nada muda. Camada é assunto interno do motor; a ponte continua recebendo só comandos.
5. **BACKLOG**: C4 (rotina fora de cena) passa a ser implementada como `layer_a`; F2-12 (orçamento) ganha o escopo `plan:global` e o índice de reserva única.

## 7b. Implementação (F3-07, PR da migração 0022)

O que entrou e onde difere do texto acima:

- **Migração 0022** (`engine/migrations/0022_camadas_atividade.sql`): as três tabelas, os índices, o trigger "só NPC individualizado" e `agent_decisions.channel` (`turn`/`voice`/`plan`). As linhas nascem e morrem por trigger `AFTER INSERT OR UPDATE OF population_tier ON citizens` (0017): `individual` ganha linha em A; `aggregated` perde a linha, os pendentes viram `skipped` e o log grava `none`. A causa é `demographic:<id>` do evento demográfico da transação (promoção/rebaixamento do #41/#44), senão `citizen:<id>`. O backfill usa `migration:0022_camadas_atividade`.
- **Rotina (C4) vira `layer_a`**: com `LW_ACTIVITY_ENABLED` (padrão `true`) o runtime não registra mais a rotina no tick médio; o job `layer_a` chama `routineStep` (mesmas guardas) por cidadão, com causa `job:<id>`, e agenda `next_a_at` no ETA ou no próximo ponto da agenda. Diferença: `layer_a` também é enfileirado no tick **rápido** (`a:<cidadão>:fast:<n>`), para a chegada não esperar 15 min virtuais (o `routine:arrivals` fazia isso).
- **Volta à rotina depois de algo que não é a rotina** (revisão do #46): `next_a_at` não depende só da próxima borda da agenda. Um trigger puxa `next_a_at` para agora quando a posição do NPC muda por causa que não seja `job:` (tarefa, ponte, admin) e quando uma tarefa de deslocamento dele termina. Depois do passo, se o NPC não está no lugar da agenda, o `layer_a` confere de novo em 15 min virtuais, como o tick médio da rotina fazia. O teste de paridade cobre sábado 10:00 e segunda 18:30 com o Carlos deixado na prefeitura.
- **Sem trava global na relevância**: o job lê os sinais sem trava; só quem vai subir para C pega o advisory `lw:activity:c` (antes da linha); os demais travam só a própria linha. Os passos de C saem em rodízio (quem está há mais tempo sem passo primeiro). Índices parciais em `world_events` cobrem a leitura dos sinais.
- **Camada B desligada por padrão** (`LW_ACTIVITY_B_ENABLED=false`) enquanto não houver LLM nem worker de turno. A infraestrutura está pronta com o planner por regras (`RulePlanner`, sem rede): desempregado ⇒ `SEEK_JOB`, senão `NOOP`. O Validator do plano é `validatePlan` (`src/activity/plan.ts`), separado do Validator do turno; as intenções aceitas ficam registradas na decisão, e aplicar os efeitos (procurar emprego, pedir demissão) fica para o worker de turno.
- **Orçamento**: com `LW_ACTIVITY_B_USE_LLM` e um planner LLM injetado, o job reserva no `PgAiBudget` (`purpose = 'plan'`, escopos `global` → `plan:global` → `npc`), reusa a reserva aberta da mesma vaga na retentativa e **libera** a reserva quando o job vira `dead`. O commit do uso real acontece logo depois da T2 (não dentro dela); uma queda entre as duas deixa a reserva para o `expireStale`.
- **Ordem de travas** (corrigida no follow-up do #46, §7c): **cidadão → `lw:activity:c` → linha de `citizen_activity`**. O gatilho de posição (`lw_activity_position_changed`) trava o cidadão (a linha que muda) e depois a linha de camada; por isso a promoção para C (por evento e pelo job `relevance`), o job `layer_a` e a T2 do plano da camada B travam o cidadão antes da linha. A versão anterior (camada → cidadão) fechava um ciclo com o gatilho.

## 7c. Follow-ups de desempenho e robustez (revisão do #46)

- **Relevância abaixo de 5 ms por NPC.** Meta da revisão: 1000 NPCs e um jogador mandando `player.position` a cada 1 s. Medido em `test/activity-perf.test.ts` (grupo `mundo`), com 24 h de posições (86 400 linhas), Postgres do docker-compose sem outra carga. Os números são de relógio de parede e dependem da máquina: o teste só reprova acima da meta com `LW_PERF_ASSERT=1` (opt-in); sem ela, registra os números em `[perf]` e confere só o que é determinístico (revisão do #61, B2).

  | Medida | Antes (main) | Depois |
  |---|---|---|
  | `readSignals` por NPC, sem cache (média / p95) | 4,55 / 5,07 ms | 1,74 / 2,05 ms |
  | `readSignals` por NPC, com o cache da passada | — | 0,67 / 0,76 ms |
  | Passada do worker, 1000 jobs `relevance`, 4 vagas de C | 6,57 ms por NPC | 2,56 ms por NPC |

  O que mudou:
  - **Posições dos jogadores lidas uma vez por passada** (`PassCache` no `JobContext`). A consulta é uma varredura solta no índice da 0009 (`(payload->>'citizenid', ingest_seq DESC) WHERE type = 'player.position'`): pula de jogador em jogador e lê só a última linha de cada um. O custo cresce com o número de jogadores, não com o histórico. Antes, cada NPC fazia um `DISTINCT ON` sobre todas as posições da janela.
  - **O cache guarda a última posição de cada jogador com a hora virtual dela**, e cada job filtra pela própria janela. Assim ele acerta mesmo com o relógio de produção andando entre um job e outro (na primeira versão a chave era o início da janela, e quase nunca acertava; revisão do #61). A leitura usa o pool, fora da transação dos jobs; se falhar, os jobs que a aguardam voltam pela retentativa normal.
  - **Uma consulta de sinais por NPC:** posição lógica e presença física entram na mesma consulta dos sinais (antes eram três). Ela é preparada (nome fixo, `lw_activity_read_signals`): o plano fica na conexão e não é refeito a cada NPC.
  - **Uma ida e volta a menos no caminho comum:** quem fica na camada ou desce grava o escore e trava a linha com um `UPDATE ... RETURNING`. Subir para C continua pela ordem cidadão → trava de C → linha.
  - **Worker:** os jobs curtos (A, C e relevância) são reivindicados 8 por vaga numa passada e rodam com a mesma concorrência; o reaper confere antes, com uma leitura, se há lease vencido.
  - **Índice que nunca existiu:** a 0022 tentou criar `world_events_player_position_idx` por `virtual_time`, mas esse nome já era do índice da 0009, e o `IF NOT EXISTS` pulou. A consulta nova não precisa dele. Corrigido na 0029 (#62), que cria o índice como `world_events_player_position_vt_idx`; um teste de arquitetura reprova nomes de índice repetidos entre migrações.
- **Presença sem sinal (`LW_NPC_PRESENCE_TIMEOUT_MIN`, padrão 30 min reais).** O NPC cujo último `npc.entity.state` não é `dematerialized`, sem sinal da ponte há mais que o timeout, **sem tarefa não terminal** e **sem indício de entidade no mundo** fica com presença `unknown` (`src/domain/routine/guards.ts`). Indícios que seguram a presença como materializada (revisão do #61, B1), porque a ponte não manda sinal periódico de entidade parada:
  - o último estado é terminal (`ped_dead`, `vehicle_destroyed`, `stuck`) ou `player_entered_vehicle`: só um dematerialize bem-sucedido tira a entidade (CONTRACT §2);
  - a última tarefa física do NPC terminou com `npc.dematerialize` sem ok (`passenger_aboard`, `when_hidden` com jogador por perto): o motor marca `params.dematerialize_failed` na tarefa;
  - a última posição de algum jogador, recebida dentro do timeout, está a até `LW_MATERIALIZE_RADIUS_M` (padrão 300 m) das últimas `coords` da entidade.

  Esses ramos só rodam para quem já está sem sinal recente.
  - A rotina (`layer_a` e o tick médio) e a relevância tratam `unknown` como não materializado: a rotina volta a agir. Com as camadas desligadas, o tick da rotina usa a mesma configuração (timeout e raio) e grava o mesmo aviso.
  - O job `layer_a` (ou o tick da rotina sem as camadas) grava o evento `npc.presence_unknown` (id = md5 do último sinal: um por episódio, mesmo com o job repetido ou duas instâncias) e, só na primeira vez, o alerta `physical.presence_unknown` em `system_alerts`, mais um `warn` no log.
  - **Nunca** vale para NPC com tarefa ativa: aí ele continua materializado, por mais velho que seja o sinal.
  - A ponte remove NPC ocioso sem tarefa em `lw_npc_idle_ttl_s` (300 s) e avisa com `dematerialized`; passar de 30 min sem aviso é perda de sinal.
  - O painel mascara o evento novo por padrão (tipo interno do motor, fora da lista de campos do contrato).
  - **Diferença para a densidade (F3-08).** `tasks/density.ts` conta a vaga da região pela situação física da TAREFA, até 24 h depois de encerrada: um teto conservador do que a ponte pode ter no mundo. A presença responde outra pergunta (a rotina pode mover a posição lógica?) e se apoia no sinal da entidade, com o timeout. As duas podem divergir: um NPC `unknown` ainda pode ocupar vaga até o dematerialize da tarefa. A divergência é a favor da cautela nas duas, então não foram unificadas.
- **Ordem de travas cidadão → camada.** O teste de concorrência (`test/activity-followups.test.ts`) liga a camada B só no teste e para a T2 do plano entre as duas travas. Com a ordem antiga (camada → cidadão), o gatilho de posição fecha um ciclo com a T2 e o Postgres derruba uma das duas (40P01): o teste de controle mostra o deadlock, e o teste principal falha se a ordem voltar. A ordem foi alinhada para cidadão primeiro em todos os caminhos (§7b, "Ordem de travas").
  - **Exceção na promoção para C:** a linha da vítima (o NPC de menor escore em C, que desce para abrir vaga) é travada sem passar pelo cidadão dela. Para não fechar ciclo com uma transação que já segura essa linha (por exemplo, o gatilho de posição ao mover a vítima), a escolha usa `FOR UPDATE SKIP LOCKED` e tenta a próxima. E a promoção sai cedo, antes da trava de C, quando o NPC já está em C (revisão do #61).

- **Índice por `virtual_time` de `player.position`: corrigido na 0029.** A 0022 pediu `CREATE INDEX IF NOT EXISTS world_events_player_position_idx ... (virtual_time)`, mas esse nome já era do índice da 0009 (por `citizenid` e `ingest_seq`), e o `IF NOT EXISTS` pulou a criação sem erro. A 0029 cria o índice com o nome `world_events_player_position_vt_idx`; o da 0009 não muda. `test/arch/migration-index-names.test.ts` reprova nomes de índice repetidos entre migrações.

## 8. Casos de teste (Given / When / Then)

Vitest contra Postgres do docker-compose, relógio virtual controlado pelo teste (`VirtualClock` falso), `TickScheduler.runDue()` e o worker chamados à mão.

### Agendamento, fila e idempotência
- **ACT-01** Given 100 cidadãos em A com `next_a_at` no passado. When um tick `medium`. Then 100 jobs `layer_a` pendentes; o tick termina e `world_ticks.last_tick_no` avança.
- **ACT-02** Given ACT-01. When o mesmo tick é reexecutado (simulando falha em outro handler e retry). Then continuam 100 jobs (dedupe), nenhum duplicado.
- **ACT-03** Given motor parado por 10 h virtuais. When `runDue` recupera 40 ticks `medium`. Then no máximo **um** job `layer_a` pendente por cidadão; quando ele roda, o estado calculado é o da hora virtual atual.
- **ACT-04** Given um job `layer_a` que lança erro sempre. When o worker roda. Then o job vai a `dead` após 5 tentativas, `activity.job_dead` é gravado, e os ticks seguintes continuam rodando (o relógio não para).
- **ACT-05** Given um handler de tick que falha. Then o tick é desfeito inteiro e nenhum job daquele tick existe (exatamente uma vez do F1-07 preservado).
- **ACT-06** (B1) Given um job `layer_a` de Carlos em `running`, com a transação de trabalho aberta e segurando o lock da linha do job. When um tick `medium` roda. Then o tick termina sem esperar (tempo < `statement_timeout`), o job `running` não muda, e existe um novo `layer_a` pendente de Carlos, que só é pego depois que o primeiro fecha.
- **ACT-07** (B1) Given uma seleção de handler que traz o mesmo cidadão duas vezes (fixture com `JOIN` que duplica). When o tick roda. Then um único job para ele e o tick não falha com "cannot affect row a second time".
- **ACT-08** (B1) Given outra transação segurando, sem confirmar, um `INSERT` em `activity_jobs` com a mesma `dedupe_key` que o tick vai gerar. When o tick roda. Then o handler falha em ≤ `LW_ACTIVITY_TICK_LOCK_TIMEOUT_MS` + margem, o tick é desfeito e `lock_timeout`/`statement_timeout` voltam ao valor anterior na conexão; na passada seguinte, sem o bloqueio, o tick passa.
- **ACT-09** (I2) Given duas instâncias (`instance_id` diferentes) com workers sobre o mesmo banco. When 200 jobs pendentes. Then cada job é executado e fechado uma vez; nenhuma instância devolve à fila um job `running` da outra. When a instância 1 morre no meio de um job. Then o job volta a `pending` só depois de `locked_until`, pelo reaper da instância 2, e a gravação tardia da instância 1 (simulada) faz 0 linhas e rollback.

### Camada A (tempo, não contagem)
- **ACT-10** Given cidadão `in_transit` com ETA 08:20. When um job roda com o relógio às 08:30. Then está `at_place` no destino, com `position_caused_by = 'job:<id>'`.
- **ACT-11** Given o mesmo cidadão. When processar 1 job às 09:00 **ou** 4 jobs às 08:15, 08:30, 08:45, 09:00. Then o estado final é o mesmo.
- **ACT-12** Given cidadão dormindo até 06:30. Then `next_a_at = 06:30` e nenhum job é criado entre 23:00 e 06:30.
- **ACT-13** Given 3 cidadãos com destino na mesma hora. Then cada um é movido no seu job (sem `UPDATE` em lote; nenhum erro de causa ausente).

### Relevância e camadas
- **ACT-20** Given Carlos em A. When `phone.message.inbound` para o número dele. Then Carlos em C na hora, com `layer_caused_by = 'event:<id>'` e linha no log.
- **ACT-21** Given Carlos em C sem conversa há 5 min. When tick `medium`. Then continua em C (dwell mínimo de 10 min).
- **ACT-22** Given Carlos em C, materializado, sem conversa há 30 min. When tick `medium`. Then continua em C (materializado não desce).
- **ACT-23** Given Carlos desmaterializado, sem sinais há 30 min. Then desce para B; depois de 60 min em B sem sinais, desce para A.
- **ACT-24** Given `LW_ACTIVITY_C_MAX=2` e 2 NPCs em C não materializados. When um terceiro recebe mensagem. Then o terceiro entra em C e o de menor escore desce para B.
- **ACT-25** Given 2 NPCs em C, ambos materializados, `C_MAX=2`. When um terceiro recebe mensagem. Then entra mesmo assim e `activity_c_over_cap` = 1.
- **ACT-24b** (menor) Given `C_MAX=1`, C vazio. When duas mensagens para NPCs diferentes chegam em transações simultâneas. Then só um entra em C pela vaga; o outro desce o de menor escore ou conta `over_cap`, nunca dois por vaga sem a métrica (advisory lock).
- **ACT-26** Given escore oscilando entre 55 e 62 a cada tick. Then no máximo uma troca de camada por dwell (sem flapping).
- **ACT-27** Given cidadão rebaixado para coorte (ADR 0006). Then não tem linha em `citizen_activity`, seus pendentes estão `skipped`, o log tem `to_layer = 'none'`, e nenhum job novo é criado para ele.
- **ACT-28** (I4) Given um banco com o seed atual (Carlos, Marta, Lucas e um jogador). When a migração roda. Then os três NPCs têm linha em A com `layer_caused_by = 'migration:000X_camadas_atividade'` e `next_a_at` = hora virtual atual; o primeiro tick `medium` cria `layer_a` para Carlos; o jogador não tem linha. When se tenta inserir uma linha para o jogador. Then o trigger recusa. When um NPC novo é inserido em `citizens`. Then ganha linha em A.
- **ACT-29** (I4) Given Carlos em A. When mensagem (→C), 10 min sem sinal e desmaterializado (→B), 60 min sem sinal (→A), rebaixamento para coorte e re-promoção. Then o `citizens.id`, as memórias e as tarefas de Carlos são os mesmos do início; o log tem toda a sequência em ordem, terminando em `none` → `A`.

### Camada B
- **ACT-30** Given 30 cidadãos devidos em B e `B_MAX_PER_SLOW_TICK=10`. When um tick `slow`. Then 10 jobs, os de maior relevância; os outros no próximo tick.
- **ACT-31** Given orçamento de IA esgotado. When um job `layer_b_plan`. Then usa o parser por regras e grava a `Decision` normalmente.
- **ACT-32** Given job `layer_b_plan` repetido para a mesma vaga. Then um único `agent.plan_due` e uma única `agent_decisions` (UNIQUE do `inbound_event_id`).
- **ACT-33** (B2) Given `LW_ACTIVITY_B_USE_LLM=true` e um job `layer_b_plan` que cai depois da reserva e da chamada ao LLM, antes da T2. When o job é retomado (reaper) e roda de novo. Then o id do `agent.plan_due` é o mesmo, existe **uma** linha `ai_usage` aberta para ele (reusada, não duplicada), `used_micro_usd` dos três escopos subiu uma vez só, e existe uma `agent_decisions` com `channel = 'plan'`.
- **ACT-34** (I1) Given `LW_AI_PLAN_MONTHLY_BUDGET_USD=2`, global `10`, e planos com LLM até esgotar `plan:global`. When chega uma mensagem de jogador que precisa de LLM (`purpose = 'intent'`). Then a reserva de `intent` passa (o global ainda tem ≥ 8) e os planos seguintes caem para regras com `ai.budget_exhausted` do escopo `plan:global`.
- **ACT-35** (B2) Given um plano cujo parser propõe `PICKUP_PLAYER`. Then a decisão é `decline` com `R16_NO_REQUESTER`, zero tarefas, zero `phone.send_message`. Given um plano que proporia `clarify`. Then vira `decline` com `R16_NO_REQUESTER`.

### Camada C
- **ACT-36** (I1) Given 20 NPCs em C e `LW_LLM_ENABLED=true`. When 60 ticks `fast` e todos os `layer_c_step` rodam. Then zero linhas novas em `ai_usage` e zero chamadas ao cliente de IA falso.

### Persistência, replay e formato
- **ACT-40** Given jobs `running` e camadas gravadas. When reiniciar o motor e o lease vencer. Then os `running` voltam a `pending` pelo reaper, camadas iguais, e o próximo tick continua do último registrado.
- **ACT-41** (I4) Given eventos que promoveram Carlos para C. When `replayEvents` reconstrói as projeções. Then `citizen_activity`, `citizen_activity_log` e `activity_jobs` ficam idênticos ao antes do replay (handlers com `replay: false`; `agent.plan_due` sem handler).
- **ACT-42** (I4) Given as três tabelas. When se grava causa `'tick'`, `'Event:x'`, `'event: x'` ou `''` em `citizen_activity.layer_caused_by`, `citizen_activity_log.caused_by` e `activity_jobs.caused_by`. Then as três recusam por `CHECK`; `'tick:medium:12'`, `'job:42'` e `'admin:ana'` passam. When `citizen_activity_log.to_layer = 'D'`. Then recusa.

## 9. Riscos

| Risco | Impacto | Mitigação |
|---|---|---|
| Handler de tick lento, com erro ou esperando lock bloqueia o relógio (todos na mesma transação) | Mundo para | Handlers só enfileiram com `LIMIT` e `DO NOTHING`; timeouts locais obrigatórios; trabalho no worker; mesmo limite proposto ao F1-07 |
| Dois workers no mesmo job | Efeito duplicado | Lease por job com `locked_by`; fechamento condicionado ao lease; jobs idempotentes |
| Fila de jobs cresce com escala de tempo alta | Atraso de simulação | Coalescência; métricas de atraso; aumentar intervalos de C; mais workers |
| Tabela de jobs cresce sem fim | Disco e índices | Retenção em lote (§6.3); chaves monotônicas permitem apagar |
| Pesos do escore mal calibrados | NPC "dorme" quando devia reagir | Subida por evento não depende do escore do tick; pesos em config; métricas por camada |
| Limite de C impede interação | Jogador ignorado | Interação com jogador nunca é negada por limite; só mede `over_cap` |
| Camada B com LLM gasta demais ou come o orçamento das conversas | Orçamento | Subteto `plan:global`; limite suave do ADR 0004; `B_MAX_PER_SLOW_TICK`; regras como padrão |
| Divergência entre camada e estado físico | NPC em B ainda materializado | C→B só com NPC desmaterializado (ADR 0002 manda o estado) |
| **Dependência do ADR 0006 (PR #13)** ainda não aprovado | Regras de `population_tier`, rebaixamento e re-promoção podem mudar | Antes da 0006, a regra é "todo NPC" (trigger da §3.5); os pontos de contato são só o trigger e a transação de rebaixamento/promoção, revisados quando a 0006 entrar |

## 10. Consequências

- O agendador do F1-07 fica como está; as camadas plugam handlers curtos e um worker próprio, seguro com várias instâncias.
- C4 (rotina fora de cena) já nasce como camada A baseada em tempo, o que torna o slice do Carlos resistente a reinício e a ticks atrasados.
- O plano da camada B reusa o pipeline do ADR 0004 inteiro, com um evento sintético e um modo do `Validator`, sem esquema paralelo de decisão.
- O custo de IA passa a ser proporcional ao número de NPCs em B, com subteto próprio; C não gasta IA pelo tick.
