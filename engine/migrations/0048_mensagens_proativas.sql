-- 0048: mensagens proativas de NPC (presença do governador: assessoria e imprensa).
--
-- Cada SMS que um NPC manda por iniciativa própria (sem ser resposta a um turno do agente) fica
-- registrado aqui, além do phone.send_message em bridge_commands:
--  * histórico da conversa: o agente do NPC lê estas linhas junto com as decisões do par
--    (readRecentDialogue), então sabe o que perguntou quando o contato responde;
--  * um assunto por versão do dado: UNIQUE (canal, destinatário, assunto) impede repetir o mesmo aviso;
--  * limite por destinatário em tempo real: o último sent_at do canal sai do índice, sem varrer
--    bridge_commands.
-- Só objetos novos. Só acréscimo.

CREATE TABLE npc_proactive_messages (
  id              bigserial PRIMARY KEY,
  channel         text NOT NULL CHECK (channel ~ '^[a-z][a-z_]{0,31}$'),
  npc_citizen_id  uuid NOT NULL REFERENCES citizens (id),
  to_citizen_id   uuid NOT NULL REFERENCES citizens (id),
  subject_key     text NOT NULL CHECK (length(subject_key) BETWEEN 1 AND 128),
  text            text NOT NULL CHECK (length(text) BETWEEN 1 AND 1000),
  -- idempotency_key do phone.send_message correspondente.
  command_key     text NOT NULL UNIQUE,
  virtual_time    timestamptz NOT NULL,
  -- Hora REAL do envio (limite por intervalo em segundos reais).
  sent_at         timestamptz NOT NULL,
  caused_by       text NOT NULL CHECK (lw_caused_by_ok(caused_by)),
  created_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (channel, to_citizen_id, subject_key)
);
CREATE INDEX npc_proactive_messages_pair_idx ON npc_proactive_messages (npc_citizen_id, to_citizen_id, virtual_time);
CREATE INDEX npc_proactive_messages_gate_idx ON npc_proactive_messages (channel, to_citizen_id, sent_at);

CREATE FUNCTION lw_proactive_append_only() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'npc_proactive_messages é só acréscimo (% bloqueado)', TG_OP USING ERRCODE = 'restrict_violation';
END;
$$;
CREATE TRIGGER npc_proactive_messages_append_only BEFORE UPDATE OR DELETE ON npc_proactive_messages
  FOR EACH ROW EXECUTE FUNCTION lw_proactive_append_only();
