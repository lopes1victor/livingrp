-- 0011 — Memória do cidadão (ADR 0004 §9.1, F2-03): delta sobre a `memories` da 0001.
-- Não recria a tabela. Acrescenta tipo, sujeito/predicado (fatos), confiança, arquivamento
-- e substituição, fixa o vocabulário de `source` e a idempotência por `caused_by`.

-- 1) Banco já usado, ANTES de qualquer constraint nova: linhas legadas duplicadas na chave de
--    idempotência impediriam o índice memories_idem. Toda linha legada vira 'episodic' sem
--    sujeito/predicado (colunas ainda não existem), então a chave é (citizen_id, caused_by).
--    A primeira (mais antiga) fica como está; as demais ganham um sufixo em caused_by, que
--    preserva a causa original para auditoria. Nada é apagado. Rodar antes dos CHECKs NOT VALID
--    importa: um UPDATE é checado contra eles, e linhas antigas com fonte fora do vocabulário,
--    conteúdo > 500 caracteres ou causa fora do formato derrubariam a migração.
WITH dup AS (
  SELECT id, row_number() OVER (PARTITION BY citizen_id, caused_by ORDER BY created_at, id) AS n
    FROM memories
   WHERE caused_by IS NOT NULL
)
UPDATE memories m SET caused_by = m.caused_by || '#legado-' || dup.n
  FROM dup WHERE dup.id = m.id AND dup.n > 1;

-- 2) Colunas e constraints novas.
ALTER TABLE memories
  ADD COLUMN kind          text NOT NULL DEFAULT 'episodic'
                             CHECK (kind IN ('episodic', 'fact', 'commitment', 'summary')),
  -- 'citizen:<uuid>' (jogador ou NPC), 'place:<places.code>' ou 'contact:<rótulo>'
  ADD COLUMN subject_ref   text CHECK (subject_ref IS NULL OR subject_ref ~ '^(citizen|place|contact):\S'),
  -- fatos: 'home_place', 'contact_phone', 'relation', 'contact_name', 'shared_location'…
  ADD COLUMN predicate     text CHECK (predicate IS NULL OR predicate ~ '^[a-z][a-z0-9_]*$'),
  ADD COLUMN confidence    real NOT NULL DEFAULT 1.0 CHECK (confidence BETWEEN 0 AND 1),
  -- Arquivar nunca apaga (auditabilidade): resumos arquivam as originais.
  ADD COLUMN archived      boolean NOT NULL DEFAULT false,
  -- DEFERRABLE: o fato vigente aponta para o novo antes de o novo ser inserido (mesma
  -- transação), para nunca existirem dois fatos ativos (índice memories_one_active_fact).
  ADD COLUMN superseded_by uuid REFERENCES memories (id) DEFERRABLE INITIALLY DEFERRED,
  ADD CONSTRAINT memories_not_self_superseded CHECK (superseded_by IS DISTINCT FROM id),
  -- Fato sempre diz sobre o quê: sujeito + predicado.
  ADD CONSTRAINT memories_fact_shape CHECK (kind <> 'fact' OR (subject_ref IS NOT NULL AND predicate IS NOT NULL)),
  -- NOT VALID: vale para toda linha nova (e todo UPDATE) sem varrer linhas antigas de um banco
  -- já usado. O leitor (MemoryRetriever) também filtra pelo vocabulário, e o ContextAssembler
  -- trunca conteúdo antigo longo, então linha legada fora da regra nunca entra no contexto.
  ADD CONSTRAINT memories_content_len CHECK (length(content) <= 500) NOT VALID,
  -- Vocabulário de `source` ('<tipo>[:<ref>]'), compatível com os exemplos da 0001:
  --   conversation:<event>  experiência direta numa conversa
  --   witnessed[:<event>]   viu acontecer
  --   told_by:<citizen>     alguém contou (confidence pode ser < 1)
  --   rumor:<citizen>       boato (confidence < 1)
  --   public[:<ref>]        informação pública (notícia, lugar público)
  --   self_summary          resumo produzido pelo próprio NPC
  ADD CONSTRAINT memories_source_vocab
    CHECK (source ~ '^(conversation|witnessed|told_by|rumor|public)(:\S.*)?$' OR source = 'self_summary') NOT VALID,
  ADD CONSTRAINT memories_caused_by_shape CHECK (caused_by IS NULL OR caused_by ~ '^[a-z_]+:\S') NOT VALID;

-- 3) Idempotência: reprocessar o mesmo evento/decisão não duplica memória.
-- O sujeito entra na chave (observação da revisão do ADR): dois fatos com o mesmo predicado
-- no mesmo turno ("o número da minha esposa é X e o da minha mãe é Y") têm sujeitos
-- diferentes e não colidem; o mesmo fato sobre o mesmo sujeito no mesmo turno é duplicata.
CREATE UNIQUE INDEX memories_idem
  ON memories (citizen_id, caused_by, kind, (coalesce(predicate, '')), (coalesce(subject_ref, '')))
  WHERE caused_by IS NOT NULL;

-- Um único fato VIGENTE por (cidadão, sujeito, predicado). O repositório serializa as escritas
-- com advisory lock e trata gravação fora de ordem (vale o de maior virtual_time); o índice é
-- a garantia final, inclusive para outros escritores (TaskEngine, C5).
CREATE UNIQUE INDEX memories_one_active_fact
  ON memories (citizen_id, subject_ref, predicate)
  WHERE kind = 'fact' AND superseded_by IS NULL AND NOT archived;

CREATE INDEX memories_subject_idx ON memories (citizen_id, subject_ref) WHERE NOT archived;
CREATE INDEX memories_active_idx ON memories (citizen_id, virtual_time DESC)
  WHERE NOT archived AND superseded_by IS NULL;
