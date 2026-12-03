-- 0014 — Índice para "comando físico em voo por cidadão" (TaskEngine: physicalInFlight e
-- releaseQueued consultam bridge_commands pendentes npc.* por payload->>'citizen_id').
-- Parcial: só os pendentes de comando físico, que são poucos.
--
-- Esta migração roda inteira dentro de uma transação aberta pelo runner.

CREATE INDEX bridge_commands_pending_npc_citizen_idx
  ON bridge_commands ((payload->>'citizen_id'))
  WHERE status = 'pending' AND type LIKE 'npc.%';
