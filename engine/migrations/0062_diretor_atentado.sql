-- 0062: diretor político, DIR-05 (ADR 0015 §6.3, a parte da DIR-05 na migração B): o atentado.
--
-- - activity_jobs.kind: o CHECK reescrito com a lista INTEIRA (regra 3 do MIGRATIONS.md), no mesmo
--   texto da 0056 e da 0059 (a lista unida, com `pol_strike` e `dir_contract_pay`, os jobs do
--   atentado, terminando em `agr_restitution`). Nenhum valor novo: só garante a lista do atentado
--   qualquer que seja a ordem em que as três chegaram;
-- - aggression_triggers.kind e aggression_evaluations.trigger: aceitam `contract` (o gatilho do executor
--   contratado, P = LW_DIR_CONTRACT_P); os CHECKs da 0035 nasceram sem nome e o PostgreSQL os chamou
--   `aggression_triggers_kind_check` e `aggression_evaluations_trigger_check`;
-- - lw_justice_crime_ok: aceita `conspiracy` (função recriada com a lista inteira);
-- - conspiracy_events.kind: aceita `contracted` (o N5 aplicado), `paid` (o contrato pago pelo
--   ledger), `strike` (cada tentativa do pol_strike) e `executed` (a cena do ADR 0013 aberta). O
--   índice de "uma vez por conspiração" ganha `contracted`, `paid` e `executed`; `strike` repete (uma
--   por tentativa, com o número em `detail.n`).
--
-- Nenhum tipo de tarefa novo (a aproximação usa DRIVE_TO). Não insere NPC: o conjunto fixo de
-- executores e intermediários nasce no boot (domain/politics/contractors.ts), nunca por migração
-- (regra 7). Só recria CHECKs, uma função e um índice com nome fixo: o resultado é o mesmo em
-- qualquer ordem relativa às outras migrações abertas. Depende de 0022, 0026, 0035, 0058 e 0059.

-- ---------------------------------------------------------------------------
-- 1. Jobs: lista INTEIRA do CHECK de kind.
-- ---------------------------------------------------------------------------
ALTER TABLE activity_jobs DROP CONSTRAINT IF EXISTS activity_jobs_kind_check;
ALTER TABLE activity_jobs
  ADD CONSTRAINT activity_jobs_kind_check
  CHECK (kind IN ('layer_a', 'layer_b_plan', 'layer_c_step', 'relevance', 'agr_eval', 'agr_close',
                  'pol_select', 'pol_eval', 'pol_strike', 'dir_contract_pay', 'agr_restitution'));

-- ---------------------------------------------------------------------------
-- 2. Gatilho `contract` da agressão.
-- ---------------------------------------------------------------------------
ALTER TABLE aggression_triggers DROP CONSTRAINT IF EXISTS aggression_triggers_kind_check;
ALTER TABLE aggression_triggers
  ADD CONSTRAINT aggression_triggers_kind_check
  CHECK (kind IN ('provocation', 'encounter', 'scene_step', 'contract'));

ALTER TABLE aggression_evaluations DROP CONSTRAINT IF EXISTS aggression_evaluations_trigger_check;
ALTER TABLE aggression_evaluations
  ADD CONSTRAINT aggression_evaluations_trigger_check
  CHECK (trigger IN ('provocation', 'encounter', 'scene_step', 'contract'));

-- ---------------------------------------------------------------------------
-- 3. Crime `conspiracy` (lista inteira).
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION lw_justice_crime_ok(c text) RETURNS boolean
LANGUAGE sql IMMUTABLE AS $$
  SELECT c IN ('theft', 'robbery', 'assault', 'kidnapping', 'attempted_homicide', 'homicide',
               'corruption', 'abuse_of_power', 'escape', 'conspiracy')
$$;

-- ---------------------------------------------------------------------------
-- 4. Eventos do atentado na conspiração.
-- ---------------------------------------------------------------------------
ALTER TABLE conspiracy_events DROP CONSTRAINT IF EXISTS conspiracy_events_kind_check;
ALTER TABLE conspiracy_events
  ADD CONSTRAINT conspiracy_events_kind_check
  CHECK (kind IN ('formed', 'joined', 'refused', 'armed', 'warning', 'aborted', 'contracted', 'paid', 'strike', 'executed'));

DROP INDEX IF EXISTS conspiracy_events_once;
CREATE UNIQUE INDEX conspiracy_events_once ON conspiracy_events (conspiracy_id, kind, coalesce(citizen_id, '00000000-0000-0000-0000-000000000000'::uuid))
  WHERE kind IN ('formed', 'joined', 'refused', 'armed', 'aborted', 'contracted', 'paid', 'executed');
