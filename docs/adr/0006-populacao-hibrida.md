# ADR 0006 — População híbrida: coortes, individualizados, reconciliação, promoção e rebaixamento

- Status: **proposto** (spike para F3-01, F3-02, F3-05 e F3-06; Fase 3)
- Data: 2026-12-03
- Contexto no plano: PLAN.md §3 (persistência, idempotência, causalidade), §4 ("Depois: Fase 3"); documento §5 (10% individualizados / 90% estatísticos), §5.4 (promoção sem duplicar; "não apagar personagens com histórias relevantes"), §6 (demografia), §13.5 ("evitar duplicidade na migração de coortes para cidadãos individuais"), §14 (`population_cohorts`, `demographic_events`, `regions`), §16 (teste "soma das coortes + individualizados fecha com a população total").
- Esquema de partida: `engine/migrations/0001_esquema_base.sql` (no `main`) e `0003_cidadaos_lugares_veiculos.sql` (PR do F1-10, branch `feat/F1-10-cidadao-carlos`). Este ADR **só propõe deltas**; nenhuma migração é criada aqui.

## 1. Contexto

O MVP do documento (§16) é uma população de **1.000 habitantes**, 100 individualizados e 900 estatísticos, em duas regiões (Los Santos e Sandy Shores). Hoje o motor só conhece cidadãos individuais (`citizens`), sem nenhuma noção de população agregada. A Fase 3 precisa de:

| ID | O que pede | Onde neste ADR |
|---|---|---|
| F3-01 | Coortes estatísticas por região (os 90%) | §3, §4.1 |
| F3-02 | Gerador de individualizados (os 10%) coerente com as coortes | §6 |
| F3-05 | Reconciliação: coortes + individuais = total, por região e no estado | §5 |
| F3-06 | Promoção (coorte → cidadão) e rebaixamento (cidadão → coorte) sem duplicar nem perder ninguém | §7 |

Nascimentos, mortes, envelhecimento e migração (F3-03/F3-04) ficam para outro ADR, mas o modelo daqui já os suporta (§4.3), porque todos mexem nos mesmos contadores.

### 1.1 O que já existe e é reaproveitado

| Já existe | Uso aqui |
|---|---|
| `citizens.kind` (`npc`/`player`), `status` (`alive`/`dead`/`missing`/`emigrated`), `region` (texto livre; o seed do F1-10 usa `los_santos`), `birth_date`, `traits` | Atributos do individualizado. `region` passa a referenciar `regions(code)`. |
| `households` + `household_members` (uma residência atual por cidadão) | Família do individualizado gerado. |
| `occupations` (`salary_cents`, `pay_period`, `valid_to`) | Renda e emprego do individualizado, para achar a célula da coorte dele. |
| `places` (F1-10) | Residência física do individualizado gerado. |
| Padrão do ledger (soma zero por constraint trigger diferido, só inserção, chave de idempotência única) | **Mesmo padrão** para o livro demográfico (§4.3). |
| `world_clock.virtual_time` | Idade = diferença entre `birth_date` e a hora virtual. |

## 2. Decisões em uma frase cada

1. A população é um **livro demográfico de dupla entrada**: cada pessoa está em exatamente um "estoque" (uma célula de coorte **ou** um cidadão individual), e toda mudança é um evento só de inserção cuja soma fecha.
2. **Coortes** são células inteiras `região × faixa etária × sexo × faixa de renda × situação de trabalho`, com contagem `size >= 0`.
3. **Total** não é um número guardado à parte: é **derivado dos eventos** demográficos (como o saldo do ledger). Coortes + individuais é conferido contra ele.
4. **Promoção** tira 1 de uma célula e cria (ou reativa) 1 cidadão na **mesma transação SQL**, com chave de idempotência; **rebaixamento** faz o inverso e **nunca apaga** o cidadão (ele vira `aggregated` e guarda identidade, memórias e histórico).
5. O **gerador** cria individualizados por **domicílio** (não por pessoa solta), sorteando células proporcionalmente ao tamanho, com PRNG semeado para ser reproduzível.
6. Jogadores (`kind = 'player'`) **não** contam na população demográfica.

