import type { TickContext, TickHandler, TickRegistry } from '../../clock/scheduler.js';
import type { PoolClient } from '../../db.js';
import {
  chargeContextFor,
  chargeDuePeriods,
  DEFAULT_CHARGE_MAINTENANCE,
  maintainOpenCharges,
  type ChargeMaintenanceOptions,
  type Enqueue,
} from './charges.js';
import { endContract, listOpenContracts, lockNpcForEmployment } from './contracts.js';
import { expireJobOffers } from './offers.js';
import type { Contract } from './types.js';

/**
 * Folha de pagamento (C5 / F2-10) no tick LENTO:
 *  1. sincroniza os períodos (de contratos abertos e encerrados) com o ledger (confirmed →
 *     paid, failed → failed, uncertain → uncertain);
 *  2. mantém as cobranças pendentes (charges.ts): liga o comando enfileirado no tick anterior,
 *     reenvia após jogador offline (até 3 envios, 1 por tick lento) e, sem resposta 3 dias
 *     virtuais após o vencimento, cancela o pedido e conta como falha;
 *  e, para cada contrato aberto, numa savepoint:
 *  3. `maxMissedInARow` períodos seguidos com falha → demissão por regra ('nonpayment'), com
 *     a cobrança do devido até a saída feita ANTES de encerrar, e mensagem;
 *  4. período que falhou e ainda não teve aviso → mensagem do NPC ao empregador;
 *  5. cada período completo vencido ainda não cobrado → requestChargePlayer (chave
 *     salary:<ocupação>:<n>, hora virtual = fim do período) + money.charge_player pelo
 *     ctx.enqueueCommand adiado (gravado no fim do tick) + linha em contract_pay_periods.
 * O dinheiro só entra na conta do NPC quando a ponte confirma (handler money.* do B1/B3).
 * Idempotência: período tem PK (ocupação, n) e o pedido tem idempotency_key única.
 * Erro num contrato é isolado e vira alerta; o tick segue.
 */

export const PAYROLL_HANDLER_NAME = 'payroll';

export interface PayrollOptions {
  /** Falhas seguidas de pagamento que levam à demissão (padrão 2). */
  maxMissedInARow?: number;
  /** Teto de cobranças novas por contrato por tick (recuperação após motor parado; padrão 3). */
  maxNewChargesPerTick?: number;
  /** Reenvio de cobrança (jogador offline) e prazo para contar como falha. */
  charges?: Partial<ChargeMaintenanceOptions>;
}

type ResolvedPayrollOptions = { maxMissedInARow: number; maxNewChargesPerTick: number; charges: ChargeMaintenanceOptions };

export interface PayrollStats {
  contracts: number;
  charged: number;
  warned: number;
  fired: number;
  expiredOffers: number;
  /** Cobranças reenviadas (jogador offline) e cobranças que viraram falha por prazo. */
  retried: number;
  timedOut: number;
  failed: number;
}

const usd = (cents: number) => `$${(cents / 100).toFixed(2)}`;

/** Textos do NPC (determinísticos; o ReplyComposer do C3 pode substituí-los). O mundo usa USD. */
export const PAYROLL_TEXTS = {
  warning: (amount: number, periods: number) =>
    periods > 1
      ? `Chefe, ${periods} pagamentos meus não caíram (${usd(amount)} cada). Se não acertar, vou ter que parar.`
      : `Chefe, o pagamento de ${usd(amount)} não caiu. Consegue acertar?`,
  /** Cobrança que não chegou ao jogador (offline por mais de 3 dias): não é recusa, mas conta como falta. */
  unreachable: (amount: number) =>
    `Chefe, não consegui te cobrar os ${usd(amount)} do meu serviço (você estava fora). Se continuar assim, vou ter que parar.`,
  fired: () => 'Chefe, sem pagamento não dá para continuar. Estou encerrando nosso acordo.',
};

