import type { TickContext, TickHandler, TickRegistry } from '../../clock/scheduler.js';
import { enqueueCommand } from '../../commands/outbox.js';
import type { PoolClient } from '../../db.js';
import { ensureCitizenAccount, linkMoneyRequestCommand, requestChargePlayer } from '../ledger/index.js';
import { endContract, listOpenContracts, lockNpcForEmployment } from './contracts.js';
import { expireJobOffers } from './offers.js';
import { PAY_PERIOD_MS, type Contract } from './types.js';

/**
 * Folha de pagamento (C5 / F2-10) no tick LENTO. Para cada contrato aberto, numa savepoint:
 *  1. sincroniza os períodos com o pedido de dinheiro no ledger (confirmed → paid,
 *     failed → failed, uncertain → uncertain);
 *  2. período que falhou e ainda não teve aviso → mensagem do NPC ao empregador;
 *  3. `maxMissedInARow` períodos seguidos com falha → demissão por regra ('nonpayment'),
 *     com mensagem; o NPC volta a available_for_hire e para de cobrar;
 *  4. cada período vencido ainda não cobrado → requestChargePlayer (chave
 *     salary:<ocupação>:<n>, hora virtual = fim do período) + comando money.charge_player
 *     ligado ao pedido + linha em contract_pay_periods.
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
}

export interface PayrollStats {
  contracts: number;
  charged: number;
  warned: number;
  fired: number;
  expiredOffers: number;
  failed: number;
}

const brl = (cents: number) => `R$ ${(cents / 100).toFixed(2).replace('.', ',')}`;

/** Textos do NPC (determinísticos; o ReplyComposer do C3 pode substituí-los). */
export const PAYROLL_TEXTS = {
  warning: (amount: number, periods: number) =>
    periods > 1
      ? `Chefe, ${periods} pagamentos meus não caíram (${brl(amount)} cada). Se não acertar, vou ter que parar.`
      : `Chefe, o pagamento de ${brl(amount)} não caiu. Consegue acertar?`,
  fired: () => 'Chefe, sem pagamento não dá para continuar. Estou encerrando nosso acordo.',
};

async function playerCitizenid(client: PoolClient, citizenId: string): Promise<string> {
  const { rows } = await client.query<{ qbox_citizenid: string | null }>(
    'SELECT qbox_citizenid FROM citizens WHERE id = $1',
    [citizenId],
  );
  const id = rows[0]?.qbox_citizenid;
  if (!id) throw new Error(`empregador ${citizenId} sem citizenid do Qbox`);
  return id;
}

