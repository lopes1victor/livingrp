// Economia dos NPCs (ADR 0008; F4-01), parte 1: esquema e ledger da 0023.
// ECO-13 (emissão tick: só para a lista fechada, no COMMIT), sequência das semanas, dívidas com
// pagamentos só de acréscimo, dote por pessoa, 'shelter', fonte 'economy:' e ECO-21 (membro
// morto não trava o rebaixamento).
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { withTransaction, type Pool, type PoolClient } from '../src/db.js';
import { markCitizenDead } from '../src/domain/citizens/repository.js';
import {
  ensureCitizenAccount,
  ensureOwnerAccount,
  getBalance,
  issueFromWorld,
  LedgerValidationError,
  sinkToWorld,
} from '../src/domain/ledger/index.js';
import { writeMemory } from '../src/domain/memory/repository.js';
import { demote, generateIndividuals, seedPopulationMvp } from '../src/domain/population/index.js';
import { runMigrations } from '../src/migrate.js';
import { seedCarlos } from '../src/seed/carlos.js';
import { createTestDatabase, type TestDatabase } from './helpers/db.js';

const VT = new Date('2026-12-03T12:00:00.000Z');
let db: TestDatabase;
let pool: Pool;

beforeAll(async () => {
  db = await createTestDatabase('econ_schema');
  pool = db.pool;
  await runMigrations(pool);
  await pool.query('UPDATE world_clock SET virtual_time = $1 WHERE id', [VT]);
  await seedCarlos(pool);
  await seedPopulationMvp(pool);
  for (const region of ['los_santos', 'sandy_shores']) await generateIndividuals(pool, { seed: 'eco', region, virtualTime: VT });
}, 180_000);

afterAll(async () => {
  await db?.drop();
}, 180_000);

const base = { description: 'teste', virtual_time: VT };

async function anyGeneratedNpc(): Promise<string> {
  const { rows } = await pool.query<{ id: string }>(
    `SELECT id FROM citizens WHERE kind = 'npc' AND population_tier = 'individual' AND status = 'alive'
        AND demotion_locked_reason IS NULL ORDER BY id LIMIT 1`,
  );
  return rows[0]!.id;
}

describe('ECO-13: emissão com tick: só para econ:wage:/econ:endow:', () => {
  it('o serviço recusa chave fora da lista; o banco recusa no COMMIT mesmo por fora do serviço', async () => {
    const acc = await ensureCitizenAccount(pool, await anyGeneratedNpc());
    await expect(
      issueFromWorld(pool, { ...base, caused_by: 'tick:slow:1', idempotency_key: 'routine:x', account: { account_id: acc.id }, amount_cents: 100 }),
    ).rejects.toBeInstanceOf(LedgerValidationError);

    // Por fora do serviço (SQL direto): o constraint trigger da 0023 recusa no COMMIT.
    const forge = (key: string) =>
      withTransaction(pool, async (c: PoolClient) => {
        const t = await c.query<{ id: string }>(
          `INSERT INTO ledger_transactions (idempotency_key, description, caused_by, virtual_time)
           VALUES ($1, 'forjada', 'tick:slow:1', $2) RETURNING id`,
          [key, VT],
        );
        await c.query(
          `INSERT INTO ledger_entries (transaction_id, account_id, amount_cents)
           SELECT $1::uuid, id, -100 FROM accounts WHERE code = 'sys:world'
           UNION ALL SELECT $1::uuid, $2::uuid, 100`,
          [t.rows[0]!.id, acc.id],
        );
      });
    await expect(forge(`routine:${randomUUID()}`)).rejects.toThrow(/econ:wage:\/econ:endow:/);
    await forge(`econ:wage:${randomUUID()}:0`);

    // Com econ:wage:/econ:endow: pelo serviço passa; seed:/admin: continuam sem restrição de chave.
    await issueFromWorld(pool, { ...base, caused_by: 'tick:slow:1', idempotency_key: `econ:endow:${randomUUID()}:2026-W49`, account: { account_id: acc.id }, amount_cents: 100 });
    await issueFromWorld(pool, { ...base, caused_by: 'seed:teste', idempotency_key: `qualquer:${randomUUID()}`, account: { account_id: acc.id }, amount_cents: 100 });
    expect((await getBalance(pool, { account_id: acc.id })).balance_cents).toBe(300);
  });
});

