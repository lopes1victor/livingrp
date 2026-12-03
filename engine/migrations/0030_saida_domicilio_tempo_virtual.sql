-- 0030 — Hora virtual da saída do domicílio (revisão do #52).
--
-- household_members.joined_at e left_at são hora REAL (padrão now(), CHECK left_at >= joined_at).
-- A vaga e a sucessão da morte gravam virtual_time, então a saída precisa da hora virtual também,
-- para ordenar saída e óbito no mesmo relógio. Gravar a hora virtual em left_at quebraria a
-- comparação com joined_at (os relógios andam em escalas diferentes), por isso a coluna é nova.
--
-- Quem grava: o óbito (applyDeathConsequencesTx, com a hora virtual do óbito) e a migração
-- interna de parte do domicílio (migrateIndividuals, com a hora virtual da migração).
--
-- Backfill das saídas por morte já gravadas: a hora virtual do último evento demográfico 'death'
-- do cidadão. Sem esse evento (morto fora do livro: jogador, não contado) e nas demais saídas
-- antigas (migração interna, sem motivo), fica NULL: não há hora virtual confiável, e inventar a do
-- mundo no momento da migração cairia numa semana errada. Quem lê a coluna trata
-- "left_at IS NOT NULL AND left_virtual_at IS NULL" como "saiu, hora virtual desconhecida".
--
-- Não insere nem altera NPC (regra 7 não se aplica).

ALTER TABLE household_members
  ADD COLUMN left_virtual_at timestamptz,
  ADD CONSTRAINT household_members_left_virtual_needs_left CHECK (left_virtual_at IS NULL OR left_at IS NOT NULL);

UPDATE household_members m
   SET left_virtual_at = (SELECT e.virtual_time
                            FROM demographic_events e JOIN demographic_moves dm ON dm.event_id = e.id
                           WHERE e.type = 'death' AND dm.citizen_id = m.citizen_id
                           ORDER BY e.virtual_time DESC LIMIT 1)
 WHERE m.left_reason = 'death' AND m.left_virtual_at IS NULL;
