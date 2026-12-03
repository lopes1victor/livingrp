# ADR 0007 — Camadas de atividade (A/B/C) e ticks por relevância

- Status: **proposto** (spike para F3-07; Fase 3)
- Data: 2026-12-03
- Contexto no plano: PLAN.md §3 (tempo virtual com ticks rápidos/médios/lentos; custo de IA limitado), §5 itens 2, 4 e 6; documento §5.3 (camadas A, B e C; promoção e rebaixamento sem perder identidade), §5.5 (10–20 NPCs físicos), §12 (fora do raio de relevância o deslocamento é abstrato), §15 (frequências por benchmark; "não rodar IA generativa para todas as pessoas por tick"; escalonar por relevância, proximidade, importância e prioridade).
- Encaixa em: agendador de ticks do PR do F1-07 (branch `feat/F1-07-eventos-relogio`: `engine/src/clock/scheduler.ts`, tabela `world_ticks` da migração 0002); ADR 0002 (orquestrador físico: materializa e desmaterializa); ADR 0004 (agente: `IntentParser`, `Validator`, orçamento de IA); ADR 0006 (`population_tier`: só `individual` participa).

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
| **Exatamente uma vez** por `(tipo, número)` | `UPDATE world_ticks ... WHERE last_tick_no = N-1` e **todos os handlers na mesma transação** | Um handler que falha desfaz o tick inteiro e o tick é tentado de novo na próxima passada: **um NPC com problema travaria o relógio de todos**. |
| Recuperação de ticks atrasados em ordem, até `maxCatchUp=100` por passada | `runDue` | Depois de o motor ficar parado, centenas de ticks rodam em sequência rápida; handler caro vira gargalo. |
| Um agendador ativo entre instâncias | lease no Redis | Handlers não precisam de trava própria contra outra instância. |

### 1.3 Detalhe do esquema que limita escrita em lote

A migração 0003 (F1-10) exige causa em toda mudança de `logical_position`: quem escreve faz `set_config('lw.position_cause', ..., true)`, e o trigger `lw_position_take_cause` **limpa a variável depois de cada linha**. Um `UPDATE` em lote que mova vários cidadãos falha na segunda linha. Portanto, mover cidadãos é sempre **um por vez** (ou um `set_config` por linha), o que reforça a decisão 2 abaixo.

## 2. Decisões

1. **Camada é estado persistido por cidadão** (`citizen_activity`), calculado por um **escore de relevância** com histerese; muda por evento (subir) ou por tick médio (descer).
2. **Handlers de tick só enfileiram.** Dentro da transação do tick, cada handler faz SQL limitado e determinístico: escolhe quem está "devido" e insere jobs idempotentes em `activity_jobs`. O trabalho de cada NPC roda fora do tick, num worker, **uma transação por job**. Nenhuma chamada a LLM, HTTP ou ponte dentro do tick.
3. **Simulação da camada A é baseada em tempo, não em contagem de ticks**: cada job calcula o estado a partir da hora virtual (agenda, ETA), então juntar ou pular ticks atrasados não muda o resultado.
4. **Camada B tem orçamento e concorrência próprios** e usa o pipeline do ADR 0004 (regras por padrão, LLM opcional sob `ai_budget_counters`).
5. **Camada C é limitada** (`LW_ACTIVITY_C_MAX`, padrão 20) e só desce quando o NPC não está materializado (ADR 0002).
6. **Rebaixados para a coorte** (`population_tier = 'aggregated'`, ADR 0006) **não têm camada**: não geram job nenhum.

## 3. Modelo

### 3.1 Tabelas (delta proposto, migração `000X_camadas_atividade.sql`)

Placeholder de número: 0002, 0004 e 0005 estão reservadas; o número real sai na implementação.

