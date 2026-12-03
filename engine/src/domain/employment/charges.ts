import { enqueueCommand, type EnqueueInput } from '../../commands/outbox.js';
import type { PoolClient } from '../../db.js';
import {
  buildMoneyCommand,
  cancelMoneyRequest,
  ensureCitizenAccount,
  getMoneyRequest,
  linkMoneyRequestCommand,
  requestChargePlayer,
} from '../ledger/index.js';
import { PAY_PERIOD_MS, type Contract } from './types.js';

/**
 * Cobranças de salário (C5): um período do contrato vira um pedido `charge_player` no ledger
 * (chave `salary:<ocupação>:<n>`) e um comando money.charge_player (chave
 * `salary:<ocupação>:<n>:a<tentativa>`), registrados em contract_pay_periods.
 *
 * Regra do período parcial (encerramento no meio de um período): cobra-se pró-rata por DIA
 * COMPLETO trabalhado: valor × dias_completos ÷ dias_do_período, arredondado PARA BAIXO em
 * dólares inteiros (o Qbox só aceita múltiplos de 100 centavos). Contrato diário encerrado no
 * meio do dia não cobra o dia incompleto; semanal encerrado após 3 dias e 5 h cobra 3/7.
 */

export const DAY_MS = 86_400_000;

/** Como enfileirar o comando: o tick usa ctx.enqueueCommand (adiado); fora dele, direto. */
export type Enqueue = (input: EnqueueInput<'money.charge_player'>) => void | Promise<unknown>;

export function commandKey(occupationId: string, periodNo: number, attempt: number): string {
  return `salary:${occupationId}:${periodNo}:a${attempt}`;
}

/** Valor pró-rata do período parcial (centavos, múltiplo de 100; 0 se não houver dia completo). */
export function partialAmountCents(wageCents: number, period: Contract['pay_period'], elapsedMs: number): number {
  const days = PAY_PERIOD_MS[period] / DAY_MS;
  const fullDays = Math.min(days, Math.floor(elapsedMs / DAY_MS));
  return Math.floor((wageCents * fullDays) / days / 100) * 100;
}

export interface ChargeContext {
  causedBy: string;
  enqueue: Enqueue;
  npcName: string;
  employerCitizenid: string;
}

async function chargePeriod(
  client: PoolClient,
  contract: Contract,
  periodNo: number,
  amountCents: number,
  due: Date,
  partial: boolean,
  cx: ChargeContext,
): Promise<boolean> {
  const exists = await client.query('SELECT 1 FROM contract_pay_periods WHERE occupation_id = $1 AND period_no = $2', [
    contract.occupation_id,
    periodNo,
  ]);
  if (exists.rowCount) return false;
  const account = await ensureCitizenAccount(client, contract.npc_citizen_id);
  const unit = contract.pay_period === 'daily' ? 'dia' : 'semana';
  const { request, command } = await requestChargePlayer(client, {
    idempotency_key: `salary:${contract.occupation_id}:${periodNo}`,
    citizenid: cx.employerCitizenid,
    account: { account_id: account.id },
    amount_cents: amountCents,
    reason: `Salário de ${cx.npcName} (${unit} ${periodNo + 1}${partial ? ', proporcional' : ''})`,
    caused_by: cx.causedBy,
    virtual_time: due,
  });
  await client.query(
    `INSERT INTO contract_pay_periods (occupation_id, period_no, due_virtual, amount_cents, money_request_id, caused_by,
                                       partial, charge_attempts, last_charge_virtual)
     VALUES ($1, $2, $3, $4, $5, $6, $7, 1, $3)`,
    [contract.occupation_id, periodNo, due, amountCents, request.id, cx.causedBy, partial],
  );
  if (request.status === 'requested' && request.command_id === null) {
    await cx.enqueue({
      type: 'money.charge_player',
      payload: command.payload as EnqueueInput<'money.charge_player'>['payload'],
      causedBy: `money_request:${request.id}`,
      idempotencyKey: commandKey(contract.occupation_id, periodNo, 1),
    });
  }
  return true;
}