## 3. Coortes

### 3.1 Dimensões (MVP)

| Dimensão | Valores | Motivo |
|---|---|---|
| `region_code` | `los_santos`, `sandy_shores` (MVP); `paleto_bay` reservado | Documento §16; migração interna §6.3 |
| `age_band` | `0_4`, `5_14`, `15_24`, `25_34`, `35_44`, `45_54`, `55_64`, `65_plus` | Escola, trabalho, aposentadoria, fertilidade (F3-03) |
| `sex` | `f`, `m` | Natalidade (F3-03) precisa de mulheres em idade fértil |
| `income_band` | `none`, `low`, `mid`, `high` | Demanda e voto (documento §5.1); limites em centavos por mês em config (`LW_POP_INCOME_BANDS`) |
| `work_status` | `child`, `student`, `employed`, `unemployed`, `inactive`, `retired` | Mercado de trabalho (Fase 4) |

8 × 2 × 4 × 6 = 384 células por região, 768 no MVP. Muitas ficam vazias ou impossíveis (`0_4` + `employed`); o gerador e os ticks nunca as preenchem, e uma CHECK barra as combinações absurdas mais óbvias (§4.1). Escolaridade e composição familiar (citadas no documento) ficam **fora** do MVP: multiplicariam as células por 15 sem uso nas fases 3–4. Entram como dimensão nova quando houver um consumidor (ex.: eleições), via migração que divide as células existentes.

### 3.2 Por que contagens inteiras

Pessoas são inteiras e o teste do documento é uma igualdade exata. Fluxos fracionários dos ticks demográficos (ex.: 0,37 nascimento por dia numa célula) acumulam num campo `carry` numérico por célula e por tipo de fluxo; só a parte inteira vira evento. Isso é decisão de F3-03, registrada aqui porque o esquema já prevê o campo.

## 4. Deltas de esquema propostos

Uma migração `000X_populacao_hibrida.sql` (placeholder: 0002, 0004 e 0005 já estão reservadas; o número real é definido na implementação). SQL ilustrativo; nomes finais podem mudar na revisão.

### 4.1 `regions` e `population_cohorts`

```sql
CREATE TABLE regions (
  code       text PRIMARY KEY CHECK (code ~ '^[a-z0-9_]+$'),
  name       text NOT NULL CHECK (length(btrim(name)) > 0),
  created_at timestamptz NOT NULL DEFAULT now()
);

INSERT INTO regions (code, name) VALUES
  ('los_santos', 'Los Santos'), ('sandy_shores', 'Sandy Shores')
ON CONFLICT (code) DO NOTHING;

-- citizens.region e households.region passam a referenciar regions.
-- NOT VALID para não travar na migração; VALIDATE depois de conferir os dados (o seed do F1-10 usa 'los_santos').
ALTER TABLE citizens   ADD CONSTRAINT citizens_region_fk   FOREIGN KEY (region) REFERENCES regions (code) NOT VALID;
ALTER TABLE households ADD CONSTRAINT households_region_fk FOREIGN KEY (region) REFERENCES regions (code) NOT VALID;
ALTER TABLE places     ADD CONSTRAINT places_region_fk     FOREIGN KEY (region) REFERENCES regions (code) NOT VALID;

CREATE TABLE population_cohorts (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  region_code text NOT NULL REFERENCES regions (code),
  age_band    text NOT NULL CHECK (age_band IN ('0_4','5_14','15_24','25_34','35_44','45_54','55_64','65_plus')),
  sex         text NOT NULL CHECK (sex IN ('f','m')),
  income_band text NOT NULL CHECK (income_band IN ('none','low','mid','high')),
  work_status text NOT NULL CHECK (work_status IN ('child','student','employed','unemployed','inactive','retired')),
  size        integer NOT NULL DEFAULT 0 CHECK (size >= 0),
  carry       jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(carry) = 'object'),  -- frações dos fluxos (F3-03)
  updated_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (region_code, age_band, sex, income_band, work_status),
  -- combinações impossíveis no MVP
  CHECK (age_band NOT IN ('0_4','5_14') OR (work_status IN ('child','student') AND income_band = 'none')),
  CHECK (work_status <> 'child' OR age_band IN ('0_4','5_14')),
  CHECK (work_status <> 'employed' OR income_band <> 'none')
);
```

