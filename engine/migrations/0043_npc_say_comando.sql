-- Extensão conversa-presencial: o comando `npc.say` (fala presencial do NPC: legenda + fala ambiente) no CHECK
-- bridge_commands_known_type. A lista é a do main (0039) + `npc.say`. Outra migração pendente que
-- reescreva este CHECK (escort_follow, patrol, stop_target...) precisa incluir `npc.say` na lista dela;
-- a guardiã acerta a lista no merge que vier por último.
ALTER TABLE bridge_commands DROP CONSTRAINT bridge_commands_known_type;
ALTER TABLE bridge_commands
  ADD CONSTRAINT bridge_commands_known_type CHECK (type IN (
    'npc.materialize', 'npc.drive_to', 'npc.wait_for_player', 'npc.dematerialize',
    'phone.send_message', 'phone.suggest_contact', 'money.charge_player', 'money.pay_player',
    'gov.panel', 'npc.say'));
