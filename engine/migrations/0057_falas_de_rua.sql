-- Banco de DIALOGOS de pedestres ambientes (capacidade ambient_talk). Unidade = dialogo de 3 a 4 falas que
-- o pedestre entrega em sequencia (1a fala no primeiro /falar; as seguintes nas respostas do jogador ou
-- encadeadas se ele calar). Dados, nao codigo: o motor so sorteia e preenche lacunas, sem IA em tempo de
-- execucao. A semente estatica entra no boot (ensureSeedDialogues, idempotente por key); um refresco por
-- IA em segundo plano pode inserir linhas (source = 'llm') com validade presa ao fato que citam.
-- mood: pos/neg seguem a aprovacao (sorteio ponderado pela aprovacao em %, sem fatia neutra; a dispensa fica fora).
-- audience gov = so sai quando o pedestre reconhece o governador; profile = jeito do pedestre.
CREATE TABLE street_dialogues (
  id         bigserial PRIMARY KEY,
  key        text NOT NULL UNIQUE CHECK (length(key) BETWEEN 1 AND 80),
  intent     text NOT NULL CHECK (intent IN ('any', 'greeting', 'directions', 'government', 'insult', 'smalltalk')),
  mood       text NOT NULL CHECK (mood IN ('pos', 'neg')),
  topic      text NOT NULL DEFAULT 'none' CHECK (topic IN ('none', 'voting', 'enacted', 'treasury')),
  audience   text NOT NULL DEFAULT 'any' CHECK (audience IN ('any', 'gov')),
  profile    text NOT NULL DEFAULT 'any' CHECK (profile IN ('any', 'talkative', 'curt', 'funny', 'grumpy', 'shy')),
  region     text NULL,
  lines      jsonb NOT NULL CHECK (jsonb_typeof(lines) = 'array' AND jsonb_array_length(lines) BETWEEN 3 AND 4),
  source     text NOT NULL DEFAULT 'seed' CHECK (source IN ('seed', 'llm')),
  expires_at timestamptz NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX street_dialogues_pick_idx ON street_dialogues (mood, topic, intent);