`size` **só** muda junto com uma linha em `demographic_events` (§4.3). Um trigger `BEFORE UPDATE` recusa mudança de `size` quando a variável de transação `lw.demographic_event` não está definida, no mesmo estilo do `lw.position_cause` da migração 0003.

### 4.2 Cidadão: camada populacional e origem

```sql
ALTER TABLE citizens
  -- 'individual' = conta como individualizado (os 10%); 'aggregated' = rebaixado, conta dentro de uma coorte.
  -- NULL para jogadores (não entram na demografia).
  ADD COLUMN population_tier text CHECK (population_tier IN ('individual','aggregated')),
  -- Célula onde o cidadão está contado enquanto 'aggregated' (sem FK de dono: a célula não "contém" ninguém,
  -- isto só registra de onde ele sai numa nova promoção).
  ADD COLUMN aggregated_in_cohort uuid REFERENCES population_cohorts (id),
  -- Proteções contra rebaixamento (ver §7.3).
  ADD COLUMN demotion_locked_reason text;

ALTER TABLE citizens ADD CONSTRAINT citizens_population_tier_kind CHECK (
  (kind = 'player') = (population_tier IS NULL)
);
ALTER TABLE citizens ADD CONSTRAINT citizens_aggregated_has_cohort CHECK (
  (population_tier = 'aggregated') = (aggregated_in_cohort IS NOT NULL)
);
```

Migração dos dados existentes: todo `npc` vira `population_tier = 'individual'` (o Carlos e a família, semeados pelo F1-10), com um evento `seed` por pessoa (§4.3) para o total fechar desde o início.

### 4.3 Livro demográfico (`demographic_events`)

Um evento demográfico é um conjunto de **movimentos** que somam o efeito no total; cada movimento tira ou põe pessoas num estoque.

```sql
CREATE TABLE demographic_events (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  idempotency_key text NOT NULL UNIQUE CHECK (length(idempotency_key) BETWEEN 1 AND 200),
  type            text NOT NULL CHECK (type IN (
                    'seed', 'birth', 'death', 'immigration', 'emigration', 'internal_migration',
                    'aging', 'status_change', 'promotion', 'demotion', 'adjustment')),
  caused_by       text NOT NULL CHECK (length(caused_by) > 0),
  virtual_time    timestamptz NOT NULL,
  created_xact    xid8 NOT NULL DEFAULT pg_current_xact_id(),
  created_at      timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE demographic_moves (
  id          bigserial PRIMARY KEY,
  event_id    uuid NOT NULL REFERENCES demographic_events (id),
  region_code text NOT NULL REFERENCES regions (code),
  -- exatamente um estoque: uma célula de coorte OU um cidadão individual
  cohort_id   uuid REFERENCES population_cohorts (id),
  citizen_id  uuid REFERENCES citizens (id),
  delta       integer NOT NULL CHECK (delta <> 0),
  CHECK ((cohort_id IS NULL) <> (citizen_id IS NULL)),
  CHECK (citizen_id IS NULL OR delta IN (-1, 1))
);
CREATE INDEX demographic_moves_event_idx  ON demographic_moves (event_id);
CREATE INDEX demographic_moves_region_idx ON demographic_moves (region_code);
```

Invariantes por **tipo** (constraint trigger `DEFERRABLE INITIALLY DEFERRED`, avaliado no COMMIT, como o `lw_ledger_check_balanced`):

| Tipo | Soma dos `delta` no estado | Soma por região | Exemplo |
|---|---|---|---|
| `promotion`, `demotion`, `aging`, `status_change` | 0 | 0 em cada região | célula −1, cidadão +1, mesma região |
| `internal_migration` | 0 | ≠ 0 permitido | Sandy Shores −3, Los Santos +3 |
| `birth`, `immigration`, `seed` | > 0 | | |
| `death`, `emigration` | < 0 | | |
| `adjustment` | qualquer | | só por comando de admin, com motivo; aparece no relatório |