```sql
CREATE TABLE citizen_activity (
  citizen_id      uuid PRIMARY KEY REFERENCES citizens (id) ON DELETE CASCADE,
  layer           text NOT NULL CHECK (layer IN ('A','B','C')),
  relevance       numeric(6,2) NOT NULL DEFAULT 0 CHECK (relevance >= 0),
  -- Motivo da camada atual ('event:<uuid>', 'tick:medium:<n>', 'admin:<user>', 'task:<uuid>').
  layer_caused_by text NOT NULL CHECK (length(layer_caused_by) > 0),
  layer_since     timestamptz NOT NULL,           -- hora virtual da última troca
  -- Próximas execuções devidas por camada, em hora virtual. NULL = nada agendado.
  next_a_at       timestamptz,
  next_b_at       timestamptz,
  -- Camada fixada por admin ou teste (ignora o escore enquanto não for NULL).
  pinned_layer    text CHECK (pinned_layer IN ('A','B','C')),
  updated_at      timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX citizen_activity_layer_idx ON citizen_activity (layer);
CREATE INDEX citizen_activity_next_a_idx ON citizen_activity (next_a_at) WHERE next_a_at IS NOT NULL;
CREATE INDEX citizen_activity_next_b_idx ON citizen_activity (next_b_at) WHERE next_b_at IS NOT NULL;

-- Histórico das trocas de camada (auditoria e métricas de "flapping").
CREATE TABLE citizen_activity_log (
  id          bigserial PRIMARY KEY,
  citizen_id  uuid NOT NULL REFERENCES citizens (id) ON DELETE CASCADE,
  from_layer  text,
  to_layer    text NOT NULL,
  relevance   numeric(6,2) NOT NULL,
  caused_by   text NOT NULL,
  virtual_time timestamptz NOT NULL,
  changed_at  timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE TABLE activity_jobs (
  id            bigserial PRIMARY KEY,
  -- Idempotência: um job por (cidadão, tipo, tick). Reenfileirar o mesmo tick não duplica.
  dedupe_key    text NOT NULL UNIQUE,            -- ex.: 'a:<citizen>:medium:<tick_no>'
  citizen_id    uuid NOT NULL REFERENCES citizens (id) ON DELETE CASCADE,
  kind          text NOT NULL CHECK (kind IN ('layer_a','layer_b_plan','layer_c_step','relevance')),
  virtual_time  timestamptz NOT NULL,            -- instante virtual que o job representa
  caused_by     text NOT NULL,                   -- 'tick:<kind>:<n>' ou 'event:<uuid>'
  status        text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','running','done','skipped','failed','dead')),
  attempts      smallint NOT NULL DEFAULT 0,
  not_before    timestamptz NOT NULL DEFAULT now(),  -- tempo REAL (backoff)
  last_error    text,
  created_at    timestamptz NOT NULL DEFAULT now(),
  finished_at   timestamptz
);

-- Fila do worker: pendentes por ordem de prioridade de camada e hora virtual.
CREATE INDEX activity_jobs_pending_idx ON activity_jobs (kind, virtual_time) WHERE status = 'pending';
-- No máximo um job pendente/rodando por (cidadão, tipo): o mais novo substitui o antigo (coalescência).
CREATE UNIQUE INDEX activity_jobs_one_open_per_kind
  ON activity_jobs (citizen_id, kind) WHERE status IN ('pending','running');
```

Linhas de `citizen_activity` existem **só** para `kind = 'npc' AND population_tier = 'individual'` (ADR 0006). Promoção cria a linha em `A`; rebaixamento apaga a linha (o histórico fica em `citizen_activity_log`). Antes do ADR 0006 ser implementado, a regra é "todo `npc` vivo".

### 3.2 Escore de relevância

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

Os pesos ficam em config (`LW_ACTIVITY_WEIGHTS`, JSON validado por zod) e serão ajustados por benchmark (documento §15).

### 3.3 Escore → camada (com histerese)

| Transição | Condição |
|---|---|
| → **C** | `relevance >= 60` (sobe na hora, por evento) e há vaga em `LW_ACTIVITY_C_MAX` |
| C → B | `relevance < 40` **e** há pelo menos `LW_ACTIVITY_C_MIN_DWELL_MIN` (10 min virtuais) em C **e** o NPC não está materializado |
| → **B** | `30 <= relevance < 60`, ou ponto de decisão pendente |
| B → A | `relevance < 20` e `LW_ACTIVITY_B_MIN_DWELL_MIN` (60 min virtuais) em B |

Sem vaga em C, ficam os de maior escore; o resto continua em B e conta na métrica `activity_c_wanted`. Os limiares diferentes na subida e na descida evitam ficar trocando de camada (flapping). `pinned_layer` ignora tudo isso (testes e admin).