describe('semanas em sequência (economy_household_weeks)', () => {
  const week = (hh: string, period: string, seq: number) =>
    pool.query(
      `INSERT INTO economy_household_weeks (household_id, period, seq, status, caused_by, summary) VALUES ($1, $2, $3, 'closed', 'tick:slow:1', '{}')`,
      [hh, period, seq],
    );

  it('seq k exige k-1 e período posterior; repetir a semana cai na PK; só acréscimo', async () => {
    const hh = randomUUID();
    await expect(week(hh, '2026-W50', 2)).rejects.toThrow(/sem a anterior/);
    await week(hh, '2026-W49', 1);
    await expect(week(hh, '2026-W48', 2)).rejects.toThrow(/não vem depois/);
    await week(hh, '2026-W50', 2);
    await expect(week(hh, '2026-W50', 3)).rejects.toThrow(/não vem depois|duplicate key/);
    await expect(week(hh, '2026-W51', 2)).rejects.toThrow(/duplicate key/);
    await expect(pool.query(`DELETE FROM economy_household_weeks WHERE household_id = $1`, [hh])).rejects.toThrow(/só acréscimo/);
  });
});

describe('dívidas e pagamentos (só acréscimo, conferência no COMMIT)', () => {
  async function newDebt(amount = 1000): Promise<{ debt: string; hh: string; account: string }> {
    const hh = randomUUID();
    const account = (await ensureOwnerAccount(pool, { owner_kind: 'household', owner_id: hh })).id;
    await issueFromWorld(pool, { ...base, caused_by: 'seed:teste', idempotency_key: `seed:hh:${hh}`, account: { account_id: account }, amount_cents: 5000 });
    const { rows } = await pool.query<{ id: string }>(
      `INSERT INTO household_debts (household_id, category, period, amount_cents, caused_by) VALUES ($1, 'food', '2026-W49', $2, 'tick:slow:1') RETURNING id`,
      [hh, amount],
    );
    return { debt: rows[0]!.id, hh, account };
  }

  const pay = (c: PoolClient, d: { debt: string; account: string }, amount: number, week: string, key?: string) =>
    sinkToWorld(c, { ...base, caused_by: 'tick:slow:2', idempotency_key: key ?? `econ:debt:${d.debt}:${week}`, account: { account_id: d.account }, amount_cents: amount }).then(
      (r) => c.query(`INSERT INTO household_debt_payments (debt_id, ledger_transaction_id, amount_cents) VALUES ($1, $2, $3)`, [d.debt, r.transaction.id, amount]),
    );

  it('pagamento parcial e depois o resto: status paid só quando a soma fecha', async () => {
    const d = await newDebt(1000);
    await withTransaction(pool, (c) => pay(c, d, 400, '2026-W50'));
    await expect(
      withTransaction(pool, async (c) => {
        await pay(c, d, 600, '2026-W51');
        // sem marcar paid: o COMMIT recusa
      }),
    ).rejects.toThrow(/status open e pago 1000 de 1000/);
    await withTransaction(pool, async (c) => {
      await pay(c, d, 600, '2026-W51');
      await c.query(`UPDATE household_debts SET status = 'paid', resolved_by = 'tick:slow:3' WHERE id = $1`, [d.debt]);
    });
    await expect(pool.query(`UPDATE household_debts SET resolved_reason = 'x' WHERE id = $1`, [d.debt])).rejects.toThrow(/já resolvida/);
    await expect(pool.query(`DELETE FROM household_debt_payments WHERE debt_id = $1`, [d.debt])).rejects.toThrow(/só acréscimo/);
  });

  it('pagamento acima do valor, com chave errada ou valor diferente da transação é recusado no COMMIT', async () => {
    const d = await newDebt(500);
    await expect(withTransaction(pool, (c) => pay(c, d, 600, '2026-W50'))).rejects.toThrow(/acima do valor/);
    await expect(
      withTransaction(pool, async (c) => {
        const r = await sinkToWorld(c, { ...base, caused_by: 'tick:slow:2', idempotency_key: `outra:${randomUUID()}`, account: { account_id: d.account }, amount_cents: 200 });
        await c.query(`INSERT INTO household_debt_payments (debt_id, ledger_transaction_id, amount_cents) VALUES ($1, $2, 200)`, [d.debt, r.transaction.id]);
      }),
    ).rejects.toThrow(/não confere/);
    await expect(
      withTransaction(pool, async (c) => {
        const r = await sinkToWorld(c, { ...base, caused_by: 'tick:slow:2', idempotency_key: `econ:debt:${d.debt}:2026-W52`, account: { account_id: d.account }, amount_cents: 300 });
        await c.query(`INSERT INTO household_debt_payments (debt_id, ledger_transaction_id, amount_cents) VALUES ($1, $2, 200)`, [d.debt, r.transaction.id]);
      }),
    ).rejects.toThrow(/não confere/);
  });

  it('dívida só sai de open uma vez; written_off exige motivo', async () => {
    const d = await newDebt(300);
    await expect(
      pool.query(`UPDATE household_debts SET status = 'written_off', resolved_by = 'tick:slow:9' WHERE id = $1`, [d.debt]),
    ).rejects.toThrow(/check constraint/);
    await pool.query(`UPDATE household_debts SET status = 'written_off', resolved_by = 'tick:slow:9', resolved_reason = 'despejo' WHERE id = $1`, [d.debt]);
    await expect(pool.query(`UPDATE household_debts SET status = 'open', resolved_by = NULL, resolved_reason = NULL WHERE id = $1`, [d.debt])).rejects.toThrow(
      /já resolvida/,
    );
  });

  it('dívida baixada (written_off) ou quitada não aceita pagamento', async () => {
    const off = await newDebt(300);
    await pool.query(`UPDATE household_debts SET status = 'written_off', resolved_by = 'tick:slow:9', resolved_reason = 'despejo' WHERE id = $1`, [off.debt]);
    await expect(withTransaction(pool, (c) => pay(c, off, 300, '2026-W50'))).rejects.toThrow(/está written_off e não aceita pagamento/);
    const paid = await newDebt(300);
    await withTransaction(pool, async (c) => {
      await pay(c, paid, 300, '2026-W50');
      await c.query(`UPDATE household_debts SET status = 'paid', resolved_by = 'tick:slow:3' WHERE id = $1`, [paid.debt]);
    });
    await expect(withTransaction(pool, (c) => pay(c, paid, 100, '2026-W51'))).rejects.toThrow(/está paid e não aceita pagamento/);
  });

  it('pagamento só debitando a conta do próprio devedor (domicílio, ou a pessoa na unidade individual)', async () => {
    const d = await newDebt(500);
    // Outro domicílio paga a dívida: recusado no COMMIT.
    const other = await newDebt(100);
    await expect(withTransaction(pool, (c) => pay(c, { debt: d.debt, account: other.account }, 200, '2026-W50'))).rejects.toThrow(/não confere/);
    // A conta pessoal de um membro também não serve para a dívida do domicílio.
    const npc = await anyGeneratedNpc();
    const personal = (await ensureCitizenAccount(pool, npc)).id;
    await issueFromWorld(pool, { ...base, caused_by: 'seed:teste', idempotency_key: `seed:p:${randomUUID()}`, account: { account_id: personal }, amount_cents: 1000 });
    await expect(withTransaction(pool, (c) => pay(c, { debt: d.debt, account: personal }, 200, '2026-W50'))).rejects.toThrow(/não confere/);
    // A conta do próprio domicílio serve.
    await withTransaction(pool, (c) => pay(c, d, 200, '2026-W50'));
    // Unidade individual: a dívida é da pessoa (household_id = citizen_id) e sai da conta corrente dela.
    const { rows } = await pool.query<{ id: string }>(
      `INSERT INTO household_debts (household_id, category, period, amount_cents, caused_by) VALUES ($1, 'food', '2026-W49', 300, 'tick:slow:1') RETURNING id`,
      [npc],
    );
    await withTransaction(pool, (c) => pay(c, { debt: rows[0]!.id, account: personal }, 100, '2026-W50'));
  });
});

