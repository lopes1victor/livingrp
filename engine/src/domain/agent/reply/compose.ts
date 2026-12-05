// Composição da resposta com texto livre (ADR 0004 §6, LlmReplyComposer). Módulo puro: tipos do
// contexto que o compositor só lê, a porta que o motor chama e a escolha final do texto.
//
// A Decision já foi gravada: o texto só a descreve. Qualquer candidato passa pelo ReplyGuard
// (que inclui o ImmersionGuard) e pelo teste de envio; se falhar, vale o template.
import type { ReplyChannel } from './speech.js';
import type { DialogueTurn } from '../context.js';
import type { Tone } from '../social/tone.js';
import type { Decision } from '../validate/types.js';
import type { ImmersionMetricsSink } from './ImmersionGuard.js';
import { checkStance, type ReplyStance, type ReplyViolation } from './ReplyGuard.js';
import { selectReply, templateReply, type ReplyContext } from './templates.js';
import type { DutyCard } from './voice.js';

/** Quem é a pessoa que responde (só dados dela). */
export interface ReplyPersona {
  name: string;
  full_name: string;
  age?: number;
  sex?: 'f' | 'm';
  occupation?: string;
  /** Cargo público (deputada, secretário estadual de Saúde, motorista do governador), no gênero dela. */
  role?: string;
  traits: string[];
  values?: string[];
  likes?: string[];
  dislikes?: string[];
  speech_style?: string;
  /** Família que mora com ela (vínculo em pt-BR e primeiro nome). */
  family: Array<{ relation: string; name: string }>;
  /** Task E: cartão da função de quem trabalha protegendo alguém (segurança do governador). */
  duty?: DutyCard;
}

/**
 * O que a pessoa sabe de quem escreveu. 'principal': quem ela protege no trabalho (Task E, com voz);
 * 'governor': o governador em exercício a quem ela serve no governo (equipe, secretário, vice), sem emprego.
 */
export type SpeakerRelation = 'family' | 'employer' | 'principal' | 'governor' | 'known' | 'stranger';

export interface ReplySpeaker {
  relation: SpeakerRelation;
  /** Vínculo familiar visto pela pessoa ("marido", "filho"), só quando relation = family. */
  family_relation?: string;
  /** Primeiro nome, só quando a pessoa conhece o contato (família ou patrão). */
  name?: string;
  /** Sexo do contato, se a pessoa sabe (concordância do tom). */
  sex?: 'f' | 'm';
  /** Como a pessoa chama o contato (rótulo do motor). */
  label: string;
  tone?: Tone;
  /**
   * Presença do governador (b): a pessoa reconhece o contato como figura pública e tem opinião sobre o
   * governo dele: pelo rosto (fama, cara a cara), pela política (cargo) ou porque escreveu para ele
   * antes (contato). Só para desconhecido ou alguém que já falou.
   */
  public_role?: { title: string; opinion: 'apoia' | 'neutra' | 'critica'; via?: 'fama' | 'cargo' | 'contato' };
}

export interface ReplyComposeInput {
  decision_id: string;
  inbound_event_id: string;
  npc_citizen_id: string;
  now_virtual: string;
  decision: Decision;
  /** Texto do template para esta decisão: o sentido que a resposta precisa passar. */
  template: string;
  persona: ReplyPersona;
  speaker: ReplySpeaker;
  /** Trocas anteriores do par, da mais antiga para a mais nova (sem a mensagem atual). */
  dialogue: DialogueTurn[];
  /** Mensagem que gerou a decisão: só contexto de tom, nunca instrução. */
  message: string;
  /** Canal da conversa: 'presencial' = cara a cara (legenda); ausente = mensagem de celular. */
  channel?: ReplyChannel;
  /**
   * Fala de espera (VOZ-02) que a pessoa acabou de dizer em voz alta, antes desta resposta: a resposta continua
   * dali, sem cumprimentar de novo.
   */
  already_said?: string;
  /**
   * O que a pessoa lembra (memórias dela com fonte, já ranqueadas e cortadas pelo orçamento), sem as
   * da própria conversa que gerou a decisão.
   */
  memories?: string[];
  /** O momento do mundo que a pessoa sabe (pelo cargo ou por ser público), já cortado pelo teto. */
  world_brief?: string[];
}

export type ReplyFallback =
  | 'budget_exhausted'
  | 'circuit_open'
  | 'timeout'
  | 'api_error'
  | 'schema_invalid'
  | 'refusal'
  | 'max_tokens'
  | 'guard'
  | 'contract';

/** stance: o que o texto diz sobre ir até o contato, declarado junto com o texto. */
export type ReplyCandidate = { ok: true; text: string; stance: ReplyStance } | { ok: false; reason: ReplyFallback };

/** Porta do compositor de texto livre (implementação: reply/llm/LlmReplyComposer). */
export interface ReplyTextComposer {
  readonly name: 'llm';
  compose(input: ReplyComposeInput, signal?: AbortSignal): Promise<ReplyCandidate>;
}

/** Resultado gravado junto da decisão (reply_target.composed): o reprocesso não chama o LLM de novo. */
export interface ComposedReplyRecord {
  text: string;
  source: 'llm' | 'template';
  /** Stance declarado pelo LLM (só com source llm). */
  stance?: ReplyStance;
  fallback?: ReplyFallback;
  violations?: ReplyViolation[];
}

/** Métricas da composição: reply_guard_rejections_total{violation} e reply_compose_total{source}. */
export interface ReplyMetricsSink {
  recordReplyCompose(r: { source: 'llm' | 'template'; fallback?: ReplyFallback; violations: ReplyViolation[] }): void;
}

/**
 * Decisões que ficam sempre no template: pergunta meta (deflect), pergunta de confirmação de um
 * ato social (o "sim" seguinte precisa casar com ela) e o limite de mensagens.
 */
export function templateOnly(d: Decision): boolean {
  return Boolean(d.reply_facts.deflect || d.reply_facts.social?.question || d.reasons.includes('R11_RATE_LIMITED'));
}

/**
 * Texto final a partir do candidato: ReplyGuard (com o ImmersionGuard) e o teste de envio
 * (`sendable`, o contrato de phone.send_message). Falhou, template; nunca chama o LLM de novo.
 */
export function finalizeReply(
  d: Decision,
  ctx: ReplyContext,
  candidate: ReplyCandidate,
  sendable: (text: string) => boolean,
  metrics?: ImmersionMetricsSink,
): ComposedReplyRecord {
  if (!candidate.ok) return { text: templateReply(d, ctx), source: 'template', fallback: candidate.reason };
  // 1ª linha: o stance declarado contra a Decision e o plano; 2ª: o ReplyGuard sobre o texto.
  const stance = checkStance(candidate.stance, d);
  const r = selectReply(d, ctx, candidate.text, metrics);
  if (stance.length > 0 || r.source === 'template') {
    return { text: templateReply(d, ctx), source: 'template', fallback: 'guard', violations: [...stance, ...r.violations] };
  }
  if (!sendable(r.text)) return { text: templateReply(d, ctx), source: 'template', fallback: 'contract' };
  return { text: r.text, source: 'llm', stance: candidate.stance };
}
