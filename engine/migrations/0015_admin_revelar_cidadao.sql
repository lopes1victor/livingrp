-- 0015 — Painel admin: 'citizen.reveal' em admin_actions (follow-up do #20).
--
-- O painel mascara nome e telefone de jogador na ficha de cidadãos; revelar é uma ação
-- explícita (POST /v1/admin/citizens/:id/reveal, com nota) e fica registrada aqui, com o
-- cidadão como alvo. Só amplia o CHECK de 0007: dá o mesmo resultado em qualquer ordem
-- relativa às outras migrações (depende só de 0007).

ALTER TABLE admin_actions DROP CONSTRAINT admin_actions_action_check;
ALTER TABLE admin_actions ADD CONSTRAINT admin_actions_action_check
  CHECK (action IN ('citizen.position', 'money_request.resolve', 'world.reveal', 'citizen.reveal'));
