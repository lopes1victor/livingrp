// ContextAssembler (ADR 0004 §4.2 e §9.4): monta o AgentContext SÓ com o que o NPC sabe.
// Puro: recebe leitores fixados no NPC e devolve dados. Regras:
// - só memórias do próprio NPC (`citizen_id` conferido) e com fonte válida;
// - o solicitante aparece como o NPC o conhece (fatos dele), nunca com nome Qbox/citizenid;
// - limite de tokens: corta diálogo antigo, depois memórias de menor score; nunca corta
//   persona, estado nem a mensagem (truncada em 500 caracteres).
import type { AgentContext, MemorySnippet, TaskSummary } from '../context.js';
import { normalizeText } from '../parser/rules/normalize.js';
import { estimateTokens, hasValidSource, neutralize, sourceLabel } from './rules.js';
import type { DialogueReader, MemoryRecord, MemoryRetriever, SelfStateReader } from './types.js';

export interface ContextAssemblerConfig {
  /** LW_AGENT_CONTEXT_TOKENS (padrão 1500). */
  maxTokens: number;
  maxMessageChars: number;
  /** Quantas memórias ativas ler do NPC antes de selecionar. */
  candidateLimit: number;
  dialogueLimit: number;
}

export const DEFAULT_CONTEXT_CONFIG: ContextAssemblerConfig = {
  maxTokens: 1500,
  maxMessageChars: 500,
  candidateLimit: 200,
  dialogueLimit: 10,
};

export interface AssembleInput {
  requester_citizen_id: string;
  message: { text: string; received_at: string };
  now_virtual: string;
  /** Tarefas do próprio NPC (C3 fornece). */
  active_tasks?: TaskSummary[];
}

interface Candidate {
  rec: MemoryRecord;
  score: number;
  /** Fatos/compromissos sobre o solicitante e memórias importantes sobre ele: entram antes. */
  pinned: boolean;
  short: boolean;
}

const DAY_MS = 86_400_000;
/** Mesmo limite do CHECK memories_content_len (0011). */
const MAX_MEMORY_CHARS = 500;

export class ContextAssembler {
  constructor(
    private readonly memories: MemoryRetriever,
    private readonly self: SelfStateReader,
    private readonly dialogue: DialogueReader,
    private readonly cfg: ContextAssemblerConfig = DEFAULT_CONTEXT_CONFIG,
  ) {
    if (memories.citizenId !== self.citizenId || dialogue.citizenId !== self.citizenId) {
      throw new Error('ContextAssembler: leitores fixados em cidadãos diferentes');
    }
  }

  get citizenId(): string {
    return this.self.citizenId;
  }

  async assemble(input: AssembleInput): Promise<AgentContext> {
    const npcId = this.citizenId;
    const requesterRef = `citizen:${input.requester_citizen_id}`;
    const [self, about, recent, dialogue] = await Promise.all([
      this.self.read(input.now_virtual),
      // ADR §9.4: fatos do solicitante (até 8) e compromissos à parte, antes do corte por recência.
      this.memories.aboutRequester(requesterRef, 8),
      this.memories.active(this.cfg.candidateLimit),
      this.dialogue.recent(input.requester_citizen_id, this.cfg.dialogueLimit),
    ]);
    const seen = new Set<string>();
    const records = [...about, ...recent].filter((r) => (seen.has(r.id) ? false : (seen.add(r.id), true)));

    // Percepção: só o que é do NPC, com fonte e importância > 0. Defesa em profundidade:
    // um leitor que devolvesse memória alheia não contamina o contexto.
    const own = records.filter((r) => r.citizen_id === npcId && hasValidSource(r.source) && r.importance > 0);

    const facts = own.filter((r) => r.kind === 'fact' && r.subject_ref === requesterRef);
    // Texto vindo do jogador (nome salvo, relação, memórias, diálogo) é dado: sem delimitadores.
    const knownAs = neutralize(factValue(facts, 'contact_name') ?? 'contato desconhecido');
    const relationRaw = factValue(facts, 'relation');
    const relationship = relationRaw ? neutralize(relationRaw) : undefined;

    const msgTerms = terms(input.message.text);
    const now = Date.parse(input.now_virtual);
    const importantAboutRequester = new Set(
      own
        .filter((r) => r.subject_ref === requesterRef && r.importance >= 8 && r.kind !== 'fact')
        .sort((a, b) => b.importance - a.importance)
        .slice(0, 3)
        .map((r) => r.id),
    );
    const pinnedFacts = new Set(facts.slice(0, 8).map((r) => r.id));
    const candidates: Candidate[] = own.map((rec) => {
      const pinned = pinnedFacts.has(rec.id) || rec.kind === 'commitment' || importantAboutRequester.has(rec.id);
      const ageDays = Math.max(0, (now - Date.parse(rec.virtual_time)) / DAY_MS);
      const recency = Math.exp(-ageDays / 7);
      const relevance = overlap(msgTerms, terms(rec.content)) + (rec.subject_ref === requesterRef ? 0.5 : 0);
      const score = 0.5 * (rec.importance / 10) + 0.3 * recency + 0.2 * Math.min(1, relevance);
      return { rec, score, pinned, short: false };
    });
    // Fatos sobre OUTROS contatos não fixados disputam como qualquer memória.
    candidates.sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.score - a.score);