/**
 * Cobra os períodos COMPLETOS vencidos até `upTo` ainda não cobrados (no máximo `maxNew`)
 * e, com `includePartial`, o período parcial até `upTo` pró-rata (regra acima). Devolve
 * quantas cobranças criou. Idempotente por (ocupação, n).
 */
export async function chargeDuePeriods(
  client: PoolClient,
  contract: Contract,
  upTo: Date,
  cx: ChargeContext,
  opts: { includePartial: boolean; maxNew?: number },
): Promise<number> {
  const periodMs = PAY_PERIOD_MS[contract.pay_period];
  const startMs = contract.valid_from.getTime();
  const completed = Math.max(0, Math.floor((upTo.getTime() - startMs) / periodMs));
  const maxRow = await client.query<{ n: number | null }>('SELECT max(period_no) AS n FROM contract_pay_periods WHERE occupation_id = $1', [
    contract.occupation_id,
  ]);
  const next = (maxRow.rows[0]?.n ?? -1) + 1;
  const max = opts.maxNew ?? Number.POSITIVE_INFINITY;
  let created = 0;
  for (let k = next; k < completed && created < max; k++) {
    if (await chargePeriod(client, contract, k, contract.wage_cents, new Date(startMs + (k + 1) * periodMs), false, cx)) created++;
  }
  if (opts.includePartial && created < max && next <= completed) {
    const elapsed = upTo.getTime() - (startMs + completed * periodMs);
    const amount = partialAmountCents(contract.wage_cents, contract.pay_period, elapsed);
    if (amount > 0 && (await chargePeriod(client, contract, completed, amount, upTo, true, cx))) created++;
  }
  return created;
}

/** Lê nome do NPC e citizenid do empregador para os textos e o payload. */
export async function chargeContextFor(
  client: PoolClient,
  contract: Contract,
  causedBy: string,
  enqueue: Enqueue,
): Promise<ChargeContext> {
  const { rows } = await client.query<{ npc_name: string; employer_cid: string | null }>(
    `SELECT btrim(n.first_name || ' ' || n.last_name) AS npc_name, e.qbox_citizenid AS employer_cid
       FROM citizens n, citizens e WHERE n.id = $1 AND e.id = $2`,
    [contract.npc_citizen_id, contract.employer_citizen_id],
  );
  const r = rows[0];
  if (!r?.employer_cid) throw new Error(`empregador ${contract.employer_citizen_id} sem citizenid do Qbox`);
  return { causedBy, enqueue, npcName: r.npc_name, employerCitizenid: r.employer_cid };
}

/** Enqueue direto (fora de tick), na transação do chamador. */
export function directEnqueue(client: PoolClient): Enqueue {
  return (input) => enqueueCommand(client, input);
}

export interface ChargeMaintenanceOptions {
  /** Envios do money.charge_player por período (inclui o primeiro; padrão 3). */
  maxChargeAttempts: number;
  /** Espera mínima (ms virtuais) entre reenvios de um período (padrão 1 h = 1 tick lento). */
  retryIntervalMs: number;
  /** Cobrança sem resposta por tanto tempo após o vencimento vira falha (padrão 3 dias). */
  unpaidFailAfterMs: number;
}

export const DEFAULT_CHARGE_MAINTENANCE: ChargeMaintenanceOptions = {
  maxChargeAttempts: 3,
  retryIntervalMs: 3_600_000,
  unpaidFailAfterMs: 3 * DAY_MS,
};

export interface MaintenanceResult {
  linked: number;
  retried: number;
  timedOut: number;
}

