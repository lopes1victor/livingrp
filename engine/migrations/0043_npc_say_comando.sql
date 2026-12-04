-- Extensão conversa-presencial: o comando `npc.say` (fala presencial do NPC: legenda + fala ambiente) no CHECK
-- bridge_commands_known_type. A lista é a UNIDA: a do main (0039) + `npc.escort_follow` (0040, escolta)
-- + `npc.patrol` e `npc.stop_target` (0041, patrulha) + `npc.say`. Como esta migração roda depois
-- das duas, usar só a lista do main + npc.say apagaria esses três tipos. Valor a mais no CHECK é
-- inofensivo mesmo antes de essas frentes entrarem (sem comando daquele tipo, nada muda). Quem
-- reescrever o CHECK depois parte desta lista.
ALTER TABLE bridge_commands DROP CONSTRAINT bridge_commands_known_type;
ALTER TABLE bridge_commands
  ADD CONSTRAINT bridge_commands_known_type CHECK (type IN (
    'npc.materialize', 'npc.drive_to', 'npc.wait_for_player', 'npc.dematerialize',
    'phone.send_message', 'phone.suggest_contact', 'money.charge_player', 'money.pay_player',
    'gov.panel', 'npc.escort_follow', 'npc.patrol', 'npc.stop_target', 'npc.say'));