    const ctx: AgentContext = {
      npc: { citizen_id: npcId, display_name: self.display_name, persona: self.persona },
      now_virtual: input.now_virtual,
      self_state: {
        activity: self.activity,
        logical_place_label: neutralize(self.logical_place_label),
        on_shift: self.on_shift,
        ...(self.shift_ends_at ? { shift_ends_at: self.shift_ends_at } : {}),
        vehicle_ok: self.vehicle_ok,
      },
      // Rótulos de tarefa podem trazer texto do jogador (como o NPC chama o contato, lugar).
      active_tasks: (input.active_tasks ?? []).map((t) => ({
        ...t,
        ...(t.requester_label !== undefined ? { requester_label: neutralize(t.requester_label) } : {}),
        ...(t.place_label !== undefined ? { place_label: neutralize(t.place_label) } : {}),
      })),
      requester: { known_as: knownAs, ...(relationship ? { relationship } : {}) },
      memories: [],
      recent_dialogue: dialogue.map((t) => ({ ...t, text: neutralize(t.text) })),
      message: { text: input.message.text.slice(0, this.cfg.maxMessageChars), received_at: input.message.received_at },
    };

    let kept = [...candidates];
    const render = () => {
      ctx.memories = kept.map((c) => snippet(c, requesterRef));
    };
    render();
    // Corte: 1) diálogo mais antigo; 2) memória de menor score vira a versão curta (summary)
    // e, se ainda não couber, sai. Fixadas só saem depois de todas as outras.
    while (estimateTokens(JSON.stringify(ctx)) > this.cfg.maxTokens) {
      if (ctx.recent_dialogue.length > 0) {
        ctx.recent_dialogue.shift();
        continue;
      }
      const victimIdx = lastIndex(kept, (c) => !c.pinned) ?? (kept.length > 0 ? kept.length - 1 : undefined);
      if (victimIdx === undefined) break; // persona, estado e mensagem nunca são cortados
      const victim = kept[victimIdx]!;
      if (!victim.short && victim.rec.summary) victim.short = true;
      else kept = kept.filter((_, i) => i !== victimIdx);
      render();
    }
    return ctx;
  }
}

function factValue(facts: MemoryRecord[], predicate: string): string | undefined {
  return facts.find((f) => f.predicate === predicate)?.content;
}

function snippet(c: Candidate, requesterRef: string): MemorySnippet {
  const d = new Date(c.rec.virtual_time);
  const date = `${String(d.getUTCDate()).padStart(2, '0')}/${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
  const uncertain = c.rec.confidence < 1 ? ', incerto' : '';
  // Linha legada (anterior ao CHECK NOT VALID da 0011) pode passar de 500 caracteres: trunca.
  const body = neutralize(c.short && c.rec.summary ? c.rec.summary : c.rec.content).slice(0, MAX_MEMORY_CHARS);
  return { text: `[${sourceLabel(c.rec.source, requesterRef)}${uncertain}, ${date}] ${body}`, importance: c.rec.importance };
}

function terms(text: string): Set<string> {
  return new Set(normalizeText(text).split(/[^a-z0-9]+/).filter((w) => w.length >= 3));
}

function overlap(a: Set<string>, b: Set<string>): number {
  if (a.size === 0) return 0;
  let n = 0;
  for (const t of a) if (b.has(t)) n++;
  return n / a.size;
}

function lastIndex<T>(xs: T[], pred: (x: T) => boolean): number | undefined {
  for (let i = xs.length - 1; i >= 0; i--) if (pred(xs[i]!)) return i;
  return undefined;
}