## 4. Como cada camada usa os ticks

```
evento da ponte ─────────────► sobe para C na hora (upsert citizen_activity, log)
                                          │
tick fast   (60 s virtuais)  ─► enfileira layer_c_step para quem está em C
tick medium (15 min virtuais)─► recalcula relevância (job 'relevance' em lote limitado)
                               ► desce C→B e B→A quando a histerese permite
                               ► enfileira layer_a para quem tem next_a_at <= agora
tick slow   (1 h virtual)    ─► enfileira layer_b_plan para quem tem next_b_at <= agora (até o limite por tick)
tick demographic (1 dia)     ─► nada aqui (ADR 0006 / F3-03)
                                          │
                     worker(s) ◄──────────┘  uma transação por job; retry com backoff; "dead" depois de N tentativas
```

### 4.1 Handlers registrados (na transação do tick)

Todos com `LIMIT` e só SQL; nenhum loop por NPC em TypeScript com I/O externo.

| Tick | Nome | Faz |
|---|---|---|
| `fast` | `activity.c.enqueue` | `INSERT INTO activity_jobs (...) SELECT ... FROM citizen_activity WHERE layer = 'C' ON CONFLICT DO NOTHING` (dedupe `c:<citizen>:fast:<n>`) |
| `medium` | `activity.relevance.enqueue` | um job `relevance` por cidadão com sinal novo desde o último cálculo, até `LW_ACTIVITY_RELEVANCE_BATCH` (padrão 500) |
| `medium` | `activity.a.enqueue` | jobs `layer_a` para `next_a_at <= tick.virtualTime`, até `LW_ACTIVITY_A_BATCH` (padrão 1000) |
| `slow` | `activity.b.enqueue` | jobs `layer_b_plan` para `next_b_at <= tick.virtualTime`, ordenados por relevância, até `LW_ACTIVITY_B_MAX_PER_SLOW_TICK` (padrão 10) |

Como os handlers só inserem com `ON CONFLICT DO NOTHING`, o tick é curto, determinístico e não falha por causa de um NPC específico. Se o mesmo tick for reexecutado (falha em outro handler), os inserts são idempotentes pela `dedupe_key`.

**Coalescência:** o índice `activity_jobs_one_open_per_kind` impede dois jobs abertos do mesmo tipo para o mesmo cidadão. Na recuperação de ticks atrasados, o handler faz `ON CONFLICT (citizen_id, kind) WHERE status = 'pending' DO UPDATE SET virtual_time = EXCLUDED.virtual_time, dedupe_key = EXCLUDED.dedupe_key, caused_by = EXCLUDED.caused_by` — o job pendente passa a representar o tick mais recente, em vez de empilhar cem jobs para o mesmo NPC. Isso só é correto porque a camada A é baseada em tempo (decisão 3).

### 4.2 Worker

- Pega jobs com `SELECT ... FOR UPDATE SKIP LOCKED`, por prioridade de tipo (`layer_c_step` > `relevance` > `layer_a` > `layer_b_plan`) e `virtual_time`.
- Cada job numa transação própria, com `set_config('lw.position_cause', 'job:<id>', true)` antes de mover o cidadão.
- Falha ⇒ `attempts + 1`, `not_before = now() + backoff`; depois de `LW_ACTIVITY_JOB_MAX_ATTEMPTS` (5) ⇒ `dead` + evento de alerta. **O relógio do mundo não para** por causa disso (PLAN §5 item 6: falha registrada, não estado zumbi).
- Concorrência por tipo configurável (`LW_ACTIVITY_WORKERS_A=4`, `_B=2`, `_C=4`); B também limitado pelo orçamento de IA.

### 4.3 O que cada job faz

**`layer_a` (regras, sem IA)** — calcula "onde o cidadão deveria estar e o que deveria estar fazendo agora" a partir da agenda (`citizens.schedule`, `occupations.schedule`) e da hora virtual:
1. Se está `in_transit` e `eta_virtual <= agora` ⇒ chega (`at_place` no destino).
2. Se a agenda diz outro lugar e não há tarefa de deslocamento ativa (`tasks_one_active_movement_per_citizen`) ⇒ cria deslocamento abstrato com ETA coerente (C4 do BACKLOG).
3. Necessidades simples (sono, refeição) e despesas diárias ficam no tick lento via ledger (C5), não aqui.
4. Grava `next_a_at` = próximo ponto de mudança da agenda (não "daqui a 15 min"): cidadão parado em casa dormindo não gera job até a hora de acordar.
5. Não gera memória para rotina repetida (o ADR 0004 §9 já resume isso).

