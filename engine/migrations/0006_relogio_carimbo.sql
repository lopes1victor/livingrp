-- 0006 — Carimbo de hora virtual avança o relógio (B1, revisão do PR #10).
--
-- Invariante: world_clock.virtual_time >= toda hora virtual já gravada em qualquer
-- tabela. Assim a retomada após uma queda (VirtualClock.resume parte de world_clock)
-- nunca fica antes de um evento, lançamento, pedido de dinheiro, memória ou tarefa já
-- gravados, mesmo sem checkpoint recente.
--
-- No código, quem grava hora virtual pede o carimbo com `clock.stamp(client)` dentro
-- da própria transação (ver src/clock/clock.ts). Este trigger é a rede de segurança no
-- banco para qualquer caminho de escrita (serviço, script, seed).
--
-- TABELA NOVA COM HORA VIRTUAL: crie o trigger abaixo para ela, passando o nome da coluna.
--
-- O UPDATE só casa (e só trava a linha de world_clock) quando a hora gravada está À
-- FRENTE do relógio persistido; no caso comum (carimbo <= relógio) não há escrita.

CREATE FUNCTION lw_world_clock_advance() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  vt timestamptz := (to_jsonb(NEW) ->> TG_ARGV[0])::timestamptz;
BEGIN
  IF vt IS NOT NULL THEN
    UPDATE world_clock SET virtual_time = vt, updated_at = now()
     WHERE id AND virtual_time < vt;
  END IF;
  RETURN NULL;
END;
$$;

CREATE TRIGGER world_events_advance_clock
  AFTER INSERT ON world_events
  FOR EACH ROW EXECUTE FUNCTION lw_world_clock_advance('virtual_time');

CREATE TRIGGER ledger_transactions_advance_clock
  AFTER INSERT ON ledger_transactions
  FOR EACH ROW EXECUTE FUNCTION lw_world_clock_advance('virtual_time');

CREATE TRIGGER money_requests_advance_clock
  AFTER INSERT ON money_requests
  FOR EACH ROW EXECUTE FUNCTION lw_world_clock_advance('virtual_time');

CREATE TRIGGER memories_advance_clock
  AFTER INSERT ON memories
  FOR EACH ROW EXECUTE FUNCTION lw_world_clock_advance('virtual_time');

CREATE TRIGGER tasks_advance_clock
  AFTER INSERT OR UPDATE OF virtual_created_at ON tasks
  FOR EACH ROW EXECUTE FUNCTION lw_world_clock_advance('virtual_created_at');

-- Recupera o invariante para dados já gravados antes desta migração.
UPDATE world_clock
   SET virtual_time = GREATEST(
         virtual_time,
         (SELECT max(virtual_time) FROM world_events),
         (SELECT max(virtual_time) FROM ledger_transactions),
         (SELECT max(virtual_time) FROM money_requests),
         (SELECT max(virtual_time) FROM memories),
         (SELECT max(virtual_created_at) FROM tasks),
         (SELECT max(last_virtual_time) FROM world_ticks))
 WHERE id;
