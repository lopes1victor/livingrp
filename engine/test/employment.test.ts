import { randomUUID } from 'node:crypto';
import { pino } from 'pino';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TickRegistry, type TickContext } from '../src/clock/scheduler.js';
import type { EnqueueInput } from '../src/commands/outbox.js';
import { withTransaction, type Pool } from '../src/db.js';
import { getCurrentOccupations } from '../src/domain/citizens/index.js';
import {
  confirmJobOffer,
  createJobOffer,
  EmploymentError,
  endContract,
  getOpenContract,
  registerPayroll,
  runPayrollTick,
  type HireDecider,
  type PayrollStats,
} from '../src/domain/employment/index.js';
import { applyBridgeMoneyResult, ensureCitizenAccount, getBalance } from '../src/domain/ledger/index.js';
import { runMigrations } from '../src/migrate.js';
import { SEED_IDS, SEED_PHONES, seedCarlos } from '../src/seed/carlos.js';
import { createTestDatabase, type TestDatabase } from './helpers/db.js';

let db: TestDatabase;
let pool: Pool;
let player: string;
let otherPlayer: string;

const CARLOS = SEED_IDS.citizens.carlos;
const CARLOS_SELF_JOB = SEED_IDS.carlosOccupation;
const T0 = new Date('2026-12-03T09:00:00.000Z');
const minutes = (m: number) => new Date(T0.getTime() + m * 60_000);
const DAY_MIN = 24 * 60;
const logger = pino({ level: 'silent' });

/** Stubs do decisor (o Validator do #17 entra no lugar). */
const acceptAll: HireDecider = { decideHire: () => ({ outcome: 'accept' }) };
const declineAll: HireDecider = { decideHire: () => ({ outcome: 'decline', reason: 'R14_JOB_RULES' }) };

beforeAll(async () => {
  db = await createTestDatabase('employment');
  pool = db.pool;
  await runMigrations(pool);
  await seedCarlos(pool);
  const p = await pool.query<{ id: string }>(
    `INSERT INTO citizens (kind, first_name, last_name, qbox_citizenid) VALUES ('player', 'Joana', 'Silva', 'QBX00001') RETURNING id`,
  );
  player = p.rows[0]!.id;
  const o = await pool.query<{ id: string }>(
    `INSERT INTO citizens (kind, first_name, qbox_citizenid) VALUES ('player', 'Outro', 'QBX00002') RETURNING id`,
  );
  otherPlayer = o.rows[0]!.id;
});

afterAll(async () => {
  await db?.drop();
});

function offer(key: string, at: Date, extra: Partial<Parameters<typeof createJobOffer>[1]> = {}) {
  return createJobOffer(pool, {
    idempotency_key: key,
    npc_citizen_id: CARLOS,
    employer_citizen_id: player,
    wage_cents: 30_000,
    pay_period: 'daily',
    ttl_minutes: 30,
    caused_by: `decision:${key}`,
    virtual_time: at,
    ...extra,
  });
}

async function selfJobAvailable(): Promise<boolean> {
  const { rows } = await pool.query<{ a: boolean }>('SELECT available_for_hire AS a FROM occupations WHERE id = $1', [CARLOS_SELF_JOB]);
  return rows[0]!.a;
}

describe('oferta pendente em dois turnos', () => {
  it('confirmação depois da expiração não contrata', async () => {
    const { offer: o } = await offer('d-expira', minutes(0));
    const r = await confirmJobOffer(pool, { offer_id: o.id, employer_citizen_id: player, caused_by: 'event:c0', virtual_time: minutes(30) }, acceptAll);
    expect(r.outcome).toBe('expired');
    expect(r.offer.status).toBe('expired');
    expect(await getOpenContract(pool, CARLOS)).toBeNull();
  });

  it('recusa do decisor fica registrada e não contrata', async () => {
    const { offer: o } = await offer('d-recusa', minutes(1));
    const r = await confirmJobOffer(pool, { offer_id: o.id, employer_citizen_id: player, caused_by: 'event:c1', virtual_time: minutes(2) }, declineAll);
    expect(r).toMatchObject({ outcome: 'declined', reason: 'R14_JOB_RULES', offer: { status: 'declined', decline_reason: 'R14_JOB_RULES' } });
    expect(await getOpenContract(pool, CARLOS)).toBeNull();
    expect(await selfJobAvailable()).toBe(true);
  });

  it('oferta nova substitui a pendente; só quem recebeu a oferta confirma', async () => {
    const { offer: a } = await offer('d-a', minutes(3));
    const { offer: b } = await offer('d-b', minutes(4), { wage_cents: 32_000 });
    const old = await confirmJobOffer(pool, { offer_id: a.id, employer_citizen_id: player, caused_by: 'event:c2', virtual_time: minutes(5) }, acceptAll);
    expect(old.outcome).toBe('superseded');
    await expect(
      confirmJobOffer(pool, { offer_id: b.id, employer_citizen_id: otherPlayer, caused_by: 'event:c3', virtual_time: minutes(5) }, acceptAll),
    ).rejects.toMatchObject({ code: 'not_offer_employer' });
  });

  it('idempotente por chave; mesma chave com outro conteúdo é conflito', async () => {
    const first = await offer('d-idem', minutes(6));
    const again = await offer('d-idem', minutes(6));
    expect(again).toMatchObject({ created: false, offer: { id: first.offer.id } });
    await expect(offer('d-idem', minutes(6), { wage_cents: 99_900 })).rejects.toBeInstanceOf(EmploymentError);
  });
});