Mais: só inserção (triggers de UPDATE/DELETE/TRUNCATE recusam, igual ao ledger); movimentos só na mesma transação SQL que criou o evento (`created_xact`, igual ao ledger) para um retry com a mesma chave não acrescentar movimentos; o `region_code` de um movimento de cidadão tem de ser o `citizens.region` no COMMIT.

Totais derivados (view, ou tabela materializada atualizada no mesmo COMMIT se o benchmark pedir):

```sql
CREATE VIEW population_totals AS
SELECT region_code, sum(delta)::bigint AS total
  FROM demographic_moves GROUP BY region_code;
```

## 5. Reconciliação (F3-05)

A regra do documento vira três igualdades, checadas por região e no estado:

```
(R1) total(região)  = Σ size das células da região + nº de cidadãos npc 'individual' vivos na região
(R2) para cada célula:  size = Σ delta dos movimentos da célula
(R3) para cada cidadão npc 'individual' vivo:  Σ delta dos movimentos dele = 1   (e = 0 para 'aggregated', morto ou emigrado)
```

"Vivo na região" = `kind = 'npc' AND population_tier = 'individual' AND status IN ('alive','missing') AND region = :r`. `missing` conta (a pessoa existe, só não se sabe onde); `dead` e `emigrated` saem por eventos `death`/`emigration`.

Onde é checado:

1. **No COMMIT** de cada evento (constraint trigger), só para as regiões e células tocadas pelo evento: R2 da célula e R3 do cidadão são O(1) com os índices; R1 da região é O(células da região + cidadãos da região), barato no MVP (≈ 400 + 100 linhas). Se o benchmark mostrar custo, R1 sai do COMMIT e fica só no item 2.
2. **Job de reconciliação** no tick lento (e sob demanda no painel): recalcula R1, R2 e R3 para tudo, grava `population_reconciliations (virtual_time, region_code, total, cohorts, individuals, ok, detail)` e, se falhar, gera evento de alerta. **Nunca corrige sozinho**: correção é `adjustment` com motivo, por admin.
3. **Teste de propriedade** (vitest + gerador aleatório de sequências de eventos): R1–R3 valem depois de qualquer sequência válida.

Mudanças em `citizens` que tiram alguém da contagem (`status` para `dead`/`emigrated`, `population_tier`, `region`) só são aceitas na mesma transação de um evento demográfico (variável `lw.demographic_event`, mesmo mecanismo da §4.1). Sem isso um `UPDATE` solto quebraria R1 sem deixar rastro.

## 6. Gerador de individualizados (F3-02)

Entrada: estado atual das coortes, meta `LW_POP_INDIVIDUAL_RATIO` (padrão 0,10; **meta, não limite**, documento §5.2), semente `LW_POP_SEED`, região.

Algoritmo (por região, até a meta ou até `max_households` por execução):

1. **Escolher um tipo de domicílio** por pesos de config (`single`, `couple`, `couple_kids`, `single_parent`, `elderly`), com 1 a 5 pessoas.
2. **Para cada membro**, escolher uma célula compatível com o papel (adulto responsável: `age_band >= 25_34`; filho: `0_4`/`5_14`/`15_24` com `work_status` `child`/`student`; cônjuge: faixa vizinha à do responsável) **com probabilidade proporcional a `size`**. Célula com `size = 0` não pode ser escolhida. Se nenhuma servir, descarta o domicílio inteiro (nada é gravado).
3. **Materializar a pessoa** a partir da célula: `birth_date` uniforme dentro da faixa (em relação à hora virtual), `sex` da célula, nome de listas de config (sem nomes reais de pessoas públicas), `traits` mínimos; se `employed`, uma `occupation` com salário dentro da `income_band`; se `unemployed`/`inactive`/`retired`, sem ocupação ativa.
4. **Residência**: um `household` + `place` do tipo `residence` na região, escolhido de um catálogo de coordenadas de casas conhecidas (`places` com `source` do arquivo de catálogo). Sem casa livre ⇒ descarta o domicílio.
5. **Gravar tudo numa transação**: cidadãos, domicílio, ocupações e **um** evento `promotion` com chave `gen:<seed>:<region>:<n>` contendo, para cada membro, célula −1 e cidadão +1.

