// Regras puras de percepção (PLAN §5.5; ADR 0004 §3.3, §4.2, §9.4).

/** Vocabulário de `source` (mesmo CHECK da migração 0011). Fora dele = sem fonte. */
// 'economy:<domicílio>:<semana>': memórias do fechamento semanal da economia (ADR 0008 §6.2, 0023).
export const SOURCE_RE = /^(?:(?:conversation|witnessed|told_by|rumor|public|economy)(?::\S.*)?|self_summary)$/;

export function hasValidSource(source: string): boolean {
  return SOURCE_RE.test(source);
}

/**
 * Texto que veio do jogador (memórias, nome salvo, relação, diálogo) é DADO: troca `<`/`>` por
 * aspas angulares para nunca formar os delimitadores do prompt (`<contexto_da_pessoa>`,
 * `<mensagem_do_contato>`) nem marcação. Também achata quebras de linha.
 */
export function neutralize(text: string): string {
  return text.replace(/</g, '‹').replace(/>/g, '›').replace(/[\r\n]+/g, ' ');
}

/** Rótulo curto da fonte, para o modelo/template não tratar boato como certeza. */
export function sourceLabel(source: string, requesterRef?: string): string {
  const [type, ref] = source.split(/:(.*)/s);
  switch (type) {
    case 'conversation':
      return 'conversa';
    case 'witnessed':
      return 'vi';
    case 'told_by':
      return requesterRef && `citizen:${ref}` === requesterRef ? 'contado por ele' : 'contado por outra pessoa';
    case 'rumor':
      return 'boato';
    case 'public':
      return 'público';
    default:
      return 'resumo meu';
  }
}

export interface PlaceView {
  id: string;
  code: string;
  name: string;
  kind: string;
}

/**
 * Residência é privada: o NPC só "enxerga" o nome se for a casa dele ou se tiver memória com
 * fonte sobre aquele lugar (`subject_ref = 'place:<code>'`). Os demais tipos são públicos.
 */
export function visiblePlaceLabel(
  place: PlaceView | null,
  opts: { ownHomePlaceId: string | null; knownPlaceCodes: ReadonlySet<string> },
): string {
  if (!place) return 'em deslocamento';
  if (place.kind !== 'residence') return place.name;
  if (place.id === opts.ownHomePlaceId) return 'em casa';
  if (opts.knownPlaceCodes.has(place.code)) return place.name;
  return 'uma residência';
}

/** Estimativa local barata (ADR §4.2): ceil(chars / 3.5). */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 3.5);
}
