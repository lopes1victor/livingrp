-- 0020 — Contrato encerrado por morte do NPC (F3-03, revisão do #45).
-- A morte de um NPC contratado (fluxo demográfico ou ponte) encerra os contratos abertos com
-- ended_reason = 'death', na mesma transação do óbito (markCitizenDeadTx).
--
-- Esta migração roda inteira dentro de uma transação aberta pelo runner. Independe da ordem
-- relativa às demais (só troca a CHECK da coluna criada na 0008).

ALTER TABLE occupations DROP CONSTRAINT IF EXISTS occupations_ended_reason_check;
ALTER TABLE occupations ADD CONSTRAINT occupations_ended_reason_check
  CHECK (ended_reason IN ('employer', 'self', 'nonpayment', 'admin', 'death'));