describe('atrasos de salário (abstract_wage_arrears)', () => {
  it('só acréscimo: valor imutável, status só de open para paid, sem DELETE nem TRUNCATE', async () => {
    const npc = await anyGeneratedNpc();
    const { rows } = await pool.query<{ id: string }>(
      `INSERT INTO occupations (citizen_id, title, salary_cents, pay_period, valid_from, caused_by)
       VALUES ($1, 'teste', 10000, 'weekly', $2, 'seed:teste') RETURNING id`,
      [npc, VT],
    );
    const occ = rows[0]!.id;
    await pool.query(
      `INSERT INTO abstract_wage_arrears (occupation_id, period_no, household_id, period, amount_cents, caused_by) VALUES ($1, 0, $2, '2026-W49', 5000, 'tick:slow:1')`,
      [occ, randomUUID()],
    );
    const where = `WHERE occupation_id = '${occ}' AND period_no = 0`;
    await expect(pool.query(`UPDATE abstract_wage_arrears SET amount_cents = 1 ${where}`)).rejects.toThrow(/imutáveis/);
    await expect(pool.query(`UPDATE abstract_wage_arrears SET household_id = gen_random_uuid() ${where}`)).rejects.toThrow(/imutáveis/);
    await expect(pool.query(`DELETE FROM abstract_wage_arrears ${where}`)).rejects.toThrow(/não é apagado/);
    // 'paid' sem o pagamento no ledger é recusado no COMMIT; com o valor emitido, aceito.
    await expect(pool.query(`UPDATE abstract_wage_arrears SET status = 'paid' ${where}`)).rejects.toThrow(/status paid e pago 0 de 5000/);
    const acc = await ensureOwnerAccount(pool, { owner_kind: 'household', owner_id: randomUUID() });
    const payArrears = (amount: number, week: string) =>
      issueFromWorld(pool, { ...base, caused_by: 'tick:slow:2', idempotency_key: `econ:wage:${occ}:0:arrears:${week}`, account: { account_id: acc.id }, amount_cents: amount });
    await withTransaction(pool, async (c) => {
      await issueFromWorld(c, { ...base, caused_by: 'tick:slow:2', idempotency_key: `econ:wage:${occ}:0:arrears:2026-W50`, account: { account_id: acc.id }, amount_cents: 3000 });
      await c.query(`UPDATE abstract_wage_arrears SET caused_by = caused_by ${where}`); // continua open: 3000 de 5000
    });
    await payArrears(2000, '2026-W51');
    await pool.query(`UPDATE abstract_wage_arrears SET status = 'paid' ${where}`);
    await expect(pool.query(`UPDATE abstract_wage_arrears SET status = 'open' ${where}`)).rejects.toThrow(/não passa de paid para open/);
    await expect(pool.query(`TRUNCATE abstract_wage_arrears`)).rejects.toThrow(/só acréscimo/);
  });
});

