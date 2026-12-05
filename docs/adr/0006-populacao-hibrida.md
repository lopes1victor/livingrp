# ADR 0006 — População híbrida: coortes, individualizados, reconciliação e promoção por importância

- Status: **proposto** (spike para F3-01, F3-02, F3-05 e F3-06; Fase 3)
- Data: 2026-12-03 (revisão 3, após a re-revisão do PR #13: P1 chave de promoção por episódio, P2 ordem da migração)
- Contexto no plano: PLAN.md §3 (persistência, idempotência, causalidade), §4 ("Depois: Fase 3"); documento §5 (10% individualizados / 90% estatísticos), §5.4 (promoção sem duplicar; "não apagar personagens com histórias relevantes"), §6 (demografia; §6.3 individualizados migrantes levam vínculos e histórico), §13.5 ("evitar duplicidade na migração de coortes para cidadãos individuais"), §14 (`population_cohorts`, `demographic_events`, `regions`), §16 (teste "soma das coortes + individualizados fecha com a população total"), §17 Fase 3 ("promoção dinâmica de NPCs conforme importância").
- Esquema de partida (no `main`): `0001_esquema_base.sql` e `0003_cidadaos_lugares_veiculos.sql` (#7). Encaixe no agendador do PR #10 (`engine/src/clock/scheduler.ts`, `world_ticks` da 0002, tick `demographic`). Convenções de causa copiadas da `0004` do ledger, já no `main` (#9) (`^[a-z][a-z0-9_]*:\S`, `admin:` para correção manual). **Só propõe deltas**; migração com placeholder `000X`.

## 1. Contexto

O MVP do documento (§5.2, §16) é uma população de **1.000 habitantes: 100 individualizados e 900 estatísticos**, em Los Santos e Sandy Shores. Hoje o motor só conhece cidadãos individuais (`citizens`).

| ID (planilha) | Título | Onde neste ADR |
|---|---|---|
| F3-01 | Coortes estatísticas por região (os 90%) | §3, §4.1 |
| F3-02 | Gerador de individualizados (os 10%) coerente com as coortes | §6 |
| F3-05 | Reconciliação demográfica (coortes + individuais = total) | §5 |
| F3-06 | Promoção de estatístico para individual **conforme importância** | §7 (critério e pontuação), §8 (rebaixamento, como suporte do §5.4) |

Nascimento, morte, envelhecimento e migração (F3-03/F3-04) ficam para outro ADR; o livro e o handler do tick `demographic` (§9) já os comportam.

### 1.1 O que já existe e é reaproveitado

| Já existe | Uso aqui |
|---|---|
| `citizens.kind`, `status`, `region` (o seed do Carlos usa `los_santos`), `birth_date` | Atributos do individualizado. `region` passa a referenciar `regions(code)`. `sex` vira **coluna** (o `traitsSchema` é `.strict()` e não aceita `sex`). |
| `households`, `household_members`, `occupations`, `places` | Família, renda/emprego e casa do individualizado gerado. |
| Padrão do ledger (soma por constraint trigger diferido, só inserção, `idempotency_key` única, `created_xact`) | **Mesmo padrão** no livro demográfico (§4.3). |
| Tick `demographic` do PR #10 (`LW_TICK_DEMOGRAPHIC_S = 86400`, exatamente uma vez por `UPDATE world_ticks ... WHERE last_tick_no = N-1`, handlers na transação do tick) | Fluxos, rebalanceamento e disparo da reconciliação (§9). |
| Seed do Carlos (`engine/src/seed/carlos.ts`: Carlos, Marta, Lucas) | Passa a emitir eventos `seed` (§4.4). |

## 2. Decisões em uma frase cada

1. A população é um **livro demográfico de dupla entrada**: cada pessoa está em exatamente um estoque (uma célula de coorte **ou** um cidadão individual numa região), e toda mudança é um evento só de inserção cujos movimentos fecham.
2. **Coortes** são células inteiras `região × faixa etária × sexo × faixa de renda × situação de trabalho`.
3. O **total** é derivado dos movimentos. Contagens guardadas (`size`, `population_tier`, `region`, `status`) só mudam na transação de um evento, e o COMMIT confere que batem com os movimentos.
4. **Promoção por importância**: eventos do mundo geram **pedidos pontuados**; ao passar do limiar, uma pessoa sai de uma célula e vira cidadão, na mesma transação. **Rebaixamento nunca apaga**.
5. O **gerador** cria individualizados por **domicílio**, com PRNG semeado por `(semente, região, n)`.
6. Jogadores (`kind = 'player'`) **não** contam.

## 3. Coortes

| Dimensão | Valores | Motivo |
|---|---|---|
| `region_code` | `los_santos`, `sandy_shores` (MVP) | documento §16; migração §6.3 |
| `age_band` | `0_4`, `5_14`, `15_24`, `25_34`, `35_44`, `45_54`, `55_64`, `65_plus` | escola, trabalho, aposentadoria, fertilidade |
| `sex` | `f`, `m` | natalidade (F3-03) |
| `income_band` | `none`, `low`, `mid`, `high` | demanda e voto; limites em `LW_POP_INCOME_BANDS` (centavos/mês) |
| `work_status` | `child`, `student`, `employed`, `unemployed`, `inactive`, `retired` | mercado de trabalho |

384 células por região. Escolaridade e composição familiar ficam fora do MVP (sem consumidor). Contagens inteiras; frações dos fluxos (F3-03) acumulam em `carry`.

## 4. Deltas de esquema (migração `000X_populacao_hibrida.sql`)

Placeholder: 0002 (PR #10) e 0005 (complemento do F1-10) estão reservadas; a 0004 é o ledger, já no `main`. SQL ilustrativo.

**Ordem obrigatória dentro da migração** (ela roda sobre um banco que já tem a 0001, a 0003, a 0004 e o seed do Carlos aplicados):

| Passo | O que | Por quê nessa ordem |
|---|---|---|
| 1 | `lw_caused_by_ok`, `regions`, FKs de região, `population_cohorts`, `demographic_events`, `demographic_moves` (§4.1, §4.2), **sem** guardas nem triggers | o backfill precisa das tabelas |
| 2 | `ALTER TABLE citizens ADD COLUMN` (`sex`, `population_tier`, `aggregated_in_cohort`, `demotion_locked_reason`), sem `CHECK` | colunas novas nascem NULL |
| 3 | Backfill (§4.1): `sex` dos npc do seed, `population_tier = 'individual'`, eventos `seed:backfill` com os movimentos | com os guardas já criados, o próprio backfill seria recusado por falta de `lw.demographic_event` |
| 4 | `CHECK`s de `citizens` (inclusive `region NOT NULL` para npc) | só valem depois do backfill |
| 5 | Guardas `BEFORE` e constraint triggers de R2/R3 e de soma (§4.3), trigger de default de `population_tier` | daqui em diante, nada muda contagem sem evento |

Tudo numa transação só: se qualquer passo falha, a migração inteira volta. Teste MIG-01 (§11).

### 4.1 `regions`, `population_cohorts`, `citizens`

```sql
CREATE FUNCTION lw_caused_by_ok(c text) RETURNS boolean
LANGUAGE sql IMMUTABLE AS $$ SELECT c ~ '^[a-z][a-z0-9_]*:\S' $$;

CREATE TABLE regions (
  code text PRIMARY KEY CHECK (code ~ '^[a-z0-9_]+$'),
  name text NOT NULL CHECK (length(btrim(name)) > 0),
  created_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO regions (code, name) VALUES ('los_santos','Los Santos'), ('sandy_shores','Sandy Shores')
ON CONFLICT (code) DO NOTHING;

-- Único dado existente é 'los_santos': valida já.
ALTER TABLE citizens   ADD CONSTRAINT citizens_region_fk   FOREIGN KEY (region) REFERENCES regions (code);
ALTER TABLE households ADD CONSTRAINT households_region_fk FOREIGN KEY (region) REFERENCES regions (code);
ALTER TABLE places     ADD CONSTRAINT places_region_fk     FOREIGN KEY (region) REFERENCES regions (code);

CREATE TABLE population_cohorts (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  region_code text NOT NULL REFERENCES regions (code),
  age_band    text NOT NULL CHECK (age_band IN ('0_4','5_14','15_24','25_34','35_44','45_54','55_64','65_plus')),
  sex         text NOT NULL CHECK (sex IN ('f','m')),
  income_band text NOT NULL CHECK (income_band IN ('none','low','mid','high')),
  work_status text NOT NULL CHECK (work_status IN ('child','student','employed','unemployed','inactive','retired')),
  size        integer NOT NULL DEFAULT 0 CHECK (size >= 0),
  carry       jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(carry) = 'object'),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (region_code, age_band, sex, income_band, work_status),
  CHECK (age_band NOT IN ('0_4','5_14') OR (work_status IN ('child','student') AND income_band = 'none')),
  CHECK (work_status <> 'child' OR age_band IN ('0_4','5_14')),
  CHECK (work_status <> 'employed' OR income_band <> 'none')
);
-- region_code e as dimensões da célula são imutáveis (trigger BEFORE UPDATE recusa mudança).

ALTER TABLE citizens
  ADD COLUMN sex text CHECK (sex IN ('f','m')),
  -- 'individual' = conta como individualizado; 'aggregated' = rebaixado (contado numa célula). NULL só para jogador.
  ADD COLUMN population_tier text CHECK (population_tier IN ('individual','aggregated')),
  ADD COLUMN aggregated_in_cohort uuid REFERENCES population_cohorts (id),
  ADD COLUMN demotion_locked_reason text;

-- ===== Passo 3: backfill (ainda sem CHECKs, sem guardas, sem constraint triggers) =====

-- 3a) sexo dos npc do seed do F1-10 (engine/src/seed/carlos.ts, SEED_IDS).
UPDATE citizens SET sex = 'm' WHERE id = '10000000-0000-4000-8000-000000000001' AND sex IS NULL;  -- Carlos
UPDATE citizens SET sex = 'f' WHERE id = '10000000-0000-4000-8000-000000000002' AND sex IS NULL;  -- Marta
UPDATE citizens SET sex = 'm' WHERE id = '10000000-0000-4000-8000-000000000003' AND sex IS NULL;  -- Lucas

-- 3b) Qualquer outro npc sem sexo ou sem região: a migração para com mensagem clara,
--     em vez de cair mais adiante num CHECK genérico.
DO $$
DECLARE bad text;
BEGIN
  SELECT string_agg(id::text || ' (' || first_name || ' ' || last_name || ')', ', ') INTO bad
    FROM citizens WHERE kind = 'npc' AND (sex IS NULL OR region IS NULL);
  IF bad IS NOT NULL THEN
    RAISE EXCEPTION '000X_populacao_hibrida: npc sem sex ou sem region: %. Preencha (sex f|m, region em regions) e rode de novo.', bad;
  END IF;
END $$;

-- 3c) tier
UPDATE citizens SET population_tier = 'individual' WHERE kind = 'npc' AND population_tier IS NULL;

-- 3d) Livro: um evento 'seed' por npc vivo, +1 na região dele (R3 fecha desde a migração).
--     npc 'dead'/'emigrated' não ganha movimento (R3 espera 0 para eles).
WITH ev AS (
  INSERT INTO demographic_events (idempotency_key, type, caused_by, virtual_time)
  SELECT 'seed:backfill:' || c.id, 'seed', 'seed:backfill_000X', (SELECT virtual_time FROM world_clock)
    FROM citizens c
   WHERE c.kind = 'npc' AND c.status IN ('alive','missing')
  ON CONFLICT (idempotency_key) DO NOTHING
  RETURNING id, idempotency_key
)
INSERT INTO demographic_moves (event_id, region_code, citizen_id, delta)
SELECT ev.id, c.region, c.id, 1
  FROM ev JOIN citizens c ON ev.idempotency_key = 'seed:backfill:' || c.id;

-- ===== Passo 4: CHECKs =====
ALTER TABLE citizens
  ADD CONSTRAINT citizens_population_tier_kind CHECK ((kind = 'player') = (population_tier IS NULL)),
  ADD CONSTRAINT citizens_npc_has_sex CHECK (kind = 'player' OR sex IS NOT NULL),
  ADD CONSTRAINT citizens_npc_has_region CHECK (kind = 'player' OR region IS NOT NULL),
  ADD CONSTRAINT citizens_aggregated_has_cohort CHECK ((population_tier = 'aggregated') = (aggregated_in_cohort IS NOT NULL));

-- ===== Passo 5: guardas e constraint triggers (§4.3) =====
-- Só agora. Inclui o default para novos npc: trigger BEFORE INSERT põe population_tier = 'individual'
-- quando kind = 'npc' e o valor veio NULL. A conferência R3 no COMMIT exige o evento correspondente.
```

Colunas (`first_name`, `last_name`, `region`) e valores de `status` são os da 0001. Os `SEED_IDS` ficam escritos na migração porque ela é um retrato do banco no momento em que roda; o seed (§4.4) passa a gravar `sex` daqui em diante.

### 4.2 Livro demográfico

```sql
CREATE TABLE demographic_events (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  idempotency_key text NOT NULL UNIQUE CHECK (length(idempotency_key) BETWEEN 1 AND 200),
  type            text NOT NULL CHECK (type IN (
                    'seed','birth','death','immigration','emigration','internal_migration',
                    'aging','status_change','promotion','demotion','adjustment')),
  caused_by       text NOT NULL CHECK (lw_caused_by_ok(caused_by)),
  reason          text CHECK (reason IS NULL OR length(btrim(reason)) BETWEEN 1 AND 500),
  virtual_time    timestamptz NOT NULL,
  created_xact    xid8 NOT NULL DEFAULT pg_current_xact_id(),
  created_at      timestamptz NOT NULL DEFAULT now(),
  CHECK (type <> 'adjustment' OR (caused_by LIKE 'admin:%' AND reason IS NOT NULL)),
  CHECK (type <> 'seed' OR caused_by LIKE 'seed:%')
);

CREATE TABLE demographic_moves (
  id          bigserial PRIMARY KEY,
  event_id    uuid NOT NULL REFERENCES demographic_events (id),
  region_code text NOT NULL REFERENCES regions (code),
  cohort_id   uuid REFERENCES population_cohorts (id),
  citizen_id  uuid REFERENCES citizens (id),          -- sem CASCADE: quem tem movimento não pode ser apagado
  delta       integer NOT NULL CHECK (delta <> 0),
  CHECK ((cohort_id IS NULL) <> (citizen_id IS NULL)),
  CHECK (citizen_id IS NULL OR delta IN (-1, 1))
);
CREATE INDEX demographic_moves_event_idx   ON demographic_moves (event_id);
CREATE INDEX demographic_moves_cohort_idx  ON demographic_moves (cohort_id)  WHERE cohort_id IS NOT NULL;
CREATE INDEX demographic_moves_citizen_idx ON demographic_moves (citizen_id, region_code) WHERE citizen_id IS NOT NULL;
CREATE INDEX demographic_moves_region_idx  ON demographic_moves (region_code);

CREATE VIEW population_totals AS
SELECT region_code, sum(delta)::bigint AS total FROM demographic_moves GROUP BY region_code;
```

Prefixos de `caused_by` por origem:

| Origem | `caused_by` | Chave (`idempotency_key`) |
|---|---|---|
| Seed inicial | `seed:population_mvp`, `seed:carlos` | `seed:<nome>:<cohort_id \| citizen_id>` |
| Gerador | `gen:<seed>` | `gen:<seed>:<region>:<n>` |
| Promoção por importância | o gatilho: `event:<uuid>`, `task:<uuid>`, `contract:<uuid>` | `promote:<subject_key>:<id do pedido que cruzou o limiar>` (episódio, §7.2) |
| Rebaixamento pelo tick | `tick:demographic:<N>` | `demote:<household_id>:tick:<N>` |
| Rebaixamento por admin | `admin:<usuário>` + `reason` | `demote:<household_id>:admin:<request_id>` |
| Fluxos do tick | `tick:demographic:<N>` (`ctx.causedBy`) | `tick:demographic:<N>:<tipo>:<cohort_id>` |
| Ajuste | `admin:<usuário>` + `reason` | livre, única |

### 4.3 Garantias no banco (sem escrita fora de evento)

**Variável de evento.** Toda transação que mexe em contagem faz `SELECT set_config('lw.demographic_event', '<event_id>', true)`. Os guardas `BEFORE` aceitam a mudança só se esse `id` existe em `demographic_events` **com `created_xact = pg_current_xact_id()`** (evento criado nesta transação). Valor forjado ou de outro evento ⇒ erro.

**Guardas imediatos (`BEFORE`):**
- `population_cohorts`: `UPDATE OF size` sem variável válida ⇒ erro; `INSERT` com `size <> 0` sem variável válida ⇒ erro; mudança de `region_code`/dimensões ⇒ erro.
- `citizens`: `UPDATE` de `population_tier`, `status` (só entre conjuntos que mudam contagem: `{alive, missing}` ↔ `{dead, emigrated}`), `region` ou `aggregated_in_cohort` sem variável válida ⇒ erro. `alive` ↔ `missing` não muda contagem e passa. `dead`/`emigrated` → `alive` só com evento `immigration` ou `adjustment`.
- `citizens`: `DELETE` de `npc` ⇒ sempre erro ("nunca apaga"; a 0001 tem `ON DELETE CASCADE` em memórias, domicílio e ocupações, e isto as protege).
- `demographic_moves`: `BEFORE INSERT` — se `cohort_id` não é nulo, `region_code` tem de ser igual a `population_cohorts.region_code` (ou é preenchido a partir dela; valor divergente ⇒ erro). O evento tem de ser desta transação (`created_xact`), como no ledger.
- `demographic_events` e `demographic_moves`: `UPDATE`/`DELETE`/`TRUNCATE` ⇒ erro (só inserção).

**Conferências no COMMIT (constraint triggers `DEFERRABLE INITIALLY DEFERRED`):**

| Gatilho | Confere |
|---|---|
| `AFTER INSERT ON demographic_moves` | soma do evento por tipo (tabela abaixo) |
| `AFTER INSERT OR UPDATE OF size ON population_cohorts` | **R2** da célula: `size = Σ delta(célula)` |
| `AFTER INSERT OR UPDATE OF population_tier, status, region, kind ON citizens` | **R3** do cidadão por região. Num `UPDATE OF region`, confere a região **antiga** (`OLD.region`, espera Σ = 0) **e a nova** (`NEW.region`, espera Σ = 1 se `individual` vivo); sem isso, mudar a região sem o movimento de saída passaria |
| `AFTER INSERT ON demographic_moves` (com `citizen_id`) | **R3** do cidadão (por região) |

| Tipo | Soma no estado | Soma por região |
|---|---|---|
| `promotion`, `demotion`, `aging`, `status_change` | 0 | 0 em cada região |
| `internal_migration` | 0 | livre |
| `birth`, `immigration`, `seed` | > 0 | |
| `death`, `emigration` | < 0 | |
| `adjustment` | livre | |

### 4.4 Seed e repositório de cidadãos

- A migração (passo 3, §4.1) insere, para cada `npc` vivo existente, um evento `seed` (`caused_by = 'seed:backfill_000X'`, chave `seed:backfill:<citizen_id>`) com +1 na região dele, antes de criar os guardas. Assim R3 fecha desde a migração.
- `engine/src/seed/carlos.ts` e o repositório de cidadãos passam a criar npc **só** junto de um evento (`seed:carlos` / `promotion`), gravando `sex`. Um `INSERT` de npc sem evento falha no COMMIT por R3. **Isso muda o seed do F1-10**; a implementação de F3-01 faz essa alteração e os testes do seed passam a conferir o evento.

## 5. Reconciliação (F3-05)

```
(R1) por região r:  Σ delta(r) = Σ size das células de r + #{ npc 'individual' com status ∈ {alive, missing} e region = r }
(R2) por célula c:  size(c) = Σ delta(c)
(R3) por cidadão npc x e região r:
       Σ delta(x, r) = 1  se x é 'individual', status ∈ {alive, missing} e region(x) = r
       Σ delta(x, r) = 0  em qualquer outro caso (outra região, 'aggregated', dead, emigrated)
```

R2 + R3 ⇒ R1 (cada pessoa está em exatamente um estoque da região certa). Com a migração interna de um individualizado (movimentos `(x, origem, −1)` e `(x, destino, +1)` e `citizens.region = destino` na mesma transação), R3 vale nas duas regiões e o total do estado não muda.

Onde é checado:
1. **No COMMIT** (§4.3): R2 da célula e R3 do cidadão, O(1) pelos índices. R1 **não** roda no COMMIT (decorre de R2 + R3; o job confere).
2. **Job de reconciliação**, disparado pelo tick `demographic` (§9) mas executado **fora** da transação do tick, por um worker, em transação própria `REPEATABLE READ READ ONLY`: confere R1, R2 e R3 para tudo e grava o resultado. **Nunca lança para o tick e nunca corrige**: divergência vira `population_reconciliations.ok = false` + `system_alerts`. Correção é `adjustment` (`admin:` + `reason`).
3. **Teste de propriedade** (REC-05).

```sql
CREATE TABLE population_reconciliations (
  id           bigserial PRIMARY KEY,
  requested_by text NOT NULL CHECK (lw_caused_by_ok(requested_by)),   -- 'tick:demographic:<N>' ou 'admin:<u>'
  virtual_time timestamptz NOT NULL,
  status       text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','done','error')),
  ok           boolean,
  detail       jsonb,          -- por região: total, células, individuais; listas de células/cidadãos divergentes
  created_at   timestamptz NOT NULL DEFAULT now(),
  finished_at  timestamptz,
  UNIQUE (requested_by)
);

CREATE TABLE system_alerts (
  id          bigserial PRIMARY KEY,
  kind        text NOT NULL CHECK (length(kind) > 0),        -- 'population.reconciliation_failed', ...
  severity    text NOT NULL CHECK (severity IN ('info','warning','critical')),
  caused_by   text NOT NULL CHECK (lw_caused_by_ok(caused_by)),
  detail      jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at  timestamptz NOT NULL DEFAULT now(),
  acknowledged_at timestamptz,
  acknowledged_by text
);
```

`world_events` não é usado para alertas: é da ponte, com PK vinda de fora.

## 6. Gerador de individualizados (F3-02)

Entrada: coortes, meta `LW_POP_INDIVIDUAL_RATIO` (0,10; meta, não limite), semente `LW_POP_SEED`, região, `max_households` por execução.

1. **Número do domicílio `n`**: começa em `1 + max(n)` já usado para `(seed, região)` (lido das chaves `gen:<seed>:<region>:<n>`). O PRNG de cada domicílio é semeado com `hash(seed, região, n)` — reexecutar ou continuar depois de `max_households` dá os mesmos domicílios na mesma ordem.
2. **Evento primeiro**: `INSERT INTO demographic_events (idempotency_key = 'gen:<seed>:<region>:<n>', type = 'promotion', caused_by = 'gen:<seed>') ON CONFLICT DO NOTHING RETURNING id`. Sem linha ⇒ domicílio já feito; passa ao `n + 1`.
3. **Tipo de domicílio** por pesos de config (`single`, `couple`, `couple_kids`, `single_parent`, `elderly`).
4. **Para cada membro**, célula compatível com o papel, **proporcional a `size`**, `size > 0` (`FOR UPDATE`, em ordem de `id`).
5. **Materializa** a pessoa: `birth_date` dentro da faixa (relativa à hora virtual), `sex` da célula, nome de listas fictícias, ocupação coerente com `income_band`/`work_status`.
6. **Casa** de catálogo de `places` `residence` da região.
7. **Movimentos** (célula −1, cidadão +1 por membro) e `set_config('lw.demographic_event', ...)`; COMMIT. Qualquer falta (célula vazia, sem casa) ⇒ rollback do domicílio inteiro (inclusive o evento) e o gerador para com o motivo no relatório.

**Seed do MVP (1.000 / 100 / 900):** o Carlos e a família já são 3 individualizados. O seed de coortes cria **997** pessoas nas células (pirâmide ilustrativa por região, documento §6.5); o gerador promove até **97**. Resultado: total 1.000, individualizados 100, coortes 900.

## 7. Promoção por importância (F3-06)

### 7.1 Critério

Uma pessoa estatística vira individual quando o mundo passa a precisar dela **como alguém específico** (documento §5.4). O motor não sorteia promoções: **eventos de domínio** geram **pedidos de promoção** com pontos; um pedido vira promoção ao passar do limiar.

| Gatilho (documento §5.4) | Quem emite | Pontos | `subject_key` (acumula pedidos da mesma "pessoa") |
|---|---|---:|---|
| Contratado por jogador ou por individualizado (vaga preenchida) | serviço de contratos (C5) | **100** | `hire:<contract_id>` |
| Familiar novo de individualizado (cônjuge, filho, parente que chega) | domínio de família / F3-03 | **100** | `family:<household_id>:<papel>:<n>` |
| Candidato ou titular de cargo político | Fase 5 | **100** | `office:<mandate_id>` |
| Testemunha de incidente com jogador | incidentes (Fase 5) | **60** | `witness:<incident_id>:<n>` |
| Criminoso relevante (autor de incidente registrado) | incidentes | **80** | `offender:<incident_id>:<n>` |
| Interação repetida de jogador com o mesmo "papel anônimo" (atendente de um lugar, vizinho) | ponte/agente, quando existir o papel | **20** por interação em dia virtual distinto | `role:<place_id>:<papel>` |
| Protagonista de acontecimento (notícia, evento do mundo) | Fase 5 | **50** | `story:<event_id>` |

Regras:
- **Limiar** `LW_POP_PROMOTION_THRESHOLD = 50`. Pontos do mesmo `subject_key` somam numa janela de `LW_POP_PROMOTION_WINDOW_DAYS = 14` dias virtuais.
- Pedido com ≥ 100 pontos é **obrigatório** (promove mesmo acima da meta de 10%).
- Pedido entre 50 e 99 respeita a **meta**: só promove se `individuais(região) < meta × (1 + LW_POP_RATIO_MARGIN)` (margem padrão 0,2) e se a cota `LW_POP_PROMOTIONS_PER_DAY = 10` por região e dia virtual não acabou; senão fica `deferred` e é reavaliado no próximo tick `demographic`.
- O pedido traz a **região** e o **filtro de célula** do papel (ex.: testemunha adulta: `age_band >= 15_24`; vaga de motorista: `25_34..55_64`, `work_status ∈ {unemployed, employed}`).
- Regra determinística, sem LLM.

```sql
CREATE TABLE promotion_requests (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  subject_key   text NOT NULL CHECK (length(subject_key) > 0),
  trigger_kind  text NOT NULL CHECK (trigger_kind IN ('hire','family','office','witness','offender','role','story')),
  points        smallint NOT NULL CHECK (points > 0),
  region_code   text NOT NULL REFERENCES regions (code),
  cell_filter   jsonb NOT NULL CHECK (jsonb_typeof(cell_filter) = 'object'),
  caused_by     text NOT NULL CHECK (lw_caused_by_ok(caused_by)),       -- o gatilho
  idempotency_key text NOT NULL UNIQUE,                                 -- 'req:<caused_by>:<subject_key>'
  status        text NOT NULL DEFAULT 'open' CHECK (status IN ('open','deferred','promoted','expired','failed')),
  citizen_id    uuid REFERENCES citizens (id),                          -- quem nasceu do pedido
  virtual_time  timestamptz NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX promotion_requests_subject_idx ON promotion_requests (subject_key, status);
```

### 7.2 Transação da promoção (evento antes do cidadão)

Executada por um worker, na hora (pedido obrigatório) ou no tick (`deferred`):

0. **Episódio.** Entre os pedidos `open`/`deferred` do `subject_key` dentro da janela, ordenados por `(virtual_time, id)`, o **pedido que cruzou o limiar** é o primeiro em que a soma acumulada de pontos chega a `LW_POP_PROMOTION_THRESHOLD`. A escolha é determinística: dois workers lendo os mesmos pedidos chegam ao mesmo `request_id`, e um pedido que chega depois não muda qual foi o primeiro a cruzar. Pedidos já `promoted` não entram na conta, então um novo episódio (depois de um rebaixamento) só começa com pedidos novos.
1. `INSERT INTO demographic_events (idempotency_key = 'promote:<subject_key>:<request_id>', type = 'promotion', caused_by = <caused_by desse pedido>) ON CONFLICT DO NOTHING RETURNING id`.
   - **Sem linha** ⇒ outro worker já promoveu **este episódio**: busca o cidadão pelos movimentos desse evento e devolve (marca os pedidos como `promoted` com esse `citizen_id`). Nada novo é criado. Como a chave única serializa os concorrentes do mesmo episódio, não há cidadão órfão (PRO-05).
   - Um episódio novo do mesmo `subject_key` tem outro `request_id`, logo outra chave: a re-promoção do §7.3 gera evento novo e não cai no `ON CONFLICT` (PRO-07).
2. `set_config('lw.demographic_event', <id>, true)`.
3. Escolhe a célula (filtro do pedido, `size > 0`, proporcional, `FOR UPDATE` em ordem de `id`). Nenhuma ⇒ rollback inteiro; pedidos `failed` com `no_cohort_member` e `system_alerts` `warning`.
4. Materializa o cidadão (§6 passo 5), `population_tier = 'individual'`.
   - O id, o nome e o resto do sorteio saem da semente (`LW_POP_SEED`), do `subject_key` e da **chave estável** do pedido que cruzou (`idempotency_key`, não o `request_id`, que é aleatório): id = `stableUuid("promote|<semente>|<subject_key>|<idempotency_key>|citizen")`. Dois bancos com a mesma semente promovem a mesma pessoa, com o mesmo temperamento (ADR 0010 §3), como o gerador (§6). Se o id já estiver tomado (banco antigo), o cidadão nasce com id aleatório e a promoção segue.
5. Movimentos: célula −1, cidadão +1 (mesma região).
6. Pedidos do `subject_key` na janela ⇒ `promoted`, `citizen_id`.
7. COMMIT (R2/R3 conferidos).

### 7.3 Re-promoção da mesma pessoa

Se o `subject_key` aponta para alguém já rebaixado (ex.: `hire:<contract>` de um NPC que já foi individual), promove **o mesmo `citizen_id`**, com o evento do novo episódio (`promote:<subject_key>:<request_id novo>`, §7.2): calcula a célula atual dele (idade, sexo, renda, situação), tira 1 dela; se `size = 0`, tenta `aggregated_in_cohort`, depois vizinhas (mesma região, faixa e sexo). A célula efetivamente debitada fica no movimento (`cohort_id`); se não for a dele, a ocupação do cidadão é ajustada para ficar coerente com a célula debitada (evento `status_change` no mesmo COMMIT) ou a promoção falha — nunca fica incoerente.

## 8. Rebaixamento (suporte ao §5.4, dentro de F3-06)

Usado no tick `demographic` quando `individuais(região) > meta × (1 + LW_POP_RATIO_MARGIN)`, até `LW_POP_DEMOTIONS_PER_DAY = 5` por região, do domicílio de **menor relevância** (escore da ADR 0007, PR #15, quando existir; até lá, dias sem interação com jogador). **Nunca apaga.**

Proteções (qualquer uma impede):
- ocupação vigente com jogador; tarefa `pending`/`in_progress`;
- conta pessoal com saldo ≠ 0 (dinheiro não "some" numa coorte);
- memória `importance >= 8` nos últimos `LW_POP_DEMOTION_RECENT_DAYS = 30` dias virtuais, ou citado em memória de outro individualizado nesse período;
- pedido de promoção aberto ou promovido nos últimos 30 dias;
- `demotion_locked_reason` preenchido;
- domicílio com outro membro `individual` que não esteja sendo rebaixado junto (rebaixa-se o domicílio inteiro num evento só, ou ninguém).

Chave do evento: `demote:<household_id>:tick:<N>` quando vem do tick `demographic` N, ou `demote:<household_id>:admin:<request_id>` quando vem de `POST /v1/admin/population/demotions` (§10; `request_id` é um UUID gerado pelo cliente, e repetir o mesmo pedido não rebaixa duas vezes). Cidadão sem domicílio usa `citizen:<citizen_id>` no lugar de `<household_id>`. Um segundo rebaixamento do mesmo domicílio, depois de uma re-promoção, vem de outro tick ou de outro pedido de admin e tem chave nova.

Transação: evento `demotion` (chave acima; `caused_by` = `tick:demographic:<N>` ou `admin:<usuário>` com `reason`) → `set_config` → para cada membro: cidadão −1, célula atual +1, `population_tier = 'aggregated'`, `aggregated_in_cohort`. O cidadão guarda nome, família, memórias, contas e histórico; sai das camadas de atividade.

## 9. Ticks (encaixe no PR #10)

Handlers registrados no tick `demographic` (`LW_TICK_DEMOGRAPHIC_S`, padrão 1 dia virtual). Rodam **dentro** da transação do tick, então só fazem SQL curto e **nunca lançam** por causa de dado de população:

```ts
registry.register('demographic', 'population.flows', flows);          // F3-03/F3-04 (outro ADR): aging, birth, death, migração
registry.register('demographic', 'population.promotions', promotions); // reavalia pedidos 'deferred' (enfileira jobs)
registry.register('demographic', 'population.demotions', demotions);   // enfileira rebaixamentos (§8)
registry.register('demographic', 'population.reconcile', reconcile);   // INSERT population_reconciliations ('pending')
```

- `population.flows` nunca deixa `size` negativo dentro do tick: cada débito é limitado ao que a célula tem (`LEAST(débito, size)`, e o crédito correspondente usa o mesmo valor limitado, para o evento continuar fechando). A diferença não aplicada fica em `carry` e entra na métrica `population_flow_clamped_total`. Fluxo que precisasse de mais que isso (ex.: rebalanceamento entre muitas células) vai para o worker. Um `CHECK (size >= 0)` violado abortaria a transação do tick e travaria o relógio.
- Instante e causa: sempre `ctx.virtualTime` e `ctx.causedBy` (`tick:demographic:<N>`), nunca `world_clock.virtual_time` (correto na recuperação de ticks atrasados).
- Exatamente uma vez: o `UPDATE world_ticks ... WHERE last_tick_no = N-1` do PR #10 **mais** a chave única `tick:demographic:<N>:<tipo>:<cohort_id>` (fluxos) ou `UNIQUE (requested_by)` (reconciliação). Reexecutar o tick não duplica.
- Promoções e rebaixamentos que tocam muitas linhas rodam no **worker** (uma transação por pedido/domicílio), não no tick; o handler só seleciona e enfileira.
- A reconciliação roda no worker em `REPEATABLE READ READ ONLY`. Erro dela vira `status = 'error'` + alerta; o tick já terminou e não é revertido.

### 9.1 Fluxos demográficos implementados (F3-03, PR #45)

- **Coortes:** óbitos, envelhecimento e nascimentos por célula, com taxas anuais configuráveis (`LW_POP_RATES`) e arredondamento probabilístico semeado (`LW_POP_SEED`, N, célula). As frações ficam em `carry`, e `carry.tick` marca a última N aplicada.
- **Óbito de individualizado:** via `markCitizenDeadTx`, com evento `death` por episódio. Na mesma transação, a morte encerra os contratos (`ended_reason = 'death'`) e cancela as cobranças ainda não entregues à ponte; as já entregues seguem a conciliação.
- **Quem não morre pelo fluxo:**
  - NPC em deslocamento;
  - NPC com tarefa não terminal;
  - NPC materializado;
  - protagonista do slice (`demotion_locked_reason = 'slice_protagonist'`, e, enquanto `LW_POP_PROTECT_SLICE` estiver ligada, os cidadãos do seed do Carlos e os domicílios deles).
- **Nascimento em família individualizada (simplificação do MVP):** uma mulher viva de 15 a 54 anos tem a chance da fecundidade da faixa quando:
  - há **outro adulto** (18+) vivo no domicílio;
  - não há bebê de menos de 1 ano na casa.

  O outro adulto **não precisa ser parceiro**: um pai, uma avó ou um filho adulto também contam. É uma regra simples e sem LLM, aceita para o MVP. Quando houver relações (cônjuge) no modelo, a regra passa a exigir parceiro, para não gerar nascimentos estranhos (documento §6.2: evitar eventos arbitrários). No máximo um nascimento por domicílio e tick. O bebê é um cidadão `individual` novo, no domicílio, com evento `birth`, e não passa pelo pedido de promoção `family:` do §7.1.
- **Corrida com o turno do agente:** a lista de candidatos a óbito é lida sem trava. Depois de `FOR UPDATE SKIP LOCKED` no cidadão, as mesmas condições são reconferidas (tarefa não terminal, materializado, `slice_protagonist`, domicílio protegido), como no `lockIfFree` da rotina.
- **Ordem de travas da população:** tick → cidadãos → advisory de região → células → relógio (no COMMIT).
  - **Células:** sempre em ordem de `(region_code, age_band, sex, income_band, work_status)` (`lockCellsInOrder`), no gerador, nos fluxos, na promoção e no rebaixamento.
  - **Advisory de região:** `population:gen:<r>` no gerador e nos fluxos; `lw:promote:region:<r>` só para meta e cota da promoção. Nenhum caminho pega as duas, então as chaves não se invertem.
- **Erro nunca derruba o tick:** cada efeito roda num savepoint com R2/R3 antecipadas (`SET CONSTRAINTS … IMMEDIATE`); a falha vira `system_alerts` `population.flow_failed`.

### 9.2 Migração implementada (F3-04)

Handler `population.migration` no tick `demographic`, registrado logo depois de `population.flows`
(`engine/src/domain/population/migration-flows.ts`; taxas em `migration-rates.ts` e
`LW_POP_MIGRATION_RATES`, ilustrativas como as do F3-03).

- **Coortes:** por célula, emigração (`emigration[faixa]`, × `unemployedEmigrationFactor` nas
  células `unemployed`; evento `emigration`), migração interna (`internal[origem][destino]`, da
  célula para a equivalente do destino; evento `internal_migration`, chave
  `tick:demographic:<N>:internal_migration:<cohort_id>:<destino>`) e imigração
  (`immigration[faixa]` chegadas por pessoa-ano da célula; evento `immigration`). Mesmo
  arredondamento com `carry` e PRNG semeado do §9.1, com chaves próprias (`emigration`,
  `immigration`, `to:<região>`) e marcador `mtick`; os fluxos do §9.1 passam a mesclar o
  `carry` em vez de sobrescrevê-lo. Saídas limitadas ao `size` (TCK-03).
- **Imigrantes entram só nas coortes.** Viram individualizados pela promoção por importância (§7).
- **Individualizados:** a unidade é o domicílio atual inteiro (ou o cidadão sem domicílio). Migra
  só se todos os membros vivos são npc individuais livres: vivos, sem `demotion_locked_reason`
  (a família do Carlos tem `slice_protagonist` e nunca migra), fora do slice protegido, fora de
  deslocamento, sem tarefa não terminal, não materializados, sem contrato aberto nem proposta
  pendente (como NPC ou contratante). Domicílio com jogador não migra. A probabilidade é
  1 − e^(−taxa média dos membros × Δt), com o fator de desemprego se ninguém trabalha, e um
  multiplicador opcional por unidade (`emigrationMultiplier`, ponto de extensão para o
  indicador de aperto financeiro do ADR 0008 §6; desligado até o F4-01).
  - **Emigração:** `status = 'emigrated'` com evento `emigration` (−1 por membro), empregos sem
    contrato encerrados, autônomo deixa de se oferecer e a casa é liberada (`place_id` nulo).
    Domicílio, vínculos (`left_at` continua nulo), contas, veículos e memórias ficam: o migrante
    leva os vínculos (documento §6.3).
  - **Migração interna:** só domicílio sem emprego vigente e com casa livre no destino, via
    `migrateIndividuals` (§5, REC-07). A posição lógica não muda; o deslocamento é da rotina.
  - Sorteio por (semente, N, unidade); sob a trava (`FOR UPDATE SKIP LOCKED`, ordem de id) as
    condições são reconferidas, como no óbito do §9.1.
- **Banco (migração 0021):** a guarda de contagem do cidadão passa a conferir o tipo do evento:
  contado → `dead` só com `death`, contado → `emigrated` só com `emigration`, troca de
  `region` de npc só com `internal_migration` ou `immigration` (`adjustment` vale em todos).
- **Ordem de travas:** tick → cidadãos → domicílio → advisory de região (`population:gen:<r>`,
  em ordem de código) → células (ordem do domínio, todas de uma vez) → relógio.
- **Fora deste passo:** volta de emigrado (`immigration` de um cidadão existente), aluguel pela
  região nova (ADR 0008) e o indicador de aperto financeiro.

## 10. API e observabilidade

- `GET /v1/admin/population/summary?region=` → totais, individualizados, coortes, última reconciliação, pedidos abertos.
- `POST /v1/admin/population/adjustments` → `adjustment` com `admin:<usuário>` e `reason` obrigatórios.
- `POST /v1/admin/population/demotions` → `{ request_id, household_id | citizen_id, reason }`; rebaixa com a chave `demote:<household_id>:admin:<request_id>` e respeita as proteções do §8.
- Métricas: `population_total{region}`, `population_individuals{region}`, `population_ratio{region}`, `population_reconciliation_ok`, `population_promotions_total{trigger}`, `population_promotion_deferred`.

## 11. Casos de teste (Given / When / Then)

Vitest contra o Postgres do docker-compose, PRNG semeado.

### Migração
- **MIG-01** (P2) Given um banco com a 0001, a 0003 e a 0004 aplicadas e o seed do Carlos rodado (Carlos, Marta e Lucas sem `sex`, mais um jogador). When a `000X_populacao_hibrida` roda. Then a migração passa; os três têm `sex` (`m`, `f`, `m`) e `population_tier = 'individual'`; existem três eventos `seed` com chave `seed:backfill:<id>` e um movimento +1 em `los_santos` cada; `population_totals` = 3; R1–R3 valem; o jogador tem `population_tier` NULL e nenhum movimento. When o seed do Carlos roda de novo depois da migração (ele é idempotente). Then nenhum cidadão, evento ou movimento novo.
- **MIG-02** (P2) Given um npc extra criado fora do seed, sem `sex` (ou sem `region`). When a migração roda. Then ela falha com a mensagem `npc sem sex ou sem region: <id> (<nome>)` e nada da migração fica aplicado.

### Coortes e livro
- **COH-01** Given migração aplicada (Carlos, Marta e Lucas com evento `seed:backfill`). When seed de 997 pessoas nas células. Then `population_totals` = 1.000 e R1–R3 valem.
- **COH-02** Given célula com `size = 5`. When `UPDATE size = 6` sem variável. Then erro imediato.
- **COH-03** Given célula `0_4` + `employed`. Then CHECK recusa.
- **COH-04** Given evento `promotion` cujos movimentos somam +1 no estado. Then COMMIT recusa.
- **COH-05** Given evento gravado. When `UPDATE`/`DELETE` em `demographic_*`. Then erro.
- **COH-06** Given evento de outra transação. When inserir movimentos nele. Then erro (`created_xact`).
- **COH-07** (B2) Given célula de Sandy Shores. When movimento com essa célula e `region_code = 'los_santos'`. Then erro.
- **COH-08** (B3) Given `set_config('lw.demographic_event', <id de evento antigo>)`. When `UPDATE size`. Then erro; com um evento desta transação mas sem movimento para a célula, o COMMIT recusa por R2.
- **COH-09** (I2) Given `adjustment` com `caused_by = 'seed:x'` ou sem `reason`. Then CHECK recusa; `caused_by = 'foo'` (sem `:`) é recusado em qualquer tipo.

### Reconciliação
- **REC-01** (I3) Given COH-01 + gerador até 10%. Then total 1.000, individuais 100, coortes 900, por região e no estado.
- **REC-02** Given `UPDATE citizens SET status = 'dead'` sem evento. Then erro; com evento `death` (cidadão −1) passa e o total cai 1.
- **REC-03** Given `internal_migration` de 3 pessoas de célula de Sandy Shores para a equivalente de Los Santos. Then total do estado igual, Sandy −3, Los Santos +3.
- **REC-04** Given `adjustment` +2 por `admin:` com motivo. Then o job fica ok e lista o ajuste.
- **REC-05** (propriedade) Given 500 eventos válidos aleatórios (inclui migração de individual, promoção, rebaixamento). Then R1–R3 ao fim e após cada COMMIT.
- **REC-06** Given divergência injetada por superusuário. When job. Then `ok = false`, alerta, sem correção.
- **REC-07** (B1) Given Carlos individual em `los_santos`. When `internal_migration` para `sandy_shores` (movimentos −1/+1 e `region` atualizada). Then total do estado igual, Los Santos −1, Sandy +1, R1 e R3 nas duas regiões; Carlos mantém família, memórias e contas.
- **REC-08** (B1) Given o mesmo, mas só `UPDATE citizens SET region` com evento e sem os movimentos. Then COMMIT recusa por R3.
- **REC-09** Given um jogador (`kind = 'player'`). Then não aparece em nenhum total, célula ou R3, e `population_tier` é NULL.
- **REC-10** Given Carlos individual em `los_santos`. When `UPDATE citizens SET region = 'sandy_shores'` com evento e só o movimento `+1` em Sandy Shores (sem o `−1` em Los Santos). Then COMMIT recusa por R3 na região antiga.

### Gerador
- **GEN-01** Given coortes de COH-01, semente `s`. When gerador. Then 97 promovidos, todos com casa, região, `sex` e idade da célula de origem.
- **GEN-02** Given o mesmo estado e semente. When rodar de novo. Then nenhum cidadão novo.
- **GEN-03** Given dois bancos iguais e a mesma semente. Then mesmos domicílios.
- **GEN-04** Given 10.000 em coortes. When gerar 1.000. Then distribuição por faixa difere < 5 p.p.
- **GEN-05** Given sem casa livre. Then nada gravado (nem o evento).
- **GEN-06** Given só células adultas vazias. Then nada gravado; motivo no relatório.
- **GEN-07** Given `max_households = 10` em 3 execuções. Then o resultado é idêntico a uma execução de 30 (continuação por `n`).

### Promoção por importância
- **PRO-01** (B4) Given um contrato de motorista assinado por jogador com vaga sem pessoa (`hire`, 100 pontos). When o evento do contrato é processado. Then um cidadão novo `individual` com `caused_by = 'contract:<id>'` no evento, célula −1, total inalterado, pedido `promoted`.
- **PRO-02** (B4) Given duas interações de jogador (20 pontos cada) com o mesmo `role:<place>:<papel>` em dias virtuais diferentes. Then nada promovido (40 < 50); na terceira (60 na janela), promoção.
- **PRO-03** Given pedido de 60 pontos com a região acima da meta + margem. Then `deferred`; no tick seguinte, abaixo da meta, promove.
- **PRO-04** Given filtro sem célula com `size > 0`. Then `failed` `no_cohort_member`, alerta, nada criado.
- **PRO-05** (B3) Given dois workers promovendo o mesmo `subject_key` ao mesmo tempo. Then um único cidadão; o segundo devolve o mesmo `citizen_id`; nenhum órfão em `citizens`.
- **PRO-06** (B3) Given `INSERT` de npc `individual` sem evento. Then COMMIT recusa por R3.
- **PRO-07** (P1) Given `hire:<contrato>` promoveu Ana (episódio 1) e Ana foi rebaixada. When chega um pedido novo de 100 pontos para o mesmo `subject_key`. Then um evento `promotion` **novo**, com chave `promote:hire:<contrato>:<id do pedido novo>`; Ana volta a `individual` com o mesmo `citizen_id`; os pedidos novos ficam `promoted`. When o worker do episódio 2 é repetido. Then cai no `ON CONFLICT` e devolve Ana, sem criar nada.

### Rebaixamento
- **DEM-01** Given individual sem proteções e região acima da meta. When tick `demographic`. Then `aggregated`, célula atual +1, total inalterado, memórias e contas intactas.
- **DEM-02** Given Carlos contratado por jogador. Then `demotion_locked`.
- **DEM-03** Given tarefa `in_progress`. Then `demotion_locked`.
- **DEM-04** Given casal + filho individuais. When rebaixar só o pai. Then recusado; o domicílio inteiro num evento passa.
- **DEM-05** Given rebaixado aos 34 e `aging` moveu a contagem para `35_44`. When re-promover pelo mesmo `subject_key`. Then sai de `35_44`, mesmo `citizen_id`.
- **DEM-06** Given individual. When promover de novo sem rebaixar. Then R3 recusa.
- **DEM-07** Given rebaixamento e re-promoção concorrentes. Then um vence; R1–R3 valem.
- **DEM-08** Given cidadão rebaixado e depois re-promovido. When `DELETE FROM citizens` nele. Then erro; memórias, ledger e domicílio intactos.
- **DEM-09** (P1) Given um domicílio sem proteções. When `POST /v1/admin/population/demotions` com o mesmo `request_id` duas vezes. Then um único evento `demotion` com chave `demote:<household_id>:admin:<request_id>` e `caused_by = 'admin:<usuário>'`. When, depois de uma re-promoção, outro `request_id`. Then um segundo rebaixamento, com evento novo.

### Ticks e persistência
- **TCK-01** (I1) Given tick `demographic` N executado. When o mesmo tick é reexecutado (falha simulada em outro handler e retry) ou recuperado após reinício. Then nenhum evento de fluxo, pedido ou reconciliação duplicado (chaves `tick:demographic:<N>:...`).
- **TCK-02** (I1) Given divergência injetada. When o tick roda e o worker reconcilia. Then o tick N termina, `world_ticks.last_tick_no = N`, a reconciliação fica `ok = false` com alerta, e o tick N+1 roda normalmente.
- **TCK-03** Given uma célula com `size = 2` e um fluxo de morte que pediria 3. When o tick `demographic` roda. Then a célula fica em 0, o evento fecha com −2, a sobra fica em `carry`, `population_flow_clamped_total` sobe e o tick termina.
- **PER-01** Given estado após REC-01. When reiniciar o motor. Then totais, células, camadas e pedidos iguais; reconciliação ok.

## 12. Riscos

| Risco | Impacto | Mitigação |
|---|---|---|
| Triggers adiados em `citizens` encarecem escritas comuns | Lentidão | Só disparam em `population_tier`, `status`, `region`, `kind`; posição e agenda não |
| Seed e repositório antigos criam npc sem evento | Falha no COMMIT | §4.4: mudança explícita no seed do F1-10 dentro de F3-01 |
| Pontos e limiares mal calibrados | Promoções demais ou de menos | Config; métricas por gatilho; obrigatórios só ≥ 100 |
| Explosão de células | Linhas vazias | Só dimensão com consumidor |
| Ajuste manual vira hábito | Total perde sentido | `admin:` + motivo obrigatórios; listado no relatório |
| Catálogo de casas pequeno | Gerador para cedo | Config; motivo no relatório |

## 13. Consequências

- O total da população tem a mesma garantia que o dinheiro: livro só de inserção, conferido no COMMIT por célula e por cidadão.
- O teste do documento §16 vira REC-01/REC-05/REC-07.
- F3-06 promove por regra e pontos, a partir de eventos do mundo, com causa rastreável.
- F3-03/F3-04 só definem taxas e emitem eventos já previstos, no handler `population.flows`.
- As camadas de atividade (ADR 0007, PR #15, em revisão) usam `population_tier`: só `individual` entra no agendador de camadas.