async function employerContact(client: PoolClient, citizenId: string): Promise<{ citizenid: string; phone: string | null }> {
  const { rows } = await client.query<{ qbox_citizenid: string | null; phone_number: string | null }>(
    'SELECT qbox_citizenid, phone_number FROM citizens WHERE id = $1',
    [citizenId],
  );
  const id = rows[0]?.qbox_citizenid;
  if (!id) throw new Error(`empregador ${citizenId} sem citizenid do Qbox`);
  return { citizenid: id, phone: rows[0]!.phone_number };
}

async function processContract(ctx: TickContext, contract: Contract, opts: ResolvedPayrollOptions, stats: PayrollStats) {
  const client = ctx.client;
  const now = ctx.virtualTime;
  const npc = await lockNpcForEmployment(client, contract.npc_citizen_id);
  // A lista de contratos foi lida antes da trava: se, enquanto esperávamos o NPC, o contrato foi
  // encerrado (óbito, demissão, admin), quem encerrou já cobrou ou cancelou o devido. Nada a fazer.
  const still = await client.query(`SELECT 1 FROM occupations WHERE id = $1 AND valid_to IS NULL`, [contract.occupation_id]);
  if (npc.status === 'dead' || still.rowCount === 0) return;
  const employer = await employerContact(client, contract.employer_citizen_id);
  const enqueue: Enqueue = (input) => ctx.enqueueCommand(input);
  const say = (text: string) => {
    // Contrato v0.2: phone.send_message exige o número npwd do jogador (to_number).
    if (!npc.phone_number || !employer.phone) return;
    ctx.enqueueCommand({
      type: 'phone.send_message',
      payload: { from_number: npc.phone_number, to_citizenid: employer.citizenid, to_number: employer.phone, text },
      causedBy: ctx.causedBy,
    });
  };

  // Demissão por regra: os últimos N períodos JÁ RESOLVIDOS (pagos ou com falha) falharam —
  // cobranças ainda em aberto e 'uncertain' não contam nem quebram a sequência. Cobra o devido
  // até a saída ANTES de encerrar (endContract cobra períodos completos e o parcial pró-rata).
  const last = await client.query<{ status: string }>(
    `SELECT status FROM contract_pay_periods
      WHERE occupation_id = $1 AND status IN ('paid', 'failed')
      ORDER BY period_no DESC LIMIT $2`,
    [contract.occupation_id, opts.maxMissedInARow],
  );
  if (last.rows.length === opts.maxMissedInARow && last.rows.every((r) => r.status === 'failed')) {
    const ended = await endContract(
      client,
      { occupation_id: contract.occupation_id, reason: 'nonpayment', caused_by: ctx.causedBy, virtual_time: now },
      { enqueue },
    );
    if (ended.changed) {
      await client.query(
        `UPDATE contract_pay_periods SET warned_virtual = $2 WHERE occupation_id = $1 AND status = 'failed' AND warned_virtual IS NULL`,
        [contract.occupation_id, now],
      );
      say(PAYROLL_TEXTS.fired());
      stats.fired++;
      stats.charged += ended.charged;
    }
    return;
  }

  // Aviso de falha (uma vez por período).
  const unwarned = await client.query<{ period_no: number; unreachable: boolean }>(
    `UPDATE contract_pay_periods p SET warned_virtual = $2
       FROM money_requests mr
      WHERE mr.id = p.money_request_id AND p.occupation_id = $1 AND p.status = 'failed' AND p.warned_virtual IS NULL
      RETURNING p.period_no, coalesce(mr.failure_reason LIKE 'cancelled:%', false) AS unreachable`,
    [contract.occupation_id, now],
  );
  if (unwarned.rows.length > 0 && unwarned.rows.every((r) => r.unreachable)) {
    // Não chegou ao jogador (offline): texto diferente de "não caiu", mesma regra de falta.
    say(PAYROLL_TEXTS.unreachable(contract.wage_cents));
    stats.warned++;
  } else if (unwarned.rows.length > 0) {
    const { rows } = await client.query<{ n: string }>(
      `SELECT count(*) AS n FROM contract_pay_periods WHERE occupation_id = $1 AND status = 'failed'`,
      [contract.occupation_id],
    );
    say(PAYROLL_TEXTS.warning(contract.wage_cents, Number(rows[0]!.n)));
    stats.warned++;
  }

  // Cobrança dos períodos completos vencidos (salário pago no fim de cada período).
  const cx = await chargeContextFor(client, contract, ctx.causedBy, enqueue);
  stats.charged += await chargeDuePeriods(client, contract, now, cx, { includePartial: false, maxNew: opts.maxNewChargesPerTick });
}

