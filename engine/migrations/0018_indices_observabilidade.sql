-- 0018 — Índices das métricas do painel (F1-14/D2, PR #40).
--
-- GET /v1/admin/metrics conta por janela de tempo em tabelas que só crescem. Sem índice, cada
-- chamada fazia seq scan em world_events (milhões de linhas em dias, com player.position).
-- - world_events(received_at): BRIN — a tabela é só de inserção e received_at cresce com ela;
--   o índice é minúsculo e barato de manter.
-- - bridge_commands(completed_at) e ai_usage(created_at): btree (tabelas menores, com UPDATE).
-- Só cria índices: dá o mesmo resultado em qualquer ordem relativa às outras migrações.

CREATE INDEX IF NOT EXISTS world_events_received_at_brin ON world_events USING brin (received_at);
CREATE INDEX IF NOT EXISTS bridge_commands_completed_at_idx ON bridge_commands (completed_at) WHERE completed_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS ai_usage_created_at_idx ON ai_usage (created_at);
