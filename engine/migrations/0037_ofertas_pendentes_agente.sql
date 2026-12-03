-- 0037 — Ofertas pendentes do agente (ADR 0004 §4.6, emenda de ofertas; PendingOfferStore).
--
-- Toda decisão `negotiate` do Validator põe uma oferta na mesa ("Fechado em R$ X por dia?",
-- "hora extra: R$ 150", "uns 20 minutos a mais"). O "sim" do turno seguinte resolve SEMPRE a
-- oferta gravada, nunca a mensagem nova. Onde cada tipo fica:
--   - job_wage (emprego): job_offers da 0008 (createJobOffer na transação da decisão; o "sim"
--     vira confirmJobOffer e o contrato em occupations);
--   - overtime_fee, delay, raise e pickup_place: esta tabela. `offer` guarda a PendingOffer
--     inteira, inclusive o pedido gravado (`replay`) que a hora extra/atraso destrava.
-- Só vale a oferta MAIS RECENTE do NPC com aquele jogador, somando as duas tabelas: ao gravar
-- uma nova, o motor marca as pendentes do par (nas duas) como 'superseded'.
--
-- Só objetos novos (tabela e índices com IF NOT EXISTS): dá o mesmo resultado em qualquer ordem
-- relativa às migrações reservadas 0034–0036.

CREATE TABLE IF NOT EXISTS agent_offers (
  -- 'offer:<inbound_event_id>' (id determinístico do Validator: reprocessar o turno não duplica).
  id                   text PRIMARY KEY CHECK (length(id) BETWEEN 1 AND 128),
  npc_citizen_id       uuid NOT NULL REFERENCES citizens (id),
  requester_citizen_id uuid NOT NULL REFERENCES citizens (id),
  kind                 text NOT NULL CHECK (kind IN ('overtime_fee', 'delay', 'raise', 'pickup_place')),
  offer                jsonb NOT NULL CHECK (jsonb_typeof(offer) = 'object'),
  status               text NOT NULL DEFAULT 'pending'
                         CHECK (status IN ('pending', 'accepted', 'declined', 'superseded')),
  created_virtual      timestamptz NOT NULL,
  expires_at_virtual   timestamptz NOT NULL,
  caused_by            text NOT NULL CHECK (length(btrim(caused_by)) > 0),
  resolved_virtual     timestamptz,
  resolved_caused_by   text,
  created_at           timestamptz NOT NULL DEFAULT now(),
  CHECK (expires_at_virtual > created_virtual),
  CHECK (npc_citizen_id <> requester_citizen_id),
  CHECK ((status = 'pending') = (resolved_virtual IS NULL))
);

-- No máximo uma oferta pendente por par NPC ↔ jogador (a nova substitui a anterior).
CREATE UNIQUE INDEX IF NOT EXISTS agent_offers_one_pending_per_pair
  ON agent_offers (npc_citizen_id, requester_citizen_id) WHERE status = 'pending';

-- Leitura do snapshot do turno: a oferta mais recente do par, em qualquer estado.
CREATE INDEX IF NOT EXISTS agent_offers_pair_recent_idx
  ON agent_offers (npc_citizen_id, requester_citizen_id, created_virtual DESC, created_at DESC);
CREATE INDEX IF NOT EXISTS job_offers_pair_recent_idx
  ON job_offers (npc_citizen_id, employer_citizen_id, created_virtual DESC, created_at DESC);