Propriedades:
- **Reprodutível**: mesma semente + mesmo estado ⇒ mesmos domicílios (PRNG próprio, ex.: `pure-rand`/xoshiro, nunca `Math.random`).
- **Idempotente**: rodar de novo com a mesma semente não cria nada (chaves já usadas ⇒ `ON CONFLICT DO NOTHING` no evento e a transação inteira não grava pessoas).
- **Coerente**: a distribuição dos individualizados acompanha a das coortes (teste estatístico com tolerância, §9 GEN-04).
- **Nunca dados sensíveis reais**: nomes e endereços fictícios.

Seed inicial do MVP (1.000 pessoas): primeiro `seed` cria as células com tamanhos de uma tabela de config por região (ex.: pirâmide etária e renda ilustrativas, documento §6.5 diz que os números não são calibrados); depois o gerador promove até ~100. O Carlos e a família (F1-10) entram como `seed` direto em `individual`, então o gerador conta com eles na meta.

## 7. Promoção e rebaixamento (F3-06)

### 7.1 Promoção de uma pessoa nova (coorte → cidadão)

Gatilhos (documento §5.4): o motor precisa de uma pessoa concreta que ainda não existe — testemunha de um incidente, funcionário contratado, parente de um individualizado, candidato político. O chamador informa a **região** e um **filtro de célula** (ex.: `age_band in (25_34, 35_44)`, `work_status = unemployed`).

Transação:
1. `SELECT ... FROM population_cohorts WHERE <filtro> AND size > 0 FOR UPDATE` e sorteia uma célula proporcional a `size`. Nenhuma ⇒ erro `no_cohort_member` (o chamador decide; nada é criado).
2. Materializa como no gerador (§6 passo 3), `population_tier = 'individual'`.
3. Evento `promotion` (chave dada pelo chamador, ex.: `promote:incident:<uuid>:witness:1`): célula −1, cidadão +1.

Reenviar com a mesma chave devolve o mesmo cidadão (lookup do evento pela chave), sem criar outro.

### 7.2 Rebaixamento (cidadão → coorte)

Usado quando o número de individualizados passa muito da meta e alguém deixou de ser relevante. **Nunca apaga** (documento §5.4).

Transação:
1. Checa as proteções (§7.3). Protegido ⇒ erro `demotion_locked`.
2. Calcula a célula **atual** do cidadão: região, faixa etária pela `birth_date` e hora virtual, `sex` de `traits` (obrigatório para npc a partir desta migração), renda e situação pela `occupation` ativa.
3. Evento `demotion`: cidadão −1, célula +1; `population_tier = 'aggregated'`, `aggregated_in_cohort = <célula>`.
4. O cidadão continua com nome, família, memórias, ledger e histórico. Ele **sai** dos ticks de agenda e de IA (camadas do ADR 0007) e não é materializado; outros NPCs ainda podem lembrar dele.

### 7.3 Proteções contra rebaixamento

Não pode ser rebaixado quem tiver qualquer um destes, conferido no momento:
- contrato/ocupação vigente com jogador (`occupations.employer_citizen_id` de `kind = 'player'`) — ex.: Carlos contratado;
- tarefa `pending`/`in_progress`;
- conta com saldo ≠ 0 que não seja de domicílio (dinheiro pessoal não "some" numa coorte);
- memória com `importance >= 8` nos últimos `LW_POP_DEMOTION_RECENT_DAYS` (padrão 30 dias virtuais) ou citado em memória de outro individualizado nesse período;
- cargo político, processo, incidente aberto (quando existirem, Fase 5);
- `demotion_locked_reason` preenchido à mão (admin);
- domicílio com outro membro `individual` (rebaixa-se a família inteira ou ninguém, para não deixar criança individual com pais agregados).

### 7.4 Re-promoção da mesma pessoa

