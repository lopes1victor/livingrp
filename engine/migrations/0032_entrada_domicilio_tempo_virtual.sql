-- 0032 — Hora virtual da entrada no domicílio (follow-up do F4-01; pendência do #66).
--
-- household_members.joined_at é hora REAL (padrão now()). A 0030 trouxe a saída em hora virtual
-- (left_virtual_at); com a entrada também em hora virtual, a filiação ao domicílio numa semana W
-- (folha semanal, ADR 0008 §5.2) sai do histórico nas duas pontas: pertence a W quem entrou antes
-- do fim de W e não saiu antes do início de W. Sem isso, quem troca de domicílio no meio de uma
-- recuperação era contado no lugar errado nas semanas ainda não fechadas.
--
-- Quem grava: o gerador (hora virtual da geração), o nascimento (hora virtual do nascimento) e o
-- seed do Carlos (hora do mundo no seed).
--
-- Backfill: a hora virtual do evento demográfico mais recente com movimento +1 do cidadão gravado
-- até a entrada (created_at <= joined_at). O gerador, o nascimento e o seed gravam o evento e o
-- vínculo na mesma transação, e os dois now() coincidem. Sem esse evento (vínculo gravado fora do
-- livro), fica NULL: quem lê a coluna trata NULL como "entrou antes de tudo" (o comportamento de
-- antes). É uma aproximação: um vínculo gravado fora do livro, de um cidadão que já tinha um +1
-- anterior, recebe a hora desse +1 antigo. O UPDATE reescreve numa transação só as linhas com
-- evento; com o volume atual é barato (subconsulta pelo índice demographic_moves_citizen_idx).
--
-- Sem CHECK de ordem entre entrada e saída virtuais: o tick demográfico grava o óbito na hora do
-- início do dia, que pode ficar antes da hora virtual da geração no mesmo dia. A filiação por semana
-- (ADR 0008 §5.2) não depende dessa ordem.
--
-- Não insere nem altera NPC (regra 7 não se aplica).

ALTER TABLE household_members ADD COLUMN joined_virtual_at timestamptz;

UPDATE household_members m
   SET joined_virtual_at = b.t
  FROM (SELECT m2.household_id, m2.citizen_id,
               (SELECT e.virtual_time
                  FROM demographic_moves dm JOIN demographic_events e ON e.id = dm.event_id
                 WHERE dm.citizen_id = m2.citizen_id AND dm.delta = 1 AND e.created_at <= m2.joined_at
                 ORDER BY e.created_at DESC, e.virtual_time DESC, e.id DESC LIMIT 1) AS t
          FROM household_members m2) b
 WHERE b.household_id = m.household_id AND b.citizen_id = m.citizen_id
   AND m.joined_virtual_at IS NULL AND b.t IS NOT NULL;
