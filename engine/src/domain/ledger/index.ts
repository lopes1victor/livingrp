/**
 * Ledger de dupla entrada e conciliação com o Qbox (F1-11).
 *
 * Invariantes (garantidos no banco pelas migrações 0001/0004, e checados antes no serviço):
 * - toda transação soma zero, tem ≥ 2 lançamentos e uma só moeda ('USD');
 * - ledger só de acréscimo (correção = estorno);
 * - idempotency_key única: reenvio com o mesmo conteúdo devolve a transação
 *   existente sem inserir nada; conteúdo diferente → IdempotencyConflictError;
 * - contas de cidadão/residência/empresa nunca ficam negativas (considerando
 *   reservas de pay_player pendentes); só 'ext:qbox', 'sys:world' (e governo)
 *   podem ser negativas — são as únicas fontes de dinheiro, explícitas e auditáveis;
 * - saldo é sempre derivado dos lançamentos (não há coluna de saldo);
 * - contas restritas: postTransaction recusa 'ext:qbox', 'sys:world' e chaves
 *   'money_request:'. 'ext:qbox' só via applyBridgeMoneyResult (ponte) ou
 *   resolveUncertainMoneyRequest (admin); 'sys:world' só via issueFromWorld
 *   (caused_by seed:/tick:/admin:) e sinkToWorld. O banco repete as regras no COMMIT.
 *
 * Estados de money_requests (alinhados a classifyResult da outbox do B1):
 *   ok → confirmed · failed/rejected → failed (final; retry só com NOVA chave)
 *   failed+uncertain → uncertain (reserva mantida; resolveUncertainMoneyRequest)
 *   rejected player_offline → retryable (continua requested; reenfileirar com a MESMA chave)
 *   pedido sem comando ligado → cancelMoneyRequest libera a reserva.
 *
 * Como plugar (B1 — outbox de comandos / C5 — salário e contratação):
 *
 *   // 1) Na mesma transação SQL em que a regra de negócio decide cobrar/pagar:
 *   const { request, command } = await requestChargePlayer(client, {
 *     idempotency_key: `hire:${contractId}:fee`, citizenid, account: { account_id: npcAccount.id },
 *     amount_cents, reason: 'Corrida', caused_by: `task:${taskId}`, virtual_time,
 *   });
 *   const cmd = await enqueueCommand(client, { ...command, caused_by: `money_request:${request.id}` }); // B1
 *   await linkMoneyRequestCommand(client, request.id, cmd.id);
 *
 *   // 2) Quando a ponte reportar POST /v1/bridge/commands/{id}/result de um comando
 *   //    money.*, na mesma transação que grava o resultado em bridge_commands:
 *   await applyBridgeMoneyResult(client, {
 *     idempotency_key: cmd.payload.idempotency_key, command_id: cmd.id,
 *     status, detail, data, virtual_time,
 *   });
 *   //    MoneyResultConflictError → 409. outcome 'retryable' → enfileirar de novo o mesmo
 *   //    `command` (mesma idempotency_key) e linkMoneyRequestCommand com o novo id.
 *   //    outcome 'uncertain' → alertar admin; resolveUncertainMoneyRequest(..., caused_by 'admin:<quem>').
 *
 *   // Emissão (seed do Carlos): issueFromWorld(pool, { caused_by: 'seed:carlos', account, amount_cents, ... })
 *   // Movimentos internos do motor (ex.: salário NPC→NPC):
 *   await postTransaction(pool, { idempotency_key: `salary:${occupationId}:${period}`, ...,
 *     entries: [{ account_id: employer, amount_cents: -s }, { account_id: worker, amount_cents: s }] });
 *
 * Todas as funções aceitam um Pool (abrem a própria transação) ou um PoolClient com
 * transação já aberta pelo chamador (ver db.ts).
 */
export * from './accounts.js';
export { inTransaction, toCents, type Db } from './db.js';
export * from './errors.js';
export {
  getBalance,
  issueFromWorld,
  sinkToWorld,
  getGlobalSum,
  getStatement,
  getTransaction,
  getTransactionByKey,
  postTransaction,
  type Balance,
  type LedgerEntry,
  type LedgerTransaction,
  type PostTransactionResult,
  type StatementLine,
} from './ledger.js';
export * from './money-requests.js';
export * from './reconciliation.js';
export * from './schemas.js';