Quando alguém rebaixado volta a importar (ex.: o jogador manda mensagem para um número antigo), o motor promove **o mesmo cidadão**, não um novo:
1. Recalcula a célula atual dele (ele pode ter envelhecido de faixa; o tick `aging` move contagens entre células, então a pessoa está "em algum lugar" da região com a faixa nova).
2. Tira 1 dessa célula; se `size = 0`, tenta a célula de origem `aggregated_in_cohort` e depois as vizinhas (mesma região, mesma faixa etária e sexo, qualquer renda/situação). Nenhuma com `size > 0` ⇒ erro `no_cohort_member` e um alerta de reconciliação (algo tirou gente da célula sem evento).
3. Evento `promotion`: célula −1, cidadão +1; `population_tier = 'individual'`, `aggregated_in_cohort = NULL`.

Como R3 exige soma de movimentos do cidadão = 1 enquanto `individual`, promover duas vezes sem rebaixar no meio falha no COMMIT: **não há como duplicar uma pessoa**.

### 7.5 Concorrência

- Toda operação trava as células tocadas com `SELECT ... FOR UPDATE` em ordem de `id` (evita deadlock) e o cidadão com `FOR UPDATE`.
- O gerador, a promoção e o rebaixamento rodam no worker do motor; o job de reconciliação só lê (snapshot `REPEATABLE READ`).

## 8. API e observabilidade (mínimo)

- `GET /v1/admin/population/summary?region=` → totais, células não vazias, individualizados, última reconciliação.
- Métricas: `population_total{region}`, `population_individuals{region}`, `population_ratio{region}`, `population_reconciliation_ok` (documento §15: "consistência populacional").
- Nenhuma rota da ponte muda: população é assunto só do motor.

## 9. Casos de teste (Given / When / Then)

Todos em vitest contra o Postgres do docker-compose, com PRNG semeado.

### Coortes e livro
- **COH-01** Given migração aplicada. When `seed` com 900 pessoas em células de Los Santos e Sandy Shores. Then `population_totals` = 900 e R1–R3 valem.
- **COH-02** Given uma célula com `size = 5`. When `UPDATE population_cohorts SET size = 6` fora de evento. Then erro; `size` continua 5.
- **COH-03** Given uma célula `0_4` + `employed`. When inserir. Then CHECK recusa.
- **COH-04** Given evento `promotion` cujos movimentos somam +1 no estado. When COMMIT. Then o constraint trigger recusa e nada fica gravado.
- **COH-05** Given evento gravado. When tentar `UPDATE`/`DELETE` em `demographic_events` ou `demographic_moves`. Then erro (só inserção).
- **COH-06** Given evento com chave `k` já gravado em outra transação. When nova transação insere movimentos apontando para ele. Then erro (`created_xact`); nada duplica.

### Reconciliação
- **REC-01** Given estado após COH-01 + 100 promoções. Then R1 por região e no estado; total continua 900 + individuais semeados (Carlos e família).
- **REC-02** Given um `UPDATE citizens SET status = 'dead'` sem evento. Then erro; com evento `death` (cidadão −1) passa e o total cai 1.
- **REC-03** Given `internal_migration` de 3 pessoas de uma célula de Sandy Shores para a equivalente de Los Santos. Then total do estado igual, Sandy −3, Los Santos +3.
- **REC-04** Given um `adjustment` de +2 numa célula feito por admin. Then o job de reconciliação fica ok e o relatório lista o ajuste com motivo.
- **REC-05** (propriedade) Given qualquer sequência aleatória de 500 eventos válidos (gerador de operações). Then R1–R3 valem ao fim e depois de cada COMMIT.
- **REC-06** Given banco com divergência injetada por superusuário (célula alterada desabilitando o trigger). When job. Then registra `ok = false`, gera alerta e **não** corrige.

