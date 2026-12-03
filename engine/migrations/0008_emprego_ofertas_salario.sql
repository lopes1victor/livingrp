-- 0008 — Emprego jogador ↔ NPC (C5 / F2-10): oferta pendente em dois turnos, contrato em
-- occupations e salário cobrado do jogador por período, pelo ledger.
--
-- Fluxo:
--   1. O NPC propõe ("Fechado em R$ X por dia?"): o DecisionCommitter (C3) grava uma
--      job_offers 'pending' com valor, unidade e expiração (idempotency_key única).
--   2. O jogador confirma: confirmJobOffer consome a oferta (FOR UPDATE) e cria o contrato
--      em occupations com o valor DA OFERTA (nunca do texto do turno). Expirada, recusada
--      ou já consumida não vira contrato; confirmar de novo devolve o mesmo contrato.
--   3. Tick lento: cada período vencido do contrato vira uma cobrança (money_request
--      'charge_player', chave salary:<occupation>:<n>) registrada em contract_pay_periods.
--      Falha de pagamento → aviso; N falhas seguidas → demissão por regra.
--   4. Encerramento: cobra, na mesma transação, os períodos completos vencidos até a saída
--      e o período parcial pró-rata por dia completo (arredondado para baixo em dólares).
--
-- Esta migração roda inteira dentro de uma transação aberta pelo runner.

-- ---------------------------------------------------------------------------
-- Oferta pendente
-- ---------------------------------------------------------------------------

CREATE TABLE job_offers (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  idempotency_key     text NOT NULL UNIQUE CHECK (length(idempotency_key) BETWEEN 1 AND 128),
  npc_citizen_id      uuid NOT NULL REFERENCES citizens (id),
  employer_citizen_id uuid NOT NULL REFERENCES citizens (id),
  role                text NOT NULL DEFAULT 'driver' CHECK (role IN ('driver')),
  -- Valor por unidade (pay_period), em centavos; múltiplo de 100 (cobrança ao Qbox).
  wage_cents          bigint NOT NULL CHECK (wage_cents > 0 AND wage_cents % 100 = 0),
  pay_period          text NOT NULL CHECK (pay_period IN ('daily', 'weekly')),
  status              text NOT NULL DEFAULT 'pending'
                        CHECK (status IN ('pending', 'accepted', 'declined', 'expired', 'superseded')),
  created_virtual     timestamptz NOT NULL,
  expires_at_virtual  timestamptz NOT NULL,
  caused_by           text NOT NULL CHECK (length(btrim(caused_by)) > 0),
  resolved_virtual    timestamptz,
  resolved_caused_by  text,
  decline_reason      text,
  occupation_id       uuid REFERENCES occupations (id),
  created_at          timestamptz NOT NULL DEFAULT now(),
  CHECK (expires_at_virtual > created_virtual),
  CHECK (npc_citizen_id <> employer_citizen_id),
  CHECK ((status = 'pending') = (resolved_virtual IS NULL)),
  CHECK ((status = 'accepted') = (occupation_id IS NOT NULL))
);

-- No máximo uma oferta pendente por par NPC ↔ empregador (a nova substitui a anterior).
CREATE UNIQUE INDEX job_offers_one_pending_per_pair
  ON job_offers (npc_citizen_id, employer_citizen_id) WHERE status = 'pending';
CREATE INDEX job_offers_pending_expiry_idx ON job_offers (expires_at_virtual) WHERE status = 'pending';

-- Como na 0006: roda no COMMIT (não trava world_clock no meio da transação da decisão).
CREATE CONSTRAINT TRIGGER job_offers_advance_clock
  AFTER INSERT ON job_offers
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION lw_world_clock_advance('created_virtual');

-- ---------------------------------------------------------------------------
-- Contrato = occupations (empregado de um jogador)
-- ---------------------------------------------------------------------------

ALTER TABLE occupations
  ADD COLUMN job_offer_id    uuid UNIQUE REFERENCES job_offers (id),
  ADD COLUMN ended_reason    text CHECK (ended_reason IN ('employer', 'self', 'nonpayment', 'admin')),
  ADD COLUMN ended_caused_by text;

ALTER TABLE occupations ADD CONSTRAINT occupations_ended_consistent CHECK (
  (valid_to IS NULL) = (ended_reason IS NULL) OR job_offer_id IS NULL
);

-- Um NPC pode ter vários contratantes (o Carlos é motorista autônomo; "um deslocamento por
-- vez" já impede conflito físico — ADR 0004 CON-01), mas cada jogador tem no máximo um
-- contrato vigente com o mesmo NPC.
CREATE UNIQUE INDEX occupations_one_open_contract_per_pair
  ON occupations (citizen_id, employer_citizen_id) WHERE employer_citizen_id IS NOT NULL AND valid_to IS NULL;

-- ---------------------------------------------------------------------------
-- Períodos de salário
-- ---------------------------------------------------------------------------

CREATE TABLE contract_pay_periods (
  occupation_id    uuid NOT NULL REFERENCES occupations (id),
  period_no        integer NOT NULL CHECK (period_no >= 0),
  -- Fim do período (salário pago no vencimento, em atraso), hora virtual.
  due_virtual      timestamptz NOT NULL,
  amount_cents     bigint NOT NULL CHECK (amount_cents > 0),
  money_request_id uuid NOT NULL UNIQUE REFERENCES money_requests (id),
  status           text NOT NULL DEFAULT 'requested'
                     CHECK (status IN ('requested', 'paid', 'failed', 'uncertain')),
  -- Período parcial (encerramento no meio): valor pró-rata por dia completo trabalhado.
  partial          boolean NOT NULL DEFAULT false,
  -- Envios do money.charge_player (1 = o primeiro); reenvio após jogador offline.
  charge_attempts  smallint NOT NULL DEFAULT 1 CHECK (charge_attempts >= 1),
  last_charge_virtual timestamptz,
  warned_virtual   timestamptz,
  caused_by        text NOT NULL CHECK (length(btrim(caused_by)) > 0),
  created_at       timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (occupation_id, period_no)
);

CREATE INDEX contract_pay_periods_open_idx ON contract_pay_periods (occupation_id) WHERE status IN ('requested', 'uncertain');

CREATE CONSTRAINT TRIGGER contract_pay_periods_advance_clock
  AFTER INSERT ON contract_pay_periods
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION lw_world_clock_advance('due_virtual');
