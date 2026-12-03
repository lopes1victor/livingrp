-- 0031 — Relações, parte 2 (ADR 0010 §6, §7.2; revisão do #68): índices da verificação dos
-- compromissos, da fila do RelationshipEventConsumer em tempo VIRTUAL e das métricas por janela.
--
-- Depende de 0001 (tasks), 0010 (task_transitions), 0028 (social_acts, relationship_entries,
-- commitments, commitment_events). Só índices: não insere nem altera NPC (regra 7 não se aplica).
-- Esta migração roda inteira dentro de uma transação aberta pelo runner (sem CONCURRENTLY).

-- Fila do consumidor e verificador de deliver_task: tarefas que terminaram (falha ou conclusão),
-- por hora VIRTUAL da transição (a revisão do #68 pediu a mesma base de tempo dos períodos).
CREATE INDEX IF NOT EXISTS task_transitions_finished_vt_idx
  ON task_transitions (virtual_time) WHERE to_status IN ('completed', 'failed');

-- Compromissos abertos por tipo de objeto (verificadores por evento: pay, deliver_task, vote...).
CREATE INDEX IF NOT EXISTS commitments_open_kind_idx
  ON commitments ((object->>'kind'), created_virtual) WHERE status = 'open';
-- Compromissos abertos de um devedor (poda: par com compromisso aberto não é podado).
CREATE INDEX IF NOT EXISTS commitments_open_parties_idx
  ON commitments (creditor_ref, debtor_ref) WHERE status = 'open';

-- Um lançamento do ledger resolve no máximo um compromisso pay (revisão do #71).
CREATE UNIQUE INDEX IF NOT EXISTS commitment_events_ledger_once_idx
  ON commitment_events (verified_by) WHERE verified_by LIKE 'ledger:%';

-- /metrics por janela de tempo real (sem count(*) sobre tabelas que só crescem): BRIN nas
-- colunas de inserção, como a 0018 fez para world_events e bridge_commands.
CREATE INDEX IF NOT EXISTS social_acts_created_brin ON social_acts USING brin (created_at);
CREATE INDEX IF NOT EXISTS relationship_entries_created_brin ON relationship_entries USING brin (created_at);
CREATE INDEX IF NOT EXISTS commitment_events_created_brin ON commitment_events USING brin (created_at);