async function processContract(ctx: TickContext, contract: Contract, opts: Required<PayrollOptions>, stats: PayrollStats) {
  const client = ctx.client;
  const now = ctx.virtualTime;
  const npc = await lockNpcForEmployment(client, contract.npc_citizen_id);
  const employerCid = await playerCitizenid(client, contract.employer_citizen_id);
  const say = (text: string) => {
    if (!npc.phone_number) return;
    ctx.enqueueCommand({
      type: 'phone.send_message',
      payload: { from_number: npc.phone_number, to_citizenid: employerCid, text },
      causedBy: ctx.causedBy,
    });
  };

  // 1. Estado dos pagamentos a partir do ledger.
  await client.query(
    `UPDATE contract_pay_periods p
        SET status = CASE mr.status WHEN 'confirmed' THEN 'paid' WHEN 'failed' THEN 'failed'
                                    WHEN 'uncertain' THEN 'uncertain' ELSE p.status END
       FROM money_requests mr
      WHERE mr.id = p.money_request_id AND p.occupation_id = $1 AND p.status IN ('requested', 'uncertain')`,
    [contract.occupation_id],
  );

  // 3. Demissão por regra: os últimos N períodos falharam.
  const last = await client.query<{ status: string }>(
    `SELECT status FROM contract_pay_periods WHERE occupation_id = $1 ORDER BY period_no DESC LIMIT $2`,
    [contract.occupation_id, opts.maxMissedInARow],
  );
  if (last.rows.length === opts.maxMissedInARow && last.rows.every((r) => r.status === 'failed')) {
    const ended = await endContract(client, {
      occupation_id: contract.occupation_id,
      reason: 'nonpayment',
      caused_by: ctx.causedBy,
      virtual_time: now,
    });
    if (ended.changed) {
      await client.query(
        `UPDATE contract_pay_periods SET warned_virtual = $2 WHERE occupation_id = $1 AND status = 'failed' AND warned_virtual IS NULL`,
        [contract.occupation_id, now],
      );
      say(PAYROLL_TEXTS.fired());
      stats.fired++;
    }
    return;
  }

  // 2. Aviso de falha (uma vez por período).
  const unwarned = await client.query<{ period_no: number }>(
    `UPDATE contract_pay_periods SET warned_virtual = $2
      WHERE occupation_id = $1 AND status = 'failed' AND warned_virtual IS NULL
      RETURNING period_no`,
    [contract.occupation_id, now],
  );
  if (unwarned.rows.length > 0) {
    const { rows } = await client.query<{ n: string }>(
      `SELECT count(*) AS n FROM contract_pay_periods WHERE occupation_id = $1 AND status = 'failed'`,
      [contract.occupation_id],
    );
    say(PAYROLL_TEXTS.warning(contract.wage_cents, Number(rows[0]!.n)));
    stats.warned++;
  }

  // 4. Cobrança dos períodos vencidos (salário pago no fim de cada período).
  const periodMs = PAY_PERIOD_MS[contract.pay_period];
  const completed = Math.floor((now.getTime() - contract.valid_from.getTime()) / periodMs);
  const maxRow = await client.query<{ n: number | null }>(
    'SELECT max(period_no) AS n FROM contract_pay_periods WHERE occupation_id = $1',
    [contract.occupation_id],
  );
  const next = (maxRow.rows[0]?.n ?? -1) + 1;
  const account = await ensureCitizenAccount(client, contract.npc_citizen_id);
  for (let k = next; k < completed && k < next + opts.maxNewChargesPerTick; k++) {
    const due = new Date(contract.valid_from.getTime() + (k + 1) * periodMs);
    const { request, command } = await requestChargePlayer(client, {
      idempotency_key: `salary:${contract.occupation_id}:${k}`,
      citizenid: employerCid,
      account: { account_id: account.id },
      amount_cents: contract.wage_cents,
      reason: `Salário de ${npc.display_name} (${contract.pay_period === 'daily' ? 'dia' : 'semana'} ${k + 1})`,
      caused_by: ctx.causedBy,
      virtual_time: due,
    });
    if (request.command_id === null && request.status === 'requested') {
      const cmd = await enqueueCommand(client, {
        type: command.type,
        payload: command.payload,
        causedBy: `money_request:${request.id}`,
      });
      await linkMoneyRequestCommand(client, request.id, cmd.id);
    }
    await client.query(
      `INSERT INTO contract_pay_periods (occupation_id, period_no, due_virtual, amount_cents, money_request_id, caused_by)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (occupation_id, period_no) DO NOTHING`,
      [contract.occupation_id, k, due, contract.wage_cents, request.id, ctx.causedBy],
    );
    stats.charged++;
  }
}

export async function runPayrollTick(ctx: TickContext, options: PayrollOptions = {}): Promise<PayrollStats> {
  const opts: Required<PayrollOptions> = {
    maxMissedInARow: options.maxMissedInARow ?? 2,
    maxNewChargesPerTick: options.maxNewChargesPerTick ?? 3,
  };
  const stats: PayrollStats = { contracts: 0, charged: 0, warned: 0, fired: 0, expiredOffers: 0, failed: 0 };
  const client = ctx.client;

  let contracts: Contract[];
  await client.query('SAVEPOINT lw_payroll_scan');
  try {
    stats.expiredOffers = await expireJobOffers(client, ctx.virtualTime, ctx.causedBy);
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
