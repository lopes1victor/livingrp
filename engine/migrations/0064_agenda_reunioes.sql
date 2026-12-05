-- Agenda do governador, F5-20 primeira fatia (ADR 0018 §2.6): reuniões marcadas pela conversa.
-- Uma linha por pedido de reunião (o evento do pedido é único). A linha muda só de estado e de marcos;
-- cada passagem grava world_events gov.meeting.<estado>. Só tabela nova; não insere NPC.
CREATE TABLE gov_meetings (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  governor_citizen_id  uuid NOT NULL REFERENCES citizens (id),
  npc_citizen_id       uuid NOT NULL REFERENCES citizens (id),
  status               text NOT NULL CHECK (status IN ('proposed', 'scheduled', 'waiting', 'held', 'missed', 'declined', 'cancelled', 'expired')),
  -- Hora da reunião (virtual); nula só na recusa.
  starts_virtual       timestamptz NULL,
  -- Hora que o governador pediu (nula se ele não disse).
  requested_virtual    timestamptz NULL,
  asked_virtual        timestamptz NOT NULL,
  channel              text NOT NULL CHECK (channel IN ('sms', 'presencial')),
  source_event_id      uuid NOT NULL UNIQUE,
  -- Entradas da conta do NPC (cargo, relação, interesse, lealdade, escore, desfecho).
  decision             jsonb NOT NULL CHECK (jsonb_typeof(decision) = 'object'),
  reminded_virtual     timestamptz NULL,
  waiting_virtual      timestamptz NULL,
  attended_virtual     timestamptz NULL,
  closed_virtual       timestamptz NULL,
  caused_by            text NOT NULL CHECK (lw_caused_by_ok(caused_by)),
  created_at           timestamptz NOT NULL DEFAULT now(),
  updated_at           timestamptz NOT NULL DEFAULT now(),
  CHECK (governor_citizen_id <> npc_citizen_id),
  CHECK (status = 'declined' OR starts_virtual IS NOT NULL),
  CHECK (status NOT IN ('held') OR attended_virtual IS NOT NULL)
);

-- Uma reunião viva por par (governador, NPC).
CREATE UNIQUE INDEX gov_meetings_live_pair_idx ON gov_meetings (governor_citizen_id, npc_citizen_id)
  WHERE status IN ('proposed', 'scheduled', 'waiting');
-- O tick anda pelo estado e pela hora.
CREATE INDEX gov_meetings_status_idx ON gov_meetings (status, starts_virtual);
-- A agenda do governador (painel e ponte).
CREATE INDEX gov_meetings_governor_idx ON gov_meetings (governor_citizen_id, starts_virtual DESC);
