-- 0051: comboio do governador em formação (F5-18, fase B; CONTRACT.md, capacidade convoy).
-- Ordem na rua: viatura da PM, SUV da frente, carro oficial (o motorista), SUV de trás. Cada carro
-- nasce com os ocupantes sentados; um segurança vai no banco do passageiro do carro oficial.
--
-- gov_staff ganha o papel `policial_escolta`: os dois PMs fixos da escolta (motorista e parceiro da
-- viatura). Ficam fora da patrulha e das operações da justiça (officerFreeSql olha gov_staff).
--
-- motorcade_members:
--   * `kind`: 'suv' (os carros de antes), 'police' (a viatura da PM) ou 'rider' (o segurança no
--     carro oficial: sem carro próprio, então `vehicle_id` nulo só para ele);
--   * `slot` passa a 0..3: 0 = viatura, 1 = SUV da frente, 2 = SUV de trás, 3 = carona no oficial.
--     As comitivas antigas (slots 1 e 2, os dois atrás) continuam válidas.
-- motorcade_crew: os ocupantes de cada carro além do motorista (banco 0 a 2). Um ocupante não tem
-- comando próprio: nasce e some com o carro (npc.materialize `crew`). Um segurança em uma comitiva
-- viva por vez continua garantido pela alocação (sob a trava gov:escort:guards).
ALTER TABLE gov_staff DROP CONSTRAINT IF EXISTS gov_staff_role_check;
ALTER TABLE gov_staff
  ADD CONSTRAINT gov_staff_role_check CHECK (role IN ('chefe_seguranca', 'seguranca', 'motorista', 'policial_escolta'));

ALTER TABLE motorcade_members DROP CONSTRAINT IF EXISTS motorcade_members_slot_check;
ALTER TABLE motorcade_members ADD CONSTRAINT motorcade_members_slot_check CHECK (slot BETWEEN 0 AND 3);
ALTER TABLE motorcade_members
  ADD COLUMN IF NOT EXISTS kind text NOT NULL DEFAULT 'suv'
    CONSTRAINT motorcade_members_kind_check CHECK (kind IN ('suv', 'police', 'rider'));
ALTER TABLE motorcade_members ALTER COLUMN vehicle_id DROP NOT NULL;
ALTER TABLE motorcade_members
  ADD CONSTRAINT motorcade_members_vehicle_kind_check CHECK ((kind = 'rider') = (vehicle_id IS NULL));

CREATE TABLE IF NOT EXISTS motorcade_crew (
  member_id   uuid NOT NULL REFERENCES motorcade_members (id),
  citizen_id  uuid NOT NULL REFERENCES citizens (id),
  seat        smallint NOT NULL CHECK (seat BETWEEN 0 AND 2),
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (member_id, seat),
  UNIQUE (member_id, citizen_id)
);
CREATE INDEX IF NOT EXISTS motorcade_crew_citizen_idx ON motorcade_crew (citizen_id);

COMMENT ON COLUMN motorcade_members.kind IS 'suv, police (viatura da PM, à frente) ou rider (segurança no banco do passageiro do carro oficial, sem carro próprio).';
COMMENT ON TABLE motorcade_crew IS 'Ocupantes de cada carro da comitiva além do motorista (banco 0 a 2); nascem e somem com o carro.';