describe("places.kind com a lista inteira (ADR 0009 §10)", () => {
  it("aceita 'police_station' e 'prison' (da 0026) além de 'shelter'; recusa tipo fora da lista", async () => {
    for (const kind of ['police_station', 'prison']) {
      await pool.query(
        `INSERT INTO places (code, name, kind, region, x, y, z, heading, source) VALUES ($1, 'Teste', $2, 'los_santos', 0, 0, 0, 0, 'teste')`,
        [`${kind}:teste:${randomUUID()}`, kind],
      );
    }
    await expect(
      pool.query(`INSERT INTO places (code, name, kind, region, x, y, z, heading, source) VALUES ('x:teste', 'X', 'castelo', 'los_santos', 0, 0, 0, 0, 'teste')`),
    ).rejects.toThrow(/places_kind_check/);
  });
});

describe('TRUNCATE bloqueado nas tabelas só de acréscimo', () => {
  it('economy_household_weeks, economy_endowments e household_debt_payments', async () => {
    for (const t of ['economy_household_weeks', 'economy_endowments', 'household_debt_payments']) {
      await expect(pool.query(`TRUNCATE ${t}`)).rejects.toThrow(/TRUNCATE em .* não é permitido/);
    }
  });
});

describe('dote por pessoa, abrigo e fonte de memória', () => {
  it('economy_endowments: um dote por cidadão (PK) e só acréscimo', async () => {
    const npc = await anyGeneratedNpc();
    const acc = await ensureOwnerAccount(pool, { owner_kind: 'household', owner_id: randomUUID() });
    const r = await issueFromWorld(pool, { ...base, caused_by: 'tick:slow:1', idempotency_key: `econ:endow:${randomUUID()}:2026-W49`, account: { account_id: acc.id }, amount_cents: 100 });
    const ins = (hh: string) =>
      pool.query(
        `INSERT INTO economy_endowments (citizen_id, household_id, ledger_transaction_id, amount_cents, period) VALUES ($1, $2, $3, 100, '2026-W49')`,
        [npc, hh, r.transaction.id],
      );
    await ins(randomUUID());
    await expect(ins(randomUUID())).rejects.toThrow(/duplicate key/);
    await expect(pool.query(`DELETE FROM economy_endowments WHERE citizen_id = $1`, [npc])).rejects.toThrow(/só acréscimo/);
  });

  it("places.kind aceita 'shelter'; memória com fonte economy: é aceita", async () => {
    await pool.query(
      `INSERT INTO places (code, name, kind, region, x, y, z, heading, source) VALUES ('shelter:teste', 'Abrigo', 'shelter', 'los_santos', 0, 0, 0, 0, 'teste')`,
    );
    const npc = await anyGeneratedNpc();
    const w = await writeMemory(pool, {
      citizen_id: npc,
      content: 'Não deu para pagar a comida da semana.',
      source: `economy:${randomUUID()}:2026-W49`,
      importance: 5,
      caused_by: 'tick:slow:1',
      virtual_time: VT.toISOString(),
    });
    expect(w.created).toBe(true);
  });
});

