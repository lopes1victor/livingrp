-- 0024 — Consequências da morte de NPC, parte 1 (F3-03; pendência do #45 em docs/BACKLOG.md).
--
-- 1) household_members: motivo e causa da saída. Na morte, o óbito grava left_at no MESMO COMMIT
--    (left_reason = 'death'); composição familiar e regra de nascimento já só olham left_at IS NULL.
--    Por enquanto o motivo só existe para a morte: a emigração entre regiões (F3-04) leva o domicílio
--    inteiro e não grava left_at. Outro motivo, quando surgir, amplia este CHECK em migração própria.
--    Backfill: quem já morreu antes desta migração sai do domicílio agora (com a causa do óbito,
--    quando ela tem o formato de causa; senão 'migration:0024').
-- 2) job_vacancies: o posto de empregado do morto vira vaga aberta (sem preenchimento automático).
-- 3) business_successions: sucessão pendente quando o morto era dono do próprio negócio
--    (ocupação autônoma) ou empregador de outros cidadãos. Quem herda fica para o ADR 0008 (#48).
--
-- Não insere nem altera NPC (regra 7 não se aplica). Só depende de 0001/0003/0005/0008/0017/0020;
-- dá o mesmo resultado em qualquer ordem relativa às demais.

ALTER TABLE household_members
  ADD COLUMN left_reason    text CHECK (left_reason IN ('death')),
  ADD COLUMN left_caused_by text CHECK (left_caused_by IS NULL OR lw_caused_by_ok(left_caused_by)),
  ADD CONSTRAINT household_members_left_reason_needs_left CHECK (left_reason IS NULL OR left_at IS NOT NULL);

UPDATE household_members m
   SET left_at = greatest(coalesce(c.status_changed_at, now()), m.joined_at),
       left_reason = 'death',
       left_caused_by = CASE WHEN c.status_caused_by IS NOT NULL AND lw_caused_by_ok(c.status_caused_by)
                             THEN c.status_caused_by ELSE 'migration:0024' END
  FROM citizens c
 WHERE c.id = m.citizen_id AND c.status = 'dead' AND m.left_at IS NULL;

CREATE TABLE job_vacancies (
  id                      uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  -- 'vacancy:death:<occupation_id>': uma vaga por posto vago, reprocessar não duplica.
  idempotency_key         text NOT NULL UNIQUE CHECK (length(idempotency_key) BETWEEN 1 AND 200),
  vacated_occupation_id   uuid NOT NULL UNIQUE REFERENCES occupations (id),
  previous_citizen_id     uuid NOT NULL REFERENCES citizens (id),
  -- Cargo, nunca o nome de quem ocupava.
  title                   text NOT NULL CHECK (length(btrim(title)) > 0),
  salary_cents            bigint NOT NULL CHECK (salary_cents >= 0),
  pay_period              text NOT NULL CHECK (pay_period IN ('hourly', 'daily', 'weekly', 'monthly')),
  schedule                jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(schedule) = 'object'),
  employer_citizen_id     uuid REFERENCES citizens (id),
  employer_business_id    uuid,
  region                  text REFERENCES regions (code),
  reason                  text NOT NULL CHECK (reason IN ('death')),
  status                  text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'filled', 'cancelled')),
  filled_by_occupation_id uuid REFERENCES occupations (id),
  caused_by               text NOT NULL CHECK (lw_caused_by_ok(caused_by)),
  virtual_time            timestamptz NOT NULL,
  created_at              timestamptz NOT NULL DEFAULT now(),
  updated_at              timestamptz NOT NULL DEFAULT now(),
  CHECK ((status = 'filled') = (filled_by_occupation_id IS NOT NULL))
);

CREATE INDEX job_vacancies_open_idx ON job_vacancies (region, created_at) WHERE status = 'open';
CREATE INDEX job_vacancies_employer_idx ON job_vacancies (employer_citizen_id) WHERE employer_citizen_id IS NOT NULL;

CREATE TRIGGER job_vacancies_updated_at BEFORE UPDATE ON job_vacancies
  FOR EACH ROW EXECUTE FUNCTION lw_set_updated_at();

CREATE TABLE business_successions (
  id                       uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  -- 'succession:death:<citizen_id>:self_employment:<occupation_id>' ou 'succession:death:<citizen_id>:employer'.
  idempotency_key          text NOT NULL UNIQUE CHECK (length(idempotency_key) BETWEEN 1 AND 200),
  deceased_citizen_id      uuid NOT NULL REFERENCES citizens (id),
  kind                     text NOT NULL CHECK (kind IN ('self_employment', 'employer')),
  -- self_employment: a ocupação autônoma encerrada pela morte.
  occupation_id            uuid REFERENCES occupations (id),
  -- employer: ocupações vigentes de quem trabalhava para o morto (seguem abertas até a sucessão).
  employee_occupation_ids  uuid[] NOT NULL DEFAULT '{}',
  status                   text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'resolved')),
  caused_by                text NOT NULL CHECK (lw_caused_by_ok(caused_by)),
  virtual_time             timestamptz NOT NULL,
  created_at               timestamptz NOT NULL DEFAULT now(),
  CHECK ((kind = 'self_employment') = (occupation_id IS NOT NULL)),
  CHECK (kind <> 'employer' OR cardinality(employee_occupation_ids) > 0)
);

CREATE INDEX business_successions_pending_idx ON business_successions (deceased_citizen_id) WHERE status = 'pending';
