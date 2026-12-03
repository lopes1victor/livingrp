import { isKnownDetail, KNOWN_DETAIL_CODES } from '../http/admin/privacy.js';
import type { FailureReason } from '../tasks/stateMachine.js';

/**
 * Códigos que podem aparecer em LOG e em /v1/admin/metrics (mesma política do painel, #38):
 * só a lista fechada. `detail` da ponte vem de fora e pode trazer texto com cara de código
 * (`fulano_tal:x`); o que não for conhecido vira 'other'.
 */

// Record<FailureReason, true>: o compilador acusa motivo de falha novo sem decisão aqui.
const TASK_FAILURES: Record<FailureReason, true> = {
  timeout: true,
  stuck: true,
  vehicle_destroyed: true,
  ped_dead: true,
  npc_unavailable: true,
  player_unreachable: true,
  player_no_show: true,
  materialize_failed: true,
  command_deadline: true,
  command_failed: true,
  bridge_rejected: true,
  not_delivered: true,
  predecessor_failed: true,
  requester_cancel: true,
  contract_ended: true,
  bridge_restart: true,
  no_logical_position: true,
  interrupted_by_confront: true,
};

/** Códigos base aceitos nas métricas (detail da ponte/motor + motivos de falha de tarefa). */
export const METRIC_CODES: readonly string[] = [...new Set([...KNOWN_DETAIL_CODES, ...Object.keys(TASK_FAILURES)])].sort();

/** detail para log: código conhecido (com sufixos conhecidos) passa; o resto vira 'other'. */
export function safeDetail(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  return isKnownDetail(value) ? value : 'other';
}

/** Motivo de falha de tarefa para log/métrica. */
export function safeFailureReason(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string' && Object.hasOwn(TASK_FAILURES, value)) return value;
  return safeDetail(value);
}

/**
 * Expressão SQL do código base (antes do primeiro ':') restrito à lista fechada; o resto vira
 * 'other' e NULL continua NULL. A lista é constante do código (validada aqui), não entrada.
 */
export function sqlKnownCode(expr: string): string {
  for (const c of METRIC_CODES) if (!/^[a-z0-9_]+$/.test(c)) throw new Error(`código inválido: ${c}`);
  const list = `ARRAY[${METRIC_CODES.map((c) => `'${c}'`).join(',')}]::text[]`;
  return `CASE WHEN ${expr} IS NULL THEN NULL
               WHEN split_part(${expr}, ':', 1) = ANY(${list}) THEN split_part(${expr}, ':', 1)
               ELSE 'other' END`;
}
