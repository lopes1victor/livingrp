-- 0029 — Índice por virtual_time dos player.position, que a 0022 nunca criou.
--
-- A 0022 pediu `CREATE INDEX IF NOT EXISTS world_events_player_position_idx ON world_events
-- (virtual_time) WHERE type = 'player.position'`. Esse nome já era do índice da 0009 (por
-- citizenid e ingest_seq), então o IF NOT EXISTS pulou a criação em todo banco migrado em ordem.
-- Este índice é o que a 0022 queria, com um nome que não colide. O índice da 0009 não muda.
--
-- test/arch/migration-index-names.test.ts reprova nomes de índice repetidos entre migrações.
--
-- Esta migração roda inteira dentro de uma transação aberta pelo runner (sem CONCURRENTLY).

CREATE INDEX IF NOT EXISTS world_events_player_position_vt_idx ON world_events (virtual_time)
  WHERE type = 'player.position';
