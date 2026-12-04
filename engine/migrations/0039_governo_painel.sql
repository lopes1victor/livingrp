-- 0039 — Governo jogável: ações do painel do governador (ADR 0011 §5, §9, §12; F5-02).
--
-- gov_actions guarda cada ação DE MUDANÇA recebida pelo evento `gov.action` (contrato v0.5), com
-- o resultado (`ok` | `rejected`), o código da recusa (lista fechada do §5.3) e o `gov.panel`
-- devolvido. O `event_id` (o id do evento da ponte, gerado uma vez por clique) é a chave de
-- idempotência: o mesmo id nunca executa duas vezes e devolve o mesmo painel. A leitura
-- `panel.view` não grava aqui (§5.3).
--
-- O `citizenid` é o do Qbox resolvido pelo SERVIDOR da ponte (o cliente nunca escolhe quem age);
-- `citizen_id` é o cidadão do motor, quando existe. A tabela também é a base do limite de taxa do
-- motor (defesa: a ponte já corta o excesso) e da métrica `gov_actions_total{result}`.
--
-- Só acréscimo (lw_gov_append_only, da 0033). Depende de 0001 (citizens), 0002/0013
-- (bridge_commands_known_type), 0017 (lw_caused_by_ok) e 0033 (lw_gov_append_only). Cria objetos
-- novos e reescreve o CHECK de tipos de comando (ver o fim do arquivo).

CREATE TABLE gov_actions (
  event_id        uuid PRIMARY KEY,
  citizenid       text NOT NULL CHECK (citizenid ~ '^[A-Za-z0-9]{1,64}$'),
  citizen_id      uuid NULL REFERENCES citizens (id),
  action          text NOT NULL CHECK (action ~ '^[a-z][a-z_]*\.[a-z][a-z_]*$'),
  params          jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(params) = 'object'),
  result          text NOT NULL CHECK (result IN ('ok', 'rejected')),
  reason_code     text NULL CHECK (reason_code ~ '^[a-z][a-z_]*$'),
  panel           jsonb NOT NULL CHECK (jsonb_typeof(panel) = 'object'),
  caused_by       text NOT NULL CHECK (lw_caused_by_ok(caused_by)),
  created_virtual timestamptz NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  CHECK ((result = 'rejected') = (reason_code IS NOT NULL))
);
-- Limite de taxa do motor: ações do jogador na janela recente (hora real).
CREATE INDEX gov_actions_citizenid_idx ON gov_actions (citizenid, created_at);
-- Contagem por janela da métrica gov_actions_total (sem varrer a tabela inteira).
CREATE INDEX gov_actions_created_idx ON gov_actions (created_at);
CREATE TRIGGER gov_actions_append_only BEFORE UPDATE OR DELETE ON gov_actions
  FOR EACH ROW EXECUTE FUNCTION lw_gov_append_only();

-- Contrato v0.5: o comando `gov.panel` no CHECK bridge_commands_known_type (tipo novo no contrato =
-- migração nova; a lista parte da 0013). Atenção à ordem: outra migração pendente que reescreva
-- este CHECK (ex.: v0.3/v0.4 do ADR 0009, polícia) precisa incluir `gov.panel` na lista dela, e
-- esta inclui só os tipos do main. A guardiã acerta a lista no merge que vier por último.
ALTER TABLE bridge_commands DROP CONSTRAINT bridge_commands_known_type;
ALTER TABLE bridge_commands
  ADD CONSTRAINT bridge_commands_known_type CHECK (type IN (
    'npc.materialize', 'npc.drive_to', 'npc.wait_for_player', 'npc.dematerialize',
    'phone.send_message', 'phone.suggest_contact', 'money.charge_player', 'money.pay_player',
    'gov.panel'));
