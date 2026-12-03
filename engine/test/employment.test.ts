import { randomUUID } from 'node:crypto';
import { pino } from 'pino';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TickRegistry, type TickContext } from '../src/clock/scheduler.js';
import { DeferredCommands, type EnqueueInput } from '../src/commands/outbox.js';
import { withTransaction, type Pool } from '../src/db.js';
import { getCurrentOccupations } from '../src/domain/citizens/index.js';
import {
  confirmJobOffer,
  createJobOffer,
  EmploymentError,
  endContract,
  getOpenContract,
  getOpenContracts,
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
    `INSERT INTO citizens (kind, first_name, last_name, qbox_citizenid, phone_number) VALUES ('player', 'Joana', 'Silva', 'QBX00001', '4155550001') RETURNING id`,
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
    expect(await getOpenContract(pool, CARLOS, player)).toBeNull();
  });

  it('recusa do decisor fica registrada e não contrata', async () => {
    const { offer: o } = await offer('d-recusa', minutes(1));
    const r = await confirmJobOffer(pool, { offer_id: o.id, employer_citizen_id: player, caused_by: 'event:c1', virtual_time: minutes(2) }, declineAll);
    expect(r).toMatchObject({ outcome: 'declined', reason: 'R14_JOB_RULES', offer: { status: 'declined', decline_reason: 'R14_JOB_RULES' } });
    expect(await getOpenContract(pool, CARLOS, player)).toBeNull();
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
    // Continua aceitando outros contratantes (só sai do mercado ao lotar).
    expect(await selfJobAvailable()).toBe(true);

    const twice = await confirmJobOffer(pool, { offer_id: o.id, employer_citizen_id: player, caused_by: 'event:ok2', virtual_time: minutes(12) }, acceptAll);
    expect(twice).toMatchObject({ outcome: 'hired', created: false, contract: { occupation_id: contractId } });
    const jobs = await getCurrentOccupations(pool, CARLOS, minutes(20));
    expect(jobs.map((j) => j.employment_type).sort()).toEqual(['employee', 'self_employed']);
  });

  it('o mesmo contratante não recebe nova oferta (um contrato por par)', async () => {
    await expect(offer('d-de-novo', minutes(13))).rejects.toMatchObject({ code: 'npc_already_employed' });
  });
});

