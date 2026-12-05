-- Diretor político, DIR-03 (R6 da revisão do #130): índice de memories por caused_by.
--
-- O "fato já é público" do diretor (domain/politics/options.ts, knownFacts) procura qualquer memória
-- com a mesma causa: `NOT EXISTS (… memories p WHERE p.caused_by = m.caused_by …)`. O único índice
-- com caused_by (memories_idem, 0011) começa por citizen_id, e a consulta varria a tabela inteira
-- sob a advisory que serializa o diretor. O mesmo índice serve ao `publishFact` (quem já tem memória
-- da causa) e a qualquer leitura por causa.
--
-- Esta migração roda inteira dentro de uma transação aberta pelo runner (sem CONCURRENTLY).
-- Só um índice novo: dá o mesmo resultado em qualquer ordem relativa às outras. Depende da 0011.

CREATE INDEX IF NOT EXISTS memories_caused_by_idx ON memories (caused_by) WHERE caused_by IS NOT NULL;
