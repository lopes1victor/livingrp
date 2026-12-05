-- 0055: seguranças da residência oficial do governador (LW_GOV_RESIDENCE_ENABLED).
-- gov_staff (0040) só aceitava chefe_seguranca, seguranca e motorista. A residência oficial tem
-- seguranças de posto fixo (portão, porta, jardim) que NÃO são os da escolta: o comboio escolhe só
-- role = 'seguranca' (escort.ts), então um papel à parte não entra na formação do comboio, na
-- prontidão do motorista nem no chat da equipe da escolta. Só o CHECK do papel é recriado (lista
-- ampliada, com o papel policial_escolta da 0051); nenhuma linha existente muda. O slot (1 a 9) é o número do posto na residência.
ALTER TABLE gov_staff DROP CONSTRAINT gov_staff_role_check;
ALTER TABLE gov_staff
  ADD CONSTRAINT gov_staff_role_check
    CHECK (role IN ('chefe_seguranca', 'seguranca', 'motorista', 'policial_escolta', 'seguranca_residencia'));
