-- 0007 — Auditoria das ações do painel admin (F1-15).
--
-- Cada ação de escrita do painel (/v1/admin/*) grava uma linha aqui com o operador, a
-- causa ('admin:<operador>', a mesma gravada no domínio), o alvo, a nota obrigatória e o
-- resultado. Assim o MOTIVO de uma correção fica no banco, não só no log do processo.
-- Repetições idempotentes também são gravadas (changed = false): mostram que alguém tentou.
-- 'world.reveal' registra uma consulta com ?reveal=1 (texto e telefone sem máscara) às
-- listagens de eventos/comandos; não tem alvo único (target_id nulo) e changed = false.
--
-- Só inserção: UPDATE, DELETE e TRUNCATE são recusados (por trigger: só vale para quem não é
-- dono da tabela; em produção o motor roda com um papel sem ownership, ver engine/README.md).

CREATE TABLE admin_actions (
  id         bigserial PRIMARY KEY,
  action     text NOT NULL CHECK (action IN ('citizen.position', 'money_request.resolve', 'world.reveal')),
  operator   text NOT NULL CHECK (operator ~ '^[a-z0-9][a-z0-9_.-]{0,39}$'),
  caused_by  text NOT NULL,
  target_id  uuid CHECK (target_id IS NOT NULL OR action = 'world.reveal'),
  note       text NOT NULL CHECK (length(btrim(note)) BETWEEN 1 AND 500),
  changed    boolean NOT NULL,
  -- Contexto da ação (ex.: posição antes/depois; resolução e transação do ledger).
  detail     jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(detail) = 'object'),
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT admin_actions_cause_is_operator CHECK (caused_by = 'admin:' || operator)
);

CREATE INDEX admin_actions_target_idx ON admin_actions (target_id, id);
CREATE INDEX admin_actions_created_idx ON admin_actions (created_at);

CREATE FUNCTION lw_admin_actions_append_only() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'admin_actions é só de inserção (% recusado)', TG_OP USING ERRCODE = 'restrict_violation';
END $$;

CREATE TRIGGER admin_actions_no_update_delete BEFORE UPDATE OR DELETE ON admin_actions
  FOR EACH ROW EXECUTE FUNCTION lw_admin_actions_append_only();
CREATE TRIGGER admin_actions_no_truncate BEFORE TRUNCATE ON admin_actions
  FOR EACH STATEMENT EXECUTE FUNCTION lw_admin_actions_append_only();
