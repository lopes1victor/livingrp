-- 0060: a briga no mundo pela ponte (ADR 0013 §7, AGR-03; capacidade `confront`).
--
-- O CHECK bridge_commands_known_type é recriado com `npc.confront`: lista UNIDA do main (a da 0049,
-- a última que recriou o CHECK) + `npc.confront`. Migração futura que recriar o CHECK precisa manter
-- `npc.confront`.
--
-- Os eventos novos (`npc.combat`, `player.health_state` e o `npc.perceived` `witnessed_act`) vão para
-- `world_events`, que não tem lista de tipos: nada a mudar lá.
--
-- Depende de 0001 (bridge_commands) e 0049 (lista do CHECK). Só o CHECK recriado.

ALTER TABLE bridge_commands DROP CONSTRAINT bridge_commands_known_type;
ALTER TABLE bridge_commands
  ADD CONSTRAINT bridge_commands_known_type CHECK (type IN (
    'npc.materialize', 'npc.drive_to', 'npc.wait_for_player', 'npc.dematerialize',
    'phone.send_message', 'phone.suggest_contact', 'money.charge_player', 'money.pay_player',
    'gov.panel', 'npc.escort_follow', 'npc.patrol', 'npc.stop_target', 'npc.say', 'story.scene',
    'npc.confront'));