let contractId: string;

describe('contratação', () => {
  it('confirma: contrato com valor e unidade da oferta; Carlos sai de available_for_hire; confirmar 2x é seguro', async () => {
    const { offer: o } = await offer('d-fecha', minutes(10), { wage_cents: 30_000 });
    const r = await confirmJobOffer(pool, { offer_id: o.id, employer_citizen_id: player, caused_by: 'event:ok', virtual_time: minutes(11) }, acceptAll);
    if (r.outcome !== 'hired') throw new Error(r.outcome);
    expect(r.created).toBe(true);
    expect(r.contract).toMatchObject({
      npc_citizen_id: CARLOS,
      employer_citizen_id: player,
      wage_cents: 30_000,
      pay_period: 'daily',
      valid_to: null,
      job_offer_id: o.id,
    });
    contractId = r.contract.occupation_id;
    expect(await selfJobAvailable()).toBe(false);

    const twice = await confirmJobOffer(pool, { offer_id: o.id, employer_citizen_id: player, caused_by: 'event:ok2', virtual_time: minutes(12) }, acceptAll);
    expect(twice).toMatchObject({ outcome: 'hired', created: false, contract: { occupation_id: contractId } });
    const jobs = await getCurrentOccupations(pool, CARLOS, minutes(20));
    expect(jobs.map((j) => j.employment_type).sort()).toEqual(['employee', 'self_employed']);
  });

  it('contratado não recebe nova oferta', async () => {
    await expect(offer('d-de-novo', minutes(13))).rejects.toMatchObject({ code: 'npc_already_employed' });
  });
});

