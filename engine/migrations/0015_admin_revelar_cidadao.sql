-- 0015 — Painel admin: ações de revelação em admin_actions (follow-up do #20, PR #38).
--
-- O painel mascara dados de jogador; revelar é ação explícita (POST com nota) e fica aqui:
--   citizen.reveal        ficha de um cidadão (alvo = cidadão);
--   citizen.search        busca por nome/telefone de jogador (sem alvo único; o termo vai em detail);
--   money_request.reveal  citizenid e motivo de um pedido de dinheiro (alvo = pedido).
-- Só amplia os CHECKs de 0007: dá o mesmo resultado em qualquer ordem relativa às outras
-- migrações (depende só de 0007).

ALTER TABLE admin_actions DROP CONSTRAINT admin_actions_action_check;
ALTER TABLE admin_actions ADD CONSTRAINT admin_actions_action_check
  CHECK (action IN ('citizen.position', 'money_request.resolve', 'world.reveal',
                    'citizen.reveal', 'citizen.search', 'money_request.reveal'));

-- O CHECK de alvo da 0007 não tem nome explícito (o Postgres gera um); acha pela definição.
DO $$
DECLARE c text;
BEGIN
  FOR c IN SELECT conname FROM pg_constraint
            WHERE conrelid = 'admin_actions'::regclass AND contype = 'c'
              AND pg_get_constraintdef(oid) LIKE '%target_id IS NOT NULL%'
  LOOP
    EXECUTE format('ALTER TABLE admin_actions DROP CONSTRAINT %I', c);
  END LOOP;
END $$;
ALTER TABLE admin_actions ADD CONSTRAINT admin_actions_target_id_check
  CHECK (target_id IS NOT NULL OR action IN ('world.reveal', 'citizen.search'));
