// Planejador das falas de espera (VOZ-02). Escolhe a frase (registro pela relação, cumprimento no
// primeiro contato da conversa e pensamento nos turnos seguintes, nunca a mesma duas vezes seguidas
// para o mesmo NPC) e confere se o áudio dela já existe na voz do NPC. Sem áudio pronto a frase é
// PULADA, nunca esperada: a fala de espera existe para esconder a latência, não para criar mais.
//
// Estado só em memória (quem falou com quem e há quanto tempo, a última frase de cada NPC): é cosmético,
// e perdê-lo num reinício só repete um cumprimento. Nada vai para o banco (sem migração).
import { fillerKindFor, fillerRegisterFor, isFillerLabel, rankFillers, type FillerKind, type FillerRegister } from '../domain/agent/reply/filler.js';
import type { SpeechTone } from '../domain/agent/reply/speech.js';
import type { Tone } from '../domain/agent/social/tone.js';

/** Quem confere o áudio pronto (VoiceService.fillerAudios): pré-gerado ou cache, sem sintetizar o que demora. */
export interface FillerAudioProbe {
  /**
   * Para cada texto, na ordem: tem áudio pronto na voz do NPC? A voz é resolvida uma vez e os arquivos são
   * conferidos juntos. Com `fill`, a voz Piper sem o áudio do PRIMEIRO texto começa a gerá-lo em segundo plano
   * (no máximo uma geração por vez, para a próxima vez); o Kokoro nunca é gerado aqui.
   */
  fillerAudios(speaker: { citizen_id: string; name?: string | undefined }, texts: readonly string[], opts: { fill: boolean }): Promise<boolean[]>;
}

export interface FillerPlannerOptions {
  /** Silêncio que encerra a conversa: depois dele, a próxima mensagem é primeiro contato de novo. */
  conversationGapMs: number;
  now?: () => number;
  /** Teto das tabelas em memória (as mais antigas saem). */
  maxTracked?: number;
}

export interface FillerPlanInput {
  npcId: string;
  npcName?: string | undefined;
  /** Chave de quem fala com o NPC (o citizenid do Qbox da mensagem). */
  playerKey: string;
  /** Rótulo que o NPC dá a quem fala ('governador', 'governadora', 'chefe', 'amigo'). */
  label?: string | undefined;
  tone?: Tone | undefined;
  /** Serve o governador em exercício (registro de serviço). */
  served?: boolean | undefined;
  /** Temperamento da segurança (calmo, tenso, brincalhao), quando é ela. */
  temper?: string | undefined;
  /** O que o jogador disse: agradecimento e despedida só recebem um reconhecimento. */
  text?: string | undefined;
  civicRole?: string | undefined;
  /** Semente da escolha (o id do evento): mesma semente, mesma frase. */
  seed: string;
}

export interface FillerPlan {
  text: string;
  /** Tom da fala (o ped faz o gesto): cumprimento ou neutro. */
  tone: SpeechTone;
  kind: FillerKind;
  register: FillerRegister;
  line_id: string;
}

export type FillerSkip = 'no_audio' | 'no_candidate';

export class FillerPlanner {
  private readonly lastLine = new Map<string, string>();
  private readonly lastTalk = new Map<string, number>();
  private readonly now: () => number;
  private readonly maxTracked: number;

  constructor(
    private readonly probe: FillerAudioProbe,
    private readonly opts: FillerPlannerOptions,
  ) {
    this.now = opts.now ?? Date.now;
    this.maxTracked = opts.maxTracked ?? 2000;
  }

  /** Primeiro contato da conversa: o par (NPC, jogador) não falou nos últimos `conversationGapMs`. */
  isFirstContact(npcId: string, playerKey: string): boolean {
    const at = this.lastTalk.get(`${npcId}|${playerKey}`);
    return at === undefined || this.now() - at > this.opts.conversationGapMs;
  }

  /**
   * A fala de espera deste turno, ou null (sem frase ou sem áudio pronto). Sempre marca o turno na
   * conversa, mesmo sem fala: o cumprimento é só do primeiro contato.
   */
  async plan(input: FillerPlanInput): Promise<{ plan: FillerPlan } | { skip: FillerSkip }> {
    const kind: FillerKind = fillerKindFor(input.text ?? '', this.isFirstContact(input.npcId, input.playerKey));
    this.touch(input.npcId, input.playerKey);
    const register = fillerRegisterFor({ tone: input.tone, served: input.served, civicRole: input.civicRole });
    const label = isFillerLabel(input.label) ? input.label : undefined;
    const lastId = this.lastLine.get(input.npcId);
    const ranked = rankFillers({ register, kind, label, lastId, temper: input.temper, seed: input.seed });
    if (ranked.length === 0) return { skip: 'no_candidate' };
    const speaker = { citizen_id: input.npcId, ...(input.npcName ? { name: input.npcName } : {}) };
    // A primeira da ordem determinística cujo áudio já existe. Só a primeira pede a geração em segundo plano
    // (o probe decide se gera), para o banco ir enchendo sem rajada.
    const ready = await this.probe.fillerAudios(speaker, ranked.map((r) => r.text), { fill: true }).catch(() => [] as boolean[]);
    const i = ready.findIndex(Boolean);
    if (i >= 0) {
      const pick = ranked[i]!;
      this.remember(this.lastLine, input.npcId, pick.line.id);
      return { plan: { text: pick.text, tone: kind === 'greeting' ? 'saudacao' : 'neutro', kind, register, line_id: pick.line.id } };
    }
    return { skip: 'no_audio' };
  }

  private touch(npcId: string, playerKey: string): void {
    this.remember(this.lastTalk, `${npcId}|${playerKey}`, this.now());
  }

  private remember<V>(map: Map<string, V>, key: string, value: V): void {
    map.delete(key);
    map.set(key, value);
    while (map.size > this.maxTracked) map.delete(map.keys().next().value as string);
  }
}
