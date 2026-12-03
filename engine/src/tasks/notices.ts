// Mensagens de andamento das tarefas (ADR 0004 §6): geradas a partir do ESTADO REAL da
// tarefa (chegou, não apareceu...), nunca por previsão. Só template; sem números inventados.
import { safeLabel } from '../domain/agent/reply/ImmersionGuard.js';
import type { NoticeKind } from './stateMachine.js';

export interface NoticeVars {
  requester_label: string;
  place_label?: string;
}

const TEXTS: Record<NoticeKind, (v: NoticeVars) => string> = {
  pickup_arrived: (v) =>
    v.place_label ? `Cheguei, ${v.requester_label}. Tô te esperando em ${v.place_label}.` : `Cheguei, ${v.requester_label}. Tô te esperando.`,
  // Chegou ao embarque fora de cena e o jogador não está por perto (uma vez por tarefa).
  pickup_waiting: (v) =>
    v.place_label ? `Cheguei em ${v.place_label}, ${v.requester_label}. Cadê você?` : `Cheguei, ${v.requester_label}. Cadê você?`,
  destination_arrived: (v) => (v.place_label ? `Chegamos em ${v.place_label}, ${v.requester_label}.` : `Chegamos, ${v.requester_label}.`),
  no_show: (v) => `Esperei, ${v.requester_label}, mas você não apareceu. Tô indo embora.`,
  stuck_failed: (v) => `Fiquei preso no trânsito, ${v.requester_label}. Não vou conseguir chegar, foi mal.`,
  delayed: (v) => `Peguei um trânsito aqui, ${v.requester_label}. Vou atrasar um pouco.`,
};

/** Rótulos do jogador passam pelo ImmersionGuard (ADR 0013 §3.3); o texto em si é template. */
export function noticeText(kind: NoticeKind, vars: NoticeVars): string {
  return TEXTS[kind]({
    requester_label: safeLabel(vars.requester_label, 'chefe'),
    ...(vars.place_label !== undefined ? { place_label: safeLabel(vars.place_label, 'aí') } : {}),
  });
}
