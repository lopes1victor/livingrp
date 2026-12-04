-- 0045: seguranças do governador como personagens (Task E; LW_GOV_GUARDS_ENABLED).
-- Temperamento de cada pessoa da equipe pessoal do cargo (gov_staff, 0040): muda o jeito de falar
-- da resposta (banco de frases e cartão da função no prompt). Nulo = sem temperamento definido (o
-- motorista, ou a equipe semeada antes desta migração com a flag desligada). Só uma coluna nova e
-- nula: nenhuma linha existente muda. O seed (`npm run seed -- --gov` com LW_GOV_GUARDS_ENABLED)
-- preenche só onde ainda está nulo.
ALTER TABLE gov_staff
  ADD COLUMN IF NOT EXISTS temperament text
    CONSTRAINT gov_staff_temperament_check CHECK (temperament IS NULL OR temperament IN ('calmo', 'tenso', 'brincalhao'));

COMMENT ON COLUMN gov_staff.temperament IS 'Temperamento da pessoa da equipe (calmo, tenso, brincalhao); nulo = não definido.';