/** Status dos períodos (de contratos abertos OU encerrados) a partir do ledger. */
async function syncPeriodsWithLedger(client: PoolClient): Promise<void> {
  await client.query(
    `UPDATE contract_pay_periods p
        SET status = CASE mr.status WHEN 'confirmed' THEN 'paid' WHEN 'failed' THEN 'failed'
                                    WHEN 'uncertain' THEN 'uncertain' ELSE p.status END
       FROM money_requests mr
      WHERE mr.id = p.money_request_id AND p.status IN ('requested', 'uncertain')
        AND mr.status <> 'requested'`,
  );
}

export async function runPayrollTick(ctx: TickContext, options: PayrollOptions = {}): Promise<PayrollStats> {
  const opts: ResolvedPayrollOptions = {
    maxMissedInARow: options.maxMissedInARow ?? 2,
    maxNewChargesPerTick: options.maxNewChargesPerTick ?? 3,
    charges: { ...DEFAULT_CHARGE_MAINTENANCE, ...options.charges },
  };
  const stats: PayrollStats = {
    contracts: 0,
    charged: 0,
    warned: 0,
    fired: 0,
    expiredOffers: 0,
    retried: 0,
    timedOut: 0,
    failed: 0,
  };
  const client = ctx.client;

  let contracts: Contract[];
  await client.query('SAVEPOINT lw_payroll_scan');
  try {
    stats.expiredOffers = await expireJobOffers(client, ctx.virtualTime, ctx.causedBy);
    // 1. Ledger → períodos (inclusive de contratos já encerrados).
    await syncPeriodsWithLedger(client);
    // 2. Cobranças pendentes: liga o comando do tick anterior, reenvia após jogador offline
    //    (com limite) e, sem resposta por tempo demais, conta como falha.
    const m = await maintainOpenCharges(client, ctx.virtualTime, ctx.causedBy, (input) => ctx.enqueueCommand(input), opts.charges);
    stats.retried = m.retried;
    stats.timedOut = m.timedOut;
    if (m.timedOut > 0) await syncPeriodsWithLedger(client);
    contracts = await listOpenContracts(client);
    await client.query('RELEASE SAVEPOINT lw_payroll_scan');
  } catch (err) {
    await client.query('ROLLBACK TO SAVEPOINT lw_payroll_scan');
    await client.query('RELEASE SAVEPOINT lw_payroll_scan');
    stats.failed++;
    ctx.log.error({ err, alert: 'payroll_scan_failed', caused_by: ctx.causedBy }, 'folha: falha na consulta inicial; tick segue');
    return stats;
  }

  for (const contract of contracts) {
    stats.contracts++;
    await client.query('SAVEPOINT lw_payroll_contract');
    try {
      await processContract(ctx, contract, opts, stats);
      await client.query('RELEASE SAVEPOINT lw_payroll_contract');
    } catch (err) {
      await client.query('ROLLBACK TO SAVEPOINT lw_payroll_contract');
      await client.query('RELEASE SAVEPOINT lw_payroll_contract');
      stats.failed++;
      ctx.log.error(
        { err, alert: 'payroll_contract_failed', occupation_id: contract.occupation_id, caused_by: ctx.causedBy },
        'folha: falha num contrato (isolada; tick segue)',
      );
    }
  }
  if (stats.charged + stats.warned + stats.fired + stats.failed > 0) ctx.log.info({ payroll: stats }, 'folha: tick processado');
  return stats;
}

export function createPayrollTickHandler(opts: PayrollOptions = {}): TickHandler {
  return async (ctx) => {
    await runPayrollTick(ctx, opts);
  };
}

/** Pluga a folha no tick lento. */
export function registerPayroll(registry: TickRegistry, opts: PayrollOptions = {}): void {
  registry.register('slow', PAYROLL_HANDLER_NAME, createPayrollTickHandler(opts));
}