describe('folha no tick lento', () => {
  const sent: EnqueueInput[] = [];
  const tickAt = async (at: Date): Promise<PayrollStats> =>
    withTransaction(pool, (client) => {
      const tickNo = BigInt(Math.floor(at.getTime() / 3_600_000));
      const ctx: TickContext = {
        client,
        kind: 'slow',
        tickNo,
        virtualTime: at,
        causedBy: `tick:slow:${tickNo}`,
        enqueueCommand: (input) => sent.push(input as unknown as EnqueueInput),
        log: logger,
      };
      return runPayrollTick(ctx);
    });
  const periods = async () =>
    (
      await pool.query<{ period_no: number; status: string; idempotency_key: string; command_id: string | null }>(
        `SELECT p.period_no, p.status, mr.idempotency_key, mr.command_id
           FROM contract_pay_periods p JOIN money_requests mr ON mr.id = p.money_request_id
          WHERE p.occupation_id = $1 ORDER BY p.period_no`,
        [contractId],
      )
    ).rows;

  it('registra a folha no tick lento', () => {
    const registry = new TickRegistry();
    registerPayroll(registry);
    expect(registry.handlersFor('slow').map((h) => h.name)).toEqual(['payroll']);
  });

  it('cobra cada dia vencido uma vez, com comando money.charge_player ligado ao pedido', async () => {
    expect((await tickAt(minutes(11 + DAY_MIN - 1))).charged).toBe(0); // dia ainda não fechou
    expect((await tickAt(minutes(11 + DAY_MIN + 60))).charged).toBe(1);
    expect((await tickAt(minutes(11 + DAY_MIN + 60))).charged).toBe(0); // mesmo tick de novo
    const p = await periods();
    expect(p).toMatchObject([{ period_no: 0, status: 'requested', idempotency_key: `salary:${contractId}:0` }]);
    expect(p[0]!.command_id).not.toBeNull();
    const cmd = await pool.query(`SELECT type, payload FROM bridge_commands WHERE id = $1`, [p[0]!.command_id]);
    expect(cmd.rows[0]).toMatchObject({ type: 'money.charge_player', payload: { citizenid: 'QBX00001', amount_cents: 30_000 } });
  });

  it('pagamento confirmado pela ponte entra na conta do Carlos', async () => {
    const [p0] = await periods();
    await applyBridgeMoneyResult(pool, { idempotency_key: p0!.idempotency_key, status: 'ok', data: { charged: true } });
    await tickAt(minutes(11 + DAY_MIN + 120));
    expect((await periods())[0]!.status).toBe('paid');
    const account = await ensureCitizenAccount(pool, CARLOS);
    expect((await getBalance(pool, { account_id: account.id })).balance_cents).toBe(30_000);
  });

  it('falta de pagamento: aviso no primeiro, demissão no segundo seguido; depois não cobra mais', async () => {
    // Dias 2 e 3 vencem.
    expect((await tickAt(minutes(11 + 3 * DAY_MIN + 60))).charged).toBe(2);
    const [, p1, p2] = await periods();
    await applyBridgeMoneyResult(pool, { idempotency_key: p1!.idempotency_key, status: 'failed', detail: 'insufficient_funds', data: {} });
    sent.length = 0;
    const warned = await tickAt(minutes(11 + 3 * DAY_MIN + 120));
    expect(warned).toMatchObject({ warned: 1, fired: 0 });
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      type: 'phone.send_message',
      payload: { from_number: SEED_PHONES.carlos, to_citizenid: 'QBX00001' },
    });
    // O mesmo aviso não se repete.
    expect((await tickAt(minutes(11 + 3 * DAY_MIN + 180))).warned).toBe(0);

    await applyBridgeMoneyResult(pool, { idempotency_key: p2!.idempotency_key, status: 'failed', detail: 'insufficient_funds', data: {} });
    sent.length = 0;
    const fired = await tickAt(minutes(11 + 3 * DAY_MIN + 240));
    expect(fired).toMatchObject({ fired: 1 });
    expect(sent.map((s) => (s.payload as { text: string }).text)).toEqual([expect.stringContaining('encerrando')]);
    expect(await getOpenContract(pool, CARLOS)).toBeNull();
    const ended = await pool.query(`SELECT ended_reason, ended_caused_by FROM occupations WHERE id = $1`, [contractId]);
    expect(ended.rows[0]).toMatchObject({ ended_reason: 'nonpayment', ended_caused_by: expect.stringMatching(/^tick:slow:/) });
    expect(await selfJobAvailable()).toBe(true);

    // Sem contrato, sem renda: dias seguintes não geram cobrança.
    expect((await tickAt(minutes(11 + 6 * DAY_MIN))).charged).toBe(0);
    expect(await periods()).toHaveLength(3);
  });

  it('ofertas vencidas expiram no tick', async () => {
    const { offer: o } = await offer('d-tick-expira', minutes(7 * DAY_MIN));
    const stats = await tickAt(minutes(7 * DAY_MIN + 31));
    expect(stats.expiredOffers).toBeGreaterThanOrEqual(1);
    const { rows } = await pool.query('SELECT status FROM job_offers WHERE id = $1', [o.id]);
    expect(rows[0].status).toBe('expired');
  });
});

describe('demissão pelo empregador', () => {
  it('encerra o contrato, devolve o Carlos ao mercado e é idempotente', async () => {
    const { offer: o } = await offer('d-recontrata', minutes(8 * DAY_MIN));
    const hired = await confirmJobOffer(pool, { offer_id: o.id, employer_citizen_id: player, caused_by: 'event:h2', virtual_time: minutes(8 * DAY_MIN + 1) }, acceptAll);
    if (hired.outcome !== 'hired') throw new Error(hired.outcome);
    expect(await selfJobAvailable()).toBe(false);
    const r = await endContract(pool, {
      occupation_id: hired.contract.occupation_id,
      reason: 'employer',
      caused_by: `event:${randomUUID()}`,
      virtual_time: minutes(8 * DAY_MIN + 2),
    });
    expect(r).toMatchObject({ changed: true, contract: { ended_reason: 'employer' } });
    expect(await selfJobAvailable()).toBe(true);
    const again = await endContract(pool, {
      occupation_id: hired.contract.occupation_id,
      reason: 'employer',
      caused_by: 'event:de_novo',
      virtual_time: minutes(8 * DAY_MIN + 3),
    });
    expect(again.changed).toBe(false);
  });
});
