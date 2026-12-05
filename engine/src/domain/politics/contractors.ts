// O conjunto fixo de executores e intermediários do atentado (ADR 0015 §6.3 item 6, §19 item 4):
// "gente que faz esse serviço", NPCs individualizados com id fixo, cada um com o próprio domicílio (o
// contrato sai pelo ledger, de domicílio a domicílio). Nascem no boot, como a repórter
// (ensureJournalist): UUID fixo, ON CONFLICT DO NOTHING, evento demográfico `seed` na mesma transação.
// Nunca por migração (regra 7 do MIGRATIONS.md). Rodar de novo não muda nada.
//
// O papel sai da lista (o id), não de `traits`: o schema estrito dos cidadãos (citizens/schemas.ts)
// recusa chave fora dele, e o repositório lê o cidadão na conversa e na custódia. Pelo mesmo motivo o
// temperamento não tem override: o dos executores é o derivado do id (relations/temperament.ts, v1),
// e o `salt` de cada um foi escolhido para dar temper ≥ 80 e warmth ≤ 25 (quente e frio por dentro).
import { withTransaction, type Pool, type PoolClient } from '../../db.js';
import { moveCitizen as moveIndividual, openEvent, worldVirtualTime } from '../population/ledger.js';
import { hash32, stableUuid } from '../population/random.js';

type Q = Pick<PoolClient, 'query'>;

export const CONTRACTOR_CAUSE = 'seed:dir:contractors';

export type ContractorRole = 'executor' | 'intermediary';

interface ContractorSeed {
  key: string;
  /** Sufixo do id (ver o comentário do topo): o temperamento derivado do id é o do papel. */
  salt: number;
  role: ContractorRole;
  first_name: string;
  last_name: string;
  sex: 'f' | 'm';
  birth_date: string;
  /** Casa (Los Santos sul), em coordenadas do mapa. */
  home: { x: number; y: number; z: number };
  address: string;
}

/** O conjunto fixo (v1). Executores (v1 do temperamento): temper 87/92/82, warmth 18/6/21. */
export const CONTRACTORS: readonly ContractorSeed[] = [
  { key: 'executor:1', salt: 11, role: 'executor', first_name: 'Wesley', last_name: 'Cardoso', sex: 'm', birth_date: '1989-03-14', home: { x: 85.2, y: -1959.4, z: 20.8 }, address: 'Grove Street, 12' },
  { key: 'executor:2', salt: 532, role: 'executor', first_name: 'Rogério', last_name: 'Bastos', sex: 'm', birth_date: '1985-11-02', home: { x: -14.6, y: -1442.1, z: 31.1 }, address: 'Forum Drive, 7' },
  { key: 'executor:3', salt: 691, role: 'executor', first_name: 'Diego', last_name: 'Falcão', sex: 'm', birth_date: '1993-07-21', home: { x: 334.2, y: -2040.3, z: 21.1 }, address: 'Jamestown Street, 3' },
  { key: 'intermediary:1', salt: 0, role: 'intermediary', first_name: 'Álvaro', last_name: 'Teixeira', sex: 'm', birth_date: '1972-01-30', home: { x: -1150.4, y: -1520.2, z: 4.4 }, address: 'Vespucci Canals, 41' },
  { key: 'intermediary:2', salt: 0, role: 'intermediary', first_name: 'Celina', last_name: 'Moura', sex: 'f', birth_date: '1978-09-09', home: { x: 1240.1, y: -1626.5, z: 52.3 }, address: 'El Burro Heights, 18' },
];

export const contractorId = (s: Pick<ContractorSeed, 'key' | 'salt'>) => stableUuid(`dir:contractor:${s.key}:${s.salt}`);
export const contractorHouseholdId = (s: Pick<ContractorSeed, 'key'>) => stableUuid(`dir:contractor:${s.key}:household`);

/** Os ids do papel, na ordem da lista. */
export const contractorIds = (role: ContractorRole) => CONTRACTORS.filter((s) => s.role === role).map(contractorId);

/** Cria o conjunto (idempotente). Devolve quantos cidadãos novos gravou. */
export async function ensureContractors(pool: Pool): Promise<number> {
  return withTransaction(pool, async (client) => {
    const vt = await worldVirtualTime(client);
    let n = 0;
    for (const s of CONTRACTORS) {
      const id = contractorId(s);
      const traits = { tags: ['reservado'] };
      const c = await client.query(
        `INSERT INTO citizens (id, kind, first_name, last_name, birth_date, status, traits, region, logical_position, position_caused_by, position_updated_at, sex, demotion_locked_reason)
         VALUES ($1, 'npc', $2, $3, $4, 'alive', $5::jsonb, 'los_santos', $6::jsonb, $7, clock_timestamp(), $8, 'dir_contractor')
         ON CONFLICT (id) DO NOTHING`,
        [id, s.first_name, s.last_name, s.birth_date, JSON.stringify(traits), JSON.stringify({ kind: 'coords', ...s.home }), CONTRACTOR_CAUSE, s.sex],
      );
      if ((c.rowCount ?? 0) === 0) continue;
      n++;
      // Livro demográfico (ADR 0006 §4.4): npc novo só junto de um evento 'seed' (+1 na região).
      const ev = await openEvent(client, { idempotency_key: `seed:dir_contractor:${id}`, type: 'seed', caused_by: CONTRACTOR_CAUSE, virtual_time: vt });
      if (ev) await moveIndividual(client, ev, id, 'los_santos', 1);
      const hh = contractorHouseholdId(s);
      await client.query(
        `INSERT INTO households (id, address, region, location) VALUES ($1, $2, 'los_santos', $3::jsonb) ON CONFLICT (id) DO NOTHING`,
        [hh, s.address, JSON.stringify({ coords: s.home })],
      );
      await client.query(
        `INSERT INTO household_members (household_id, citizen_id, role, joined_at)
         SELECT $1, $2, 'head', now() WHERE NOT EXISTS (SELECT 1 FROM household_members WHERE citizen_id = $2 AND left_at IS NULL)`,
        [hh, id],
      );
    }
    return n;
  });
}

export interface Contractor {
  citizen_id: string;
  name: string;
}

/**
 * O escolhido do papel para a conspiração (§6.3 item 6): vivo, sem mandato ativo e fora de custódia,
 * pelo maior hash32('dir:<papel>:<conspiração>:<id>'). Null sem ninguém disponível.
 */
export async function pickContractor(client: Q, role: ContractorRole, conspiracyId: string, exclude: readonly string[] = []): Promise<Contractor | null> {
  const { rows } = await client.query<{ id: string; name: string }>(
    `SELECT c.id, c.first_name || ' ' || c.last_name AS name FROM citizens c
      WHERE c.kind = 'npc' AND c.status = 'alive' AND c.id = ANY($1::uuid[]) AND NOT (c.id = ANY($2::uuid[]))
        AND NOT EXISTS (SELECT 1 FROM mandates m WHERE m.holder_citizen_id = c.id AND m.status = 'active')
        AND NOT EXISTS (SELECT 1 FROM custody k WHERE k.citizen_id = c.id AND k.status IN ('booking', 'remand', 'serving', 'escaped'))`,
    [contractorIds(role), [...exclude]],
  );
  let best: { id: string; name: string; h: number } | null = null;
  for (const r of rows) {
    const h = hash32(`dir:${role}:${conspiracyId}:${r.id}`);
    if (!best || h > best.h || (h === best.h && r.id < best.id)) best = { ...r, h };
  }
  return best ? { citizen_id: best.id, name: best.name } : null;
}