**`layer_b_plan` (decisão periódica)** — monta contexto (ADR 0004 §4.2), chama o `IntentParser` (regras por padrão; LLM só se `LW_ACTIVITY_B_USE_LLM=true` e houver orçamento `purpose = "plan"`), passa pelo `Validator` e grava a `Decision`. Exemplos: desempregado decide procurar emprego; com dívida, corta gasto; recebeu proposta, aceita ou recusa. Agenda `next_b_at` (padrão +6 h virtuais; +24 h se nada mudou; imediato se surgiu ponto de decisão).

**`layer_c_step` (interação ativa)** — avança tarefas em andamento (C3), confere prazos de comandos da ponte, decide quando materializar ou desmaterializar (ADR 0002: o motor decide *quando*), processa conversa (ADR 0004/0005). Mensagens do jogador **não esperam** o tick: o evento `phone.message.inbound` já dispara o pipeline na hora; o tick rápido só cuida do que depende de tempo.

**`relevance`** — recalcula o escore, aplica §3.3, grava `citizen_activity` + `citizen_activity_log` quando a camada muda.

### 4.4 Subida imediata por evento

Os handlers de evento do F1-07 (`events/registry.ts`) chamam `promoteToC(citizenId, cause)` para: `phone.message.inbound`/`phone.call.inbound` para número de NPC, criação de tarefa com jogador, `npc.entity.state = materialized`, `voice.session.state = opened`. É um upsert com causa `event:<id>`, na transação do próprio evento. Se não há vaga em C, o NPC de menor escore em C sem entidade materializada desce para B; se todos estão materializados, o novo entra assim mesmo e a métrica `activity_c_over_cap` sobe (interação com jogador nunca é negada por limite de camada).

## 5. Custo e números de partida (MVP, 100 individualizados)

| Camada | Quantos | Frequência | Jobs/hora virtual |
|---|---:|---|---:|
| A | ~80 | só em mudança de agenda (≈ 6 por dia) | ~20 |
| B | ~15 | 1 a cada 6 h | ~3 (com LLM: ~3 chamadas) |
| C | até 20 | a cada 60 s virtuais | até 1.200 |
| relevância | 100 | a cada 15 min, só com sinal novo | ≤ 400 |

Com `LW_TIME_SCALE=1`, isso é < 1 job por segundo real; com escala 30 (documento §6.6 fala em acelerar o tempo nos testes), ~40 jobs/s, ainda dentro do que um worker Node com Postgres faz, mas **deve ser medido** (D2 do BACKLOG: métrica de atraso de ticks). Se a fila crescer, o primeiro corte é aumentar `LW_TICK_FAST_S` só para C.

Custo de IA da camada B com LLM: ~3 decisões/hora virtual × custo de um turno do ADR 0004 §10, limitado pelo mesmo `ai_budget_counters`. Esgotado ⇒ B usa só regras.

## 6. Persistência e reinício

- `citizen_activity` e `activity_jobs` estão no Postgres; Redis não guarda estado de camada.
- Job `running` quando o motor caiu ⇒ no start, volta a `pending` (é idempotente: A é baseada em tempo; B grava a `Decision` com chave `plan:<citizen>:<tick>`; C confere estado antes de agir).
- Recuperação de ticks atrasados ⇒ coalescência (§4.1): no máximo um job aberto por cidadão e tipo.
- A camada **não** é reconstruída por replay de eventos: é estado derivado e recalculável pelo job `relevance`; o log de trocas é só auditoria.

## 7. Ajustes propostos (não aplicados aqui)

1. **F1-07 (`scheduler.ts`)**: documentar no código que handlers de tick devem ser curtos e só enfileirar, porque rodam todos na transação do tick e uma falha bloqueia o tick. Opcional: um `statement_timeout` local por tick (`SET LOCAL statement_timeout`) para que um handler lento falhe rápido.
2. **F1-10 (`lw_position_take_cause`)**: registrar no comentário da 0003 que mudanças de posição em lote exigem uma causa por linha; o worker usa um job por cidadão.
3. **CONTRACT**: nada muda. Camada é assunto interno do motor; a ponte continua recebendo só comandos.
4. **BACKLOG**: C4 (rotina fora de cena) passa a ser implementada como `layer_a`; F2-12 (orçamento) ganha `purpose = "plan"`.

