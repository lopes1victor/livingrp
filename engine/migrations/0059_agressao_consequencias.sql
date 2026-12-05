-- 0059: agressão autônoma, AGR-04 (ADR 0013 §5, §6, §10): prisão do agressor e morte do jogador.
--
-- - activity_jobs.kind: o CHECK reescrito com a lista UNIDA (regra 3 do MIGRATIONS.md): a da 0035,
--   os jobs do diretor político da 0056 (DIR-01, PR aberto: `pol_select`, `pol_eval`, `pol_strike`,
--   `dir_contract_pay`) e `agr_restitution`. Qualquer ordem entre a 0056 e esta dá o mesmo CHECK desde
--   que a 0056 também traga `agr_restitution` (quem reescrever esse CHECK depois parte desta lista);
-- - incidents.details (jsonb, objeto): `serious`, `legitimate_defense` e a cena de origem
--   (ADR 0013 §5.1; a 0026 não tem coluna de detalhes);
-- - perceptions.source_institution (lista fechada: 'hospital'): a notícia do crime pelo hospital
--   (§5.2) é uma percepção `informant` cuja fonte é a instituição, não um cidadão. O CHECK do
--   informante passa a aceitar uma das duas fontes (nunca as duas); o observador continua um
--   cidadão (o policial que recebe a notícia);
-- - aggression_scenes: FK de incident_id para incidents (o vínculo que a 0035 deixou para cá) e
--   `result_real` (hora REAL em que o resultado do `npc.confront` chegou: o fechamento espera 10 s
--   sem queda do alvo, §5.1);
-- - player_down_episodes: hora virtual de início e fim, lugar da queda, última transição aplicada
--   (`last_seq`, dedupe do `player.health_state`) e `fee_source` do respawn (§6.1, §6.4).
--
-- Depende de 0022 (activity_jobs), 0026 (incidents, perceptions) e 0035 (cenas e episódios). Só
-- acrescenta colunas e recria CHECKs com nome fixo (o do informante é achado pela definição, já
-- que a 0026 não lhe deu nome): o resultado é o mesmo em qualquer ordem relativa às outras
-- migrações abertas. Não insere nem altera NPC (regra 7 não se aplica).

-- ---------------------------------------------------------------------------
-- 1. Jobs: lista UNIDA do CHECK de kind (0035 + 0056 + agr_restitution).
-- ---------------------------------------------------------------------------
ALTER TABLE activity_jobs DROP CONSTRAINT IF EXISTS activity_jobs_kind_check;
ALTER TABLE activity_jobs
  ADD CONSTRAINT activity_jobs_kind_check
  CHECK (kind IN ('layer_a', 'layer_b_plan', 'layer_c_step', 'relevance', 'agr_eval', 'agr_close',
                  'pol_select', 'pol_eval', 'pol_strike', 'dir_contract_pay', 'agr_restitution'));

-- ---------------------------------------------------------------------------
-- 2. Detalhes da ocorrência (a linha continua só de acréscimo: a coluna nasce com a linha).
-- ---------------------------------------------------------------------------
ALTER TABLE incidents ADD COLUMN IF NOT EXISTS details jsonb NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE incidents DROP CONSTRAINT IF EXISTS incidents_details_object;
ALTER TABLE incidents ADD CONSTRAINT incidents_details_object CHECK (jsonb_typeof(details) = 'object');

-- ---------------------------------------------------------------------------
-- 3. Percepção com fonte institucional (o hospital). O CHECK antigo do informante
--    (`channel <> 'informant' OR source_citizen_id IS NOT NULL`) não tem nome: é achado pela
--    definição e trocado por um com nome fixo.
-- ---------------------------------------------------------------------------
ALTER TABLE perceptions ADD COLUMN IF NOT EXISTS source_institution text;
DO $$
DECLARE
  c record;