### Gerador
- **GEN-01** Given coortes de COH-01, semente `s`. When gerador até 10%. Then ~90 individualizados gerados (+ família do Carlos ≈ 100), R1–R3 valem, todos com casa, região e idade dentro da faixa da célula de origem.
- **GEN-02** Given o mesmo estado e semente. When rodar de novo. Then nenhum cidadão novo (idempotente).
- **GEN-03** Given dois bancos iguais e a mesma semente. Then os mesmos nomes, idades e casas (reprodutível).
- **GEN-04** Given 10.000 pessoas em coortes. When gerar 1.000. Then a distribuição por `age_band`/`income_band` dos gerados difere da das coortes em menos de 5 pontos percentuais por categoria.
- **GEN-05** Given região sem casas livres no catálogo. Then nenhum domicílio criado e nenhum movimento gravado (tudo ou nada).
- **GEN-06** Given só células com `size = 0` para adultos. Then nenhum domicílio criado; erro reportado.

### Promoção e rebaixamento
- **PRO-01** Given célula `25_34/f/low/unemployed` com `size = 3`. When promover testemunha com esse filtro e chave `k`. Then `size = 2`, um cidadão novo `individual`, total inalterado.
- **PRO-02** Given PRO-01. When repetir com a chave `k`. Then devolve o mesmo cidadão; `size` continua 2.
- **PRO-03** Given filtro sem célula com `size > 0`. Then `no_cohort_member`, nada criado.
- **DEM-01** Given cidadão `individual` sem proteções. When rebaixar. Then `population_tier = 'aggregated'`, célula da idade atual +1, total inalterado, memórias e contas intactas.
- **DEM-02** Given Carlos contratado por jogador. When rebaixar. Then `demotion_locked`; nada muda.
- **DEM-03** Given cidadão com tarefa `in_progress`. Then `demotion_locked`.
- **DEM-04** Given casal `individual` com filho `individual`. When rebaixar só o pai. Then `demotion_locked` (domicílio); rebaixar o domicílio inteiro passa num só evento.
- **DEM-05** Given cidadão rebaixado aos 34 anos, e o tick `aging` moveu a contagem para `35_44`. When re-promover. Then sai da célula `35_44` correspondente, volta como o **mesmo** `citizen_id`, total inalterado.
- **DEM-06** Given cidadão `individual`. When promover de novo (sem rebaixar). Then COMMIT recusa por R3; nada duplica.
- **DEM-07** Given rebaixamento e re-promoção concorrentes do mesmo cidadão. Then um vence, o outro falha por trava/R3; R1–R3 valem.

### Persistência
- **PER-01** Given estado após GEN-01. When reiniciar o motor. Then totais, células e camadas iguais; o job de reconciliação fica ok.

## 10. Riscos

| Risco | Impacto | Mitigação |
|---|---|---|
| Checagem de R1 no COMMIT fica cara com 10.000+ pessoas | Escrita lenta | Medir; mover R1 para o job e manter R2/R3 no COMMIT (custo O(1)) |
| Explosão de células ao acrescentar dimensões | Muitas linhas vazias | Só acrescentar dimensão com consumidor; migração que divide células proporcionalmente, com evento `status_change` |
| `sex` em `traits` não existe para NPCs antigos | Rebaixamento não acha a célula | A migração exige `sex` para npc (backfill do seed do Carlos) |
| Renda derivada da `occupation` muda de faixa com aumento | Célula "errada" no rebaixamento | A célula é calculada no momento do rebaixamento; é o comportamento correto |
| Catálogo de casas pequeno | Gerador para cedo | Catálogo de coordenadas é dado de config; registrar o limite no relatório do gerador |
| Rebaixar para "forçar" 10% apagaria histórias | Viola o documento §5.4 | Rebaixar nunca apaga; proteções §7.3; a meta é teto suave, não obrigação |
| Ajuste manual vira hábito | Total deixa de significar algo | `adjustment` só por admin, com motivo obrigatório e listado no relatório |

## 11. Consequências

- O total da população passa a ter a mesma garantia que o dinheiro: derivado de um livro só de inserção, que fecha por construção.
- O teste do documento §16 ("soma das coortes + individualizados fecha com a população total") vira REC-01/REC-05.
- Nascimento, morte, envelhecimento e migração (F3-03/F3-04) só precisam definir **taxas** e emitir eventos dos tipos já previstos.
- As camadas de atividade (ADR 0007) usam `population_tier`: só `individual` entra no agendador; `aggregated` não gasta tick.
