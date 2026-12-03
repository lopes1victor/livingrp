-- 0013 — Contrato motor ↔ ponte v0.2 (docs/CONTRACT.md): novo tipo de comando
-- `phone.suggest_contact` (telefonia, ADR 0003). Tipo novo no contrato = migração nova
-- (ver bridge_commands_known_type na 0002).
--
-- Ordem (docs/MIGRATIONS.md, regra 3): depende só da 0002 (que cria o CHECK). Nenhuma outra
-- migração mexe em bridge_commands_known_type, então o resultado é o mesmo em qualquer ordem
-- relativa às demais. Migração futura que acrescentar tipo deve partir desta lista.
ALTER TABLE bridge_commands DROP CONSTRAINT bridge_commands_known_type;
ALTER TABLE bridge_commands
  ADD CONSTRAINT bridge_commands_known_type CHECK (type IN (
    'npc.materialize', 'npc.drive_to', 'npc.wait_for_player', 'npc.dematerialize',
    'phone.send_message', 'phone.suggest_contact', 'money.charge_player', 'money.pay_player'));