BEGIN
  FOR c IN
    SELECT conname FROM pg_constraint
     WHERE conrelid = 'perceptions'::regclass AND contype = 'c'
       AND pg_get_constraintdef(oid) LIKE '%informant%' AND pg_get_constraintdef(oid) LIKE '%source_citizen_id IS NOT NULL%'
       AND pg_get_constraintdef(oid) NOT LIKE '%source_institution%'
  LOOP
    EXECUTE format('ALTER TABLE perceptions DROP CONSTRAINT %I', c.conname);
  END LOOP;
END
$$;
ALTER TABLE perceptions DROP CONSTRAINT IF EXISTS perceptions_source_institution_ck;
ALTER TABLE perceptions ADD CONSTRAINT perceptions_source_institution_ck
  CHECK (source_institution IS NULL OR source_institution IN ('hospital'));
ALTER TABLE perceptions DROP CONSTRAINT IF EXISTS perceptions_informant_source_ck;
ALTER TABLE perceptions ADD CONSTRAINT perceptions_informant_source_ck
  CHECK (channel <> 'informant' OR source_citizen_id IS NOT NULL OR source_institution IS NOT NULL);
-- Uma fonte só, e a institucional só no canal do informante.
ALTER TABLE perceptions DROP CONSTRAINT IF EXISTS perceptions_one_source_ck;
ALTER TABLE perceptions ADD CONSTRAINT perceptions_one_source_ck
  CHECK ((source_citizen_id IS NULL OR source_institution IS NULL) AND (source_institution IS NULL OR channel = 'informant'));

-- ---------------------------------------------------------------------------
-- 4. Cena: vínculo com a ocorrência e hora real do resultado.
-- ---------------------------------------------------------------------------
ALTER TABLE aggression_scenes ADD COLUMN IF NOT EXISTS result_real timestamptz;
ALTER TABLE aggression_scenes DROP CONSTRAINT IF EXISTS aggression_scenes_incident_fk;
ALTER TABLE aggression_scenes ADD CONSTRAINT aggression_scenes_incident_fk FOREIGN KEY (incident_id) REFERENCES incidents (id);
CREATE UNIQUE INDEX IF NOT EXISTS aggression_scenes_incident_idx ON aggression_scenes (incident_id) WHERE incident_id IS NOT NULL;

-- ---------------------------------------------------------------------------
-- 5. Episódio de queda: o que o motor grava (só por função de serviço, com evento de causa).
--    `started_at`/`ended_at` são hora REAL (carência e teto do episódio); as virtuais datam a
--    ocorrência e a notícia do hospital.
-- ---------------------------------------------------------------------------
ALTER TABLE player_down_episodes
  ADD COLUMN IF NOT EXISTS started_virtual timestamptz,
  ADD COLUMN IF NOT EXISTS ended_virtual   timestamptz,
  ADD COLUMN IF NOT EXISTS last_seq        bigint NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS x               double precision,
  ADD COLUMN IF NOT EXISTS y               double precision,
  ADD COLUMN IF NOT EXISTS z               double precision,
  ADD COLUMN IF NOT EXISTS fee_source      text;
ALTER TABLE player_down_episodes DROP CONSTRAINT IF EXISTS player_down_episodes_fee_source_ck;
ALTER TABLE player_down_episodes ADD CONSTRAINT player_down_episodes_fee_source_ck
  CHECK (fee_source IS NULL OR fee_source IN ('qbx_ambulancejob'));
ALTER TABLE player_down_episodes DROP CONSTRAINT IF EXISTS player_down_episodes_coords_ck;
ALTER TABLE player_down_episodes ADD CONSTRAINT player_down_episodes_coords_ck
  CHECK ((x IS NULL) = (y IS NULL) AND (y IS NULL) = (z IS NULL));
ALTER TABLE player_down_episodes DROP CONSTRAINT IF EXISTS player_down_episodes_attribution_ck;
ALTER TABLE player_down_episodes ADD CONSTRAINT player_down_episodes_attribution_ck
  CHECK ((scene_id IS NULL) = (attacker_citizen_id IS NULL));
CREATE INDEX IF NOT EXISTS player_down_episodes_scene_idx ON player_down_episodes (scene_id) WHERE scene_id IS NOT NULL;