describe('ECO-21: membro morto com saldo pessoal não trava o rebaixamento', () => {
  it('domicílio com um morto com saldo e vivos sem saldo é rebaixado; a conta do morto fica intacta', async () => {
    const { rows } = await pool.query<{ household_id: string; ids: string[] }>(
      `SELECT m.household_id, array_agg(c.id::text ORDER BY c.id) AS ids
         FROM household_members m JOIN citizens c ON c.id = m.citizen_id
        WHERE m.left_at IS NULL AND c.demotion_locked_reason IS NULL AND c.status = 'alive'
        GROUP BY m.household_id HAVING count(*) >= 2 ORDER BY m.household_id LIMIT 1`,
    );
    const hh = rows[0]!;
    const dead = hh.ids[0]!;
    const acc = await ensureCitizenAccount(pool, dead);
    await issueFromWorld(pool, { ...base, caused_by: 'seed:teste', idempotency_key: `seed:morto:${dead}`, account: { account_id: acc.id }, amount_cents: 700 });
    await markCitizenDead(pool, { citizenId: dead, causedBy: 'event:teste_morte' });
    const out = await demote(pool, { householdId: hh.household_id, source: `admin:${randomUUID()}`, causedBy: 'admin:teste', reason: 'teste', virtualTime: VT });
    expect(out.outcome).toBe('demoted');
    expect((await getBalance(pool, { account_id: acc.id })).balance_cents).toBe(700);
  });
});