describe('folha no tick lento', () => {
  const sent: EnqueueInput[] = [];
  const messages = () => sent.filter((c) => c.type === 'phone.send_message');
  /** Como o agendador: comandos adiados gravados no fim da transação do tick. */
  const tickAt = async (at: Date): Promise<PayrollStats> =>
    withTransaction(pool, async (client) => {
      const tickNo = BigInt(Math.floor(at.getTime() / 3_600_000));
      const deferred = new DeferredCommands();
      const ctx: TickContext = {
        client,
        kind: 'slow',
        tickNo,
        virtualTime: at,
        causedBy: `tick:slow:${tickNo}`,
        enqueueCommand: (input) => {
          sent.push(input as unknown as EnqueueInput);
          deferred.add(input);
        },
        log: logger,
      };
      const r = await runPayrollTick(ctx);
      await deferred.flush(client);
      return r;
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

  it('cobra cada dia vencido uma vez; o comando adiado é ligado ao pedido no tick seguinte', async () => {
    expect((await tickAt(minutes(11 + DAY_MIN - 1))).charged).toBe(0); // dia ainda não fechou
    expect((await tickAt(minutes(11 + DAY_MIN + 60))).charged).toBe(1);
    const cmd0 = await pool.query(`SELECT id FROM bridge_commands WHERE idempotency_key = $1`, [`salary:${contractId}:0:a1`]);
    expect(cmd0.rowCount).toBe(1);
    expect((await tickAt(minutes(11 + DAY_MIN + 60))).charged).toBe(0); // mesmo tick de novo
    const p = await periods();
    expect(p).toMatchObject([{ period_no: 0, status: 'requested', idempotency_key: `salary:${contractId}:0` }]);
    expect(p[0]!.command_id).toBe(cmd0.rows[0].id);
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
    expect(messages()).toHaveLength(1);
    expect(messages()[0]).toMatchObject({
      type: 'phone.send_message',
      payload: { from_number: SEED_PHONES.carlos, to_citizenid: 'QBX00001', to_number: '4155550001' },
    });
    // O mundo usa USD.
    expect(String((messages()[0]!.payload as { text: string }).text)).toContain('$300.00');
    // O mesmo aviso não se repete.
    expect((await tickAt(minutes(11 + 3 * DAY_MIN + 180))).warned).toBe(0);

    await applyBridgeMoneyResult(pool, { idempotency_key: p2!.idempotency_key, status: 'failed', detail: 'insufficient_funds', data: {} });
    sent.length = 0;
    const fired = await tickAt(minutes(11 + 3 * DAY_MIN + 240));
    expect(fired).toMatchObject({ fired: 1 });
    expect(messages().map((s) => (s.payload as { text: string }).text)).toEqual([expect.stringContaining('encerrando')]);
    expect(await getOpenContract(pool, CARLOS, player)).toBeNull();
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

describe('revisão do #22: cobrança no encerramento, reenvio e sincronização', () => {
  const H = 20 * DAY_MIN; // longe dos testes anteriores
  const run = (at: Date) =>
    withTransaction(pool, async (client) => {
      const tickNo = BigInt(Math.floor(at.getTime() / 3_600_000));
      const deferred = new DeferredCommands();
      const ctx: TickContext = {
        client,
        kind: 'slow',
        tickNo,
        virtualTime: at,
        causedBy: `tick:slow:${tickNo}`,
        enqueueCommand: (input) => deferred.add(input),
        log: logger,
      };
      const r = await runPayrollTick(ctx);
      await deferred.flush(client);
      return r;
    });
  const periodsOf = async (occ: string) =>
    (
      await pool.query<{ period_no: number; status: string; amount_cents: string; partial: boolean; charge_attempts: number; idempotency_key: string }>(
        `SELECT p.period_no, p.status, p.amount_cents, p.partial, p.charge_attempts, mr.idempotency_key
           FROM contract_pay_periods p JOIN money_requests mr ON mr.id = p.money_request_id
          WHERE p.occupation_id = $1 ORDER BY p.period_no`,
        [occ],
      )
    ).rows;
  async function hire(key: string, at: Date, extra: Partial<Parameters<typeof createJobOffer>[1]> = {}): Promise<string> {
    const { offer: o } = await offer(key, at, extra);
    const r = await confirmJobOffer(pool, { offer_id: o.id, employer_citizen_id: player, caused_by: `event:${key}`, virtual_time: at }, acceptAll);
    if (r.outcome !== 'hired') throw new Error(r.outcome);
    return r.contract.occupation_id;
  }
  let weekly: string;

  it('demissão no meio da 2ª semana cobra a semana fechada e o parcial pró-rata por dia completo', async () => {
    weekly = await hire('d-semanal', minutes(H), { wage_cents: 90_000, pay_period: 'weekly' });
    // Nenhum tick lento rodou desde a contratação; sai 10 dias e 5 h depois.
    const r = await endContract(pool, {
      occupation_id: weekly,
      reason: 'employer',
      caused_by: 'event:demite',
      virtual_time: minutes(H + 10 * DAY_MIN + 300),
    });
    expect(r).toMatchObject({ changed: true, charged: 2 });
    // 90000 × 3/7 = 38571,4 → arredonda para baixo em dólares: 38500.
    expect(await periodsOf(weekly)).toMatchObject([
      { period_no: 0, amount_cents: '90000', partial: false, status: 'requested' },
      { period_no: 1, amount_cents: '38500', partial: true, status: 'requested' },
    ]);
    const cmds = await pool.query(`SELECT count(*)::int AS n FROM bridge_commands WHERE idempotency_key LIKE $1`, [`salary:${weekly}:%`]);
    expect(cmds.rows[0].n).toBe(2);
    expect(await selfJobAvailable()).toBe(true);
  });

  it('período de contrato encerrado continua acompanhando o ledger', async () => {
    const [p0] = await periodsOf(weekly);
    await applyBridgeMoneyResult(pool, { idempotency_key: p0!.idempotency_key, status: 'ok', data: { charged: true } });
    await run(minutes(H + 11 * DAY_MIN));
    expect((await periodsOf(weekly))[0]!.status).toBe('paid');
  });

  it('cobrança presa por jogador offline: reenvia até 3 vezes e, após 3 dias sem resposta, conta como falha', async () => {
    const t0 = H + 12 * DAY_MIN;
    const occ = await hire('d-offline', minutes(t0));
    const due = t0 + DAY_MIN;
    expect((await run(minutes(due + 60))).charged).toBe(1);
    const giveUp = async (attempt: number) => {
      // Simula o B3 depois das reentregas: comando final sem confirmar e pedido sem comando ligado.
      await pool.query(
        `UPDATE bridge_commands SET status = 'rejected', result = '{"detail":"player_offline"}'::jsonb, completed_at = now()
          WHERE idempotency_key = $1`,
        [`salary:${occ}:0:a${attempt}`],
      );
    };
    await giveUp(1);
    expect((await run(minutes(due + 120))).retried).toBe(1);
    expect((await periodsOf(occ))[0]).toMatchObject({ status: 'requested', charge_attempts: 2 });
    await giveUp(2);
    expect((await run(minutes(due + 180))).retried).toBe(1);
    await giveUp(3);
    const capped = await run(minutes(due + 240));
    expect(capped).toMatchObject({ retried: 0, timedOut: 0 });
    expect((await periodsOf(occ))[0]).toMatchObject({ status: 'requested', charge_attempts: 3 });
    const late = await run(minutes(due + 3 * DAY_MIN));
    expect(late.timedOut).toBe(1);
    expect((await periodsOf(occ))[0]!.status).toBe('failed');
    await endContract(pool, { occupation_id: occ, reason: 'admin', caused_by: 'admin:limpa', virtual_time: minutes(due + 3 * DAY_MIN + 1) });
  });
});

describe('vários contratantes (decisão da guardiã: opção a)', () => {
  const T = 40 * DAY_MIN;
  async function newPlayer(cid: string): Promise<string> {
    const { rows } = await pool.query<{ id: string }>(
      `INSERT INTO citizens (kind, first_name, qbox_citizenid, phone_number) VALUES ('player', 'P', $1, $2) RETURNING id`,
      [cid, `4155${String(Math.floor(Math.random() * 1e6)).padStart(6, '0')}`],
    );
    return rows[0]!.id;
  }
  async function hireBy(employer: string, key: string, at: Date) {
    const { offer: o } = await createJobOffer(pool, {
      idempotency_key: key,
      npc_citizen_id: CARLOS,
      employer_citizen_id: employer,
      wage_cents: 30_000,
      pay_period: 'daily',
      caused_by: `decision:${key}`,
      virtual_time: at,
    });
    return confirmJobOffer(pool, { offer_id: o.id, employer_citizen_id: employer, caused_by: `event:${key}`, virtual_time: at }, acceptAll);
  }

  it('cada jogador tem no máximo um contrato com o Carlos; até 3 contratantes; ao lotar sai do mercado', async () => {
    const a = await newPlayer('MULTI001');
    const b = await newPlayer('MULTI002');
    const c = await newPlayer('MULTI003');
    const d = await newPlayer('MULTI004');
    expect((await hireBy(a, 'm-a', minutes(T))).outcome).toBe('hired');
    expect((await hireBy(b, 'm-b', minutes(T + 1))).outcome).toBe('hired');
    expect(await selfJobAvailable()).toBe(true);
    expect((await hireBy(c, 'm-c', minutes(T + 2))).outcome).toBe('hired');
    expect(await selfJobAvailable()).toBe(false); // lotou (3)
    await expect(hireBy(d, 'm-d', minutes(T + 3))).rejects.toBeInstanceOf(EmploymentError);
    expect((await getOpenContracts(pool, CARLOS)).map((k) => k.employer_citizen_id).sort()).toEqual([a, b, c].sort());
    // O banco também impede dois contratos abertos do mesmo par.
    const open = await getOpenContract(pool, CARLOS, a);
    await expect(
      pool.query(
        `INSERT INTO occupations (citizen_id, employer_citizen_id, title, salary_cents, valid_from, employment_type)
         VALUES ($1, $2, 'x', 100, now(), 'employee')`,
        [CARLOS, a],
      ),
    ).rejects.toThrow(/occupations_one_open_contract_per_pair/);

    // Demitido por um: os outros seguem; abriu vaga.
    await endContract(pool, { occupation_id: open!.occupation_id, reason: 'employer', caused_by: 'event:sai-a', virtual_time: minutes(T + 10) });
    expect(await getOpenContract(pool, CARLOS, a)).toBeNull();
    expect((await getOpenContracts(pool, CARLOS)).length).toBe(2);
    expect(await selfJobAvailable()).toBe(true);
    for (const k of await getOpenContracts(pool, CARLOS)) {
      await endContract(pool, { occupation_id: k.occupation_id, reason: 'admin', caused_by: 'admin:limpa', virtual_time: minutes(T + 11) });
    }
  });
});

describe('regra de produto: jogador offline (3 dias sem cobrança = falta; 2 faltas = demissão)', () => {
  it('contratante diário offline: cobranças viram falta após 3 dias, aviso "não consegui te cobrar" e demissão na 2ª falta', async () => {
    const T = 50 * DAY_MIN;
    const { rows } = await pool.query<{ id: string }>(
      `INSERT INTO citizens (kind, first_name, qbox_citizenid, phone_number) VALUES ('player', 'Off', 'OFFLINE1', '4155559999') RETURNING id`,
    );
    const off = rows[0]!.id;
    const { offer: o } = await createJobOffer(pool, {
      idempotency_key: 'off-1',
      npc_citizen_id: CARLOS,
      employer_citizen_id: off,
      wage_cents: 30_000,
      pay_period: 'daily',
      caused_by: 'decision:off-1',
      virtual_time: minutes(T),
    });
    const hired = await confirmJobOffer(pool, { offer_id: o.id, employer_citizen_id: off, caused_by: 'event:off-1', virtual_time: minutes(T) }, acceptAll);
    if (hired.outcome !== 'hired') throw new Error(hired.outcome);
    const occ = hired.contract.occupation_id;
    const texts: string[] = [];
    let fired = 0;
    // A ponte nunca alcança o jogador: todo money.charge_player termina rejeitado (player_offline,
    // reentregas do B3 esgotadas). Tick lento a cada 2 h por 6 dias.
    for (let h = 2; h <= 6 * 24 && fired === 0; h += 2) {
      await pool.query(
        `UPDATE bridge_commands SET status = 'rejected', result = '{"detail":"player_offline"}'::jsonb, completed_at = now()
          WHERE status = 'pending' AND idempotency_key LIKE $1`,
        [`salary:${occ}:%`],
      );
      const r = await withTransaction(pool, async (client) => {
        const at = minutes(T + h * 60);
        const tickNo = BigInt(Math.floor(at.getTime() / 3_600_000));
        const deferred = new DeferredCommands();
        const ctx: TickContext = {
          client,
          kind: 'slow',
          tickNo,
          virtualTime: at,
          causedBy: `tick:slow:${tickNo}`,
          enqueueCommand: (input) => {
            if (input.type === 'phone.send_message') texts.push((input.payload as { text: string }).text);
            deferred.add(input);
          },
          log: logger,
        };
        const out = await runPayrollTick(ctx);
        await deferred.flush(client);
        return out;
      });
      fired += r.fired;
    }
    expect(fired).toBe(1);
    const ended = await pool.query(`SELECT ended_reason FROM occupations WHERE id = $1`, [occ]);
    expect(ended.rows[0].ended_reason).toBe('nonpayment');
    expect(texts[0]).toContain('não consegui te cobrar');
    expect(texts.at(-1)).toContain('encerrando');
    // Dia 0 venceu em T+1d e virou falta em T+4d; dia 1 em T+5d → demissão nesse tick.
    const p = await pool.query<{ period_no: number; status: string; charge_attempts: number }>(
      `SELECT period_no, status, charge_attempts FROM contract_pay_periods WHERE occupation_id = $1 AND period_no <= 1 ORDER BY period_no`,
      [occ],
    );
    expect(p.rows).toEqual([
      { period_no: 0, status: 'failed', charge_attempts: 3 },
      { period_no: 1, status: 'failed', charge_attempts: 3 },
    ]);
  });
});
