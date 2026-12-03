-- 0027 — Índices parciais da densidade física por região (F3-08, revisão do #55).
--
-- A contagem de ocupantes (taskOccupants) roda a cada admissão, a cada tick rápido (vigia do
-- teto) e a cada /metrics. Sem índice, ela varre `tasks` inteira com filtro por JSON. Os dois
-- primeiros índices cobrem os dois ramos da consulta, com o MESMO predicado dela:
--   - tarefas abertas com episódio físico (poucas);
--   - tarefas encerradas nas últimas 24 h com episódio físico (faixa de finished_at).
-- O terceiro cobre a fila dos pedidos adiados (admissão e retryDeferred).
--
-- Esta migração roda inteira dentro de uma transação aberta pelo runner (sem CONCURRENTLY).

CREATE INDEX IF NOT EXISTS tasks_physical_open_idx
  ON tasks (assignee_citizen_id)
  WHERE status NOT IN ('completed', 'failed', 'cancelled')
    AND coalesce(params ->> 'physical', 'none') NOT IN ('none', 'queued');

CREATE INDEX IF NOT EXISTS tasks_physical_recent_idx
  ON tasks (finished_at)
  WHERE status IN ('completed', 'failed', 'cancelled')
    AND coalesce(params ->> 'physical', 'none') NOT IN ('none', 'queued');

CREATE INDEX IF NOT EXISTS tasks_materialize_deferred_idx
  ON tasks ((params -> 'materialize_deferred' ->> 'region'))
  WHERE status = 'en_route' AND params ? 'materialize_deferred';