/**
 * REGRA DE PRODUTO (jogador offline): cobrança que não chega ao jogador — a ponte devolve
 * player_offline, o B3 reentrega e desiste, e os reenvios daqui também — conta como FALTA DE
 * PAGAMENTO depois de 3 dias virtuais do vencimento (`unpaidFailAfterMs`). Com a regra de
 * demissão (2 períodos resolvidos seguidos com falha, payroll.ts), um contratante diário que
 * fique offline ~4 dias perde o motorista sem nunca ter recusado. O NPC avisa com um texto
 * próprio ("não consegui te cobrar"), diferente de "não caiu".
 *
 * Manutenção das cobranças ainda 'requested' (de qualquer contrato, aberto ou encerrado):
 * - liga ao pedido o comando enfileirado pelo tick anterior (o enqueue adiado não devolve id);
 * - pedido sem comando ligado nem pendente (ex.: jogador offline além das reentregas do B3)
 *   → novo envio, até `maxChargeAttempts`, com intervalo mínimo;
 * - sem resposta `unpaidFailAfterMs` depois do vencimento → cancela o pedido e o período conta
 *   como falha (falta de pagamento).
 */
export async function maintainOpenCharges(
  client: PoolClient,
  now: Date,
  causedBy: string,
  enqueue: Enqueue,
  opts: ChargeMaintenanceOptions = DEFAULT_CHARGE_MAINTENANCE,
): Promise<MaintenanceResult> {
  const out: MaintenanceResult = { linked: 0, retried: 0, timedOut: 0 };
  const { rows } = await client.query<{
    occupation_id: string;
    period_no: number;
    due_virtual: Date;
    money_request_id: string;
    charge_attempts: number;
    last_charge_virtual: Date | null;
  }>(
    `SELECT p.occupation_id, p.period_no, p.due_virtual, p.money_request_id, p.charge_attempts, p.last_charge_virtual
       FROM contract_pay_periods p JOIN money_requests mr ON mr.id = p.money_request_id
      WHERE p.status = 'requested' AND mr.status = 'requested'
      ORDER BY p.occupation_id, p.period_no
        FOR UPDATE OF p`,
  );
  for (const p of rows) {
    const request = await getMoneyRequest(client, { request_id: p.money_request_id });
    if (!request || request.status !== 'requested') continue;
    const key = commandKey(p.occupation_id, p.period_no, p.charge_attempts);
    const cmd = await client.query<{ id: string; status: string }>('SELECT id, status FROM bridge_commands WHERE idempotency_key = $1', [key]);
    const pending = cmd.rows[0]?.status === 'pending';
    if (request.command_id === null && cmd.rows[0] && pending) {
      await linkMoneyRequestCommand(client, request.id, cmd.rows[0].id);
      out.linked++;
      continue;
    }
    if (request.command_id !== null || pending) continue; // a ponte ainda vai responder
    if (now.getTime() - p.due_virtual.getTime() >= opts.unpaidFailAfterMs) {
      await cancelMoneyRequest(client, { request_id: request.id, caused_by: causedBy, note: 'salário sem resposta da ponte no prazo' });
      await client.query(`UPDATE contract_pay_periods SET status = 'failed' WHERE occupation_id = $1 AND period_no = $2`, [
        p.occupation_id,
        p.period_no,
      ]);
      out.timedOut++;
      continue;
    }
    const last = p.last_charge_virtual?.getTime() ?? 0;
    if (p.charge_attempts >= opts.maxChargeAttempts || now.getTime() - last < opts.retryIntervalMs) continue;
    const attempt = p.charge_attempts + 1;
    await enqueue({
      type: 'money.charge_player',
      // Mesmo payload (mesma idempotency_key do pedido): a ponte não cobra duas vezes.
      payload: buildMoneyCommand(request).payload as EnqueueInput<'money.charge_player'>['payload'],
      causedBy: `money_request:${request.id}`,
      idempotencyKey: commandKey(p.occupation_id, p.period_no, attempt),
    });
    await client.query(
      `UPDATE contract_pay_periods SET charge_attempts = $3, last_charge_virtual = $4 WHERE occupation_id = $1 AND period_no = $2`,
      [p.occupation_id, p.period_no, attempt, now],
    );
    out.retried++;
  }
  return out;
}