## 8. Casos de teste (Given / When / Then)

Vitest contra Postgres do docker-compose, relógio virtual controlado pelo teste (`VirtualClock` falso) e `TickScheduler.runDue()` chamado à mão.

### Agendamento e idempotência
- **ACT-01** Given 100 cidadãos em A com `next_a_at` no passado. When um tick `medium`. Then 100 jobs `layer_a` pendentes; o tick termina e `world_ticks.last_tick_no` avança.
- **ACT-02** Given ACT-01. When o mesmo tick é reexecutado (simulando falha em outro handler e retry). Then continuam 100 jobs (dedupe), nenhum duplicado.
- **ACT-03** Given motor parado por 10 h virtuais. When `runDue` recupera 40 ticks `medium`. Then no máximo **um** job `layer_a` aberto por cidadão, com `virtual_time` do último tick.
- **ACT-04** Given um job `layer_a` que lança erro sempre. When o worker roda. Then o job vai a `dead` após 5 tentativas, um alerta é gerado, e os ticks seguintes continuam rodando (o relógio não para).
- **ACT-05** Given um handler de tick que falha. Then o tick é desfeito inteiro e nenhum job daquele tick existe (exatamente uma vez do F1-07 preservado).

### Camada A (tempo, não contagem)
- **ACT-10** Given cidadão `in_transit` com ETA 08:20. When um job com `virtual_time` 08:30. Then está `at_place` no destino, com `position_caused_by = 'job:<id>'`.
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
- **ACT-26** Given escore oscilando entre 55 e 62 a cada tick. Then no máximo uma troca de camada por dwell (sem flapping).
- **ACT-27** Given cidadão rebaixado para coorte (ADR 0006). Then não tem linha em `citizen_activity` e nenhum job é criado para ele.

### Camada B
- **ACT-30** Given 30 cidadãos devidos em B e `B_MAX_PER_SLOW_TICK=10`. When um tick `slow`. Then 10 jobs, os de maior relevância; os outros no próximo tick.
- **ACT-31** Given orçamento de IA esgotado. When um job `layer_b_plan`. Then usa o parser por regras e grava a `Decision` normalmente.
- **ACT-32** Given job `layer_b_plan` repetido para o mesmo tick. Then uma única `Decision` (chave `plan:<citizen>:<tick>`).

### Persistência
- **ACT-40** Given jobs `running` e camadas gravadas. When reiniciar o motor. Then `running` volta a `pending`, camadas iguais, e o próximo tick continua do último registrado.

## 9. Riscos

| Risco | Impacto | Mitigação |
|---|---|---|
| Handler de tick lento ou com erro bloqueia o relógio (todos na mesma transação) | Mundo para | Handlers só enfileiram com `LIMIT`; trabalho no worker; `statement_timeout` local proposto ao F1-07 |
| Fila de jobs cresce com escala de tempo alta | Atraso de simulação | Coalescência; métricas de atraso; aumentar intervalos de C; mais workers |
| Pesos do escore mal calibrados | NPC "dorme" quando devia reagir | Subida por evento não depende do escore do tick; pesos em config; métricas por camada |
| Limite de C impede interação | Jogador ignorado | Interação com jogador nunca é negada por limite; só mede `over_cap` |
| Camada B com LLM gasta demais | Orçamento | `B_MAX_PER_SLOW_TICK`, `ai_budget_counters`, regras como padrão |
| Divergência entre camada e estado físico | NPC em B ainda materializado | C→B só com NPC desmaterializado (ADR 0002 manda o estado) |

## 10. Consequências

- O agendador do F1-07 fica como está; as camadas plugam handlers curtos e um worker próprio.
- C4 (rotina fora de cena) já nasce como camada A baseada em tempo, o que torna o slice do Carlos resistente a reinício e a ticks atrasados.
- O custo de IA passa a ser proporcional ao número de NPCs em B e C, não à população.
