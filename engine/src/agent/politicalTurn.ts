// Pedido político no turno do agente (motor): o que pesa para a pessoa (lido na transação), a entrada
// da IA que escolhe entre as opções da regra e o efeito da opção escolhida no mundo.
//
// Efeitos (a regra decide; a IA só escolheu dentro do conjunto válido):
//  - deputado que se compromete a obstruir, segurar ou apoiar: compromisso `vote` (ADR 0010 §6) pela
//    mesma função S do lobby, cobrado na votação;
//  - secretário ou vice que se compromete, ou que condiciona: memória `commitment` da própria pessoa
//    (o que ela prometeu, e a quem), que volta ao contexto dela nos próximos turnos;
//  - quem se compromete, encaminha ou condiciona leva o assunto à bancada: até 5 deputados da base
//    ficam sabendo (memória `told_by` da pessoa), e isso chega ao contexto deles quando o governador
//    falar com eles;
//  - pedir algo em troca e recusar: só a memória da decisão (gravada com as outras do turno).
import type { PoolClient } from '../db.js';
import {
  choosePoliticalOption,
  politicalDecisionWords,
  politicalOptionMeaning,
  politicalOptions,
  politicalRequestWords,
  type CivicSelf,
  type Decision,
  type PoliticalChoice,
  type PoliticalChoiceInput,
  type ResolvedIntent,
} from '../domain/agent/index.js';
import { writeMemory } from '../domain/memory/index.js';
import type { RelConfig } from '../domain/relations/config.js';
import type { PoliticsPort } from '../domain/relations/politics.js';
import { readPoliticalStance } from './interest.js';

/** Quantos deputados da base a pessoa avisa quando leva o assunto à bancada. */
export const BANCADA_MAX = 5;

const VOTE_POSITION = { obstruct: 'no', delay: 'no', support: 'yes' } as const;

/**
 * Junta a cada POLITICAL_REQUEST resolvido o que pesa para a pessoa e a escolha da IA (se houver). Só
 * leitura; roda na transação da decisão (a regra confere a escolha contra o conjunto lido aqui).
 */
export async function withPoliticalStance(
  client: PoolClient,
  resolved: ResolvedIntent[],
  a: { npcId: string; civic: CivicSelf; at: Date; relCfg: RelConfig; politics?: PoliticsPort | undefined; choice?: PoliticalChoice | undefined },
): Promise<ResolvedIntent[]> {
  const out: ResolvedIntent[] = [];
  for (const ri of resolved) {
    if (ri.intent.kind !== 'POLITICAL_REQUEST') {
      out.push(ri);
      continue;
    }
    const stance = await readPoliticalStance(client, { npcId: a.npcId, civic: a.civic, action: ri.intent.action, bill: ri.bill, at: a.at, relCfg: a.relCfg, politics: a.politics });
    out.push({ ...ri, political: { stance, ...(a.choice ? { choice: a.choice } : {}) } });
  }
  return out;
}

const REGARD_PT = { good: 'boa', neutral: 'neutra', bad: 'ruim' } as const;

/**
 * Entrada da IA que escolhe, ou null quando não há o que escolher (fora do alcance, uma opção só).
 * O pedido em palavras vem do mesmo texto que a memória e o compositor usam.
 */
export function choiceInput(
  ri: ResolvedIntent,
  civic: CivicSelf,
  governor: boolean,
  base: Omit<PoliticalChoiceInput, 'request' | 'relation' | 'options' | 'interest'>,
): PoliticalChoiceInput | null {
  if (ri.intent.kind !== 'POLITICAL_REQUEST') return null;
  const stance = ri.political?.stance;
  const setup = politicalOptions(ri.intent.action, civic, stance, governor, ri.bill);
  if (setup.options.length < 2) return null;
  const request = politicalRequestWords({
    action: ri.intent.action,
    answer: 'forwarded',
    role: civic.role,
    ...(ri.bill ? { bill_number: ri.bill.number, bill_title: ri.bill.title } : ri.intent.bill?.theme ? { bill_theme: ri.intent.bill.theme } : {}),
  });
  return {
    ...base,
    request,
    relation: REGARD_PT[civic.regard ?? 'neutral'],
    ...(stance?.interest_why ? { interest: stance.interest_why } : {}),
    options: setup.options.map((id) => ({ id, meaning: politicalOptionMeaning(id, civic.role, { counterpart: stance?.counterpart, why: setup.why }) })),
  };
}

/** A opção que a regra escolheria sem a IA (para o log e para os testes). */
export function ruleChoice(ri: ResolvedIntent, civic: CivicSelf, governor: boolean): string | null {
  if (ri.intent.kind !== 'POLITICAL_REQUEST') return null;
  const setup = politicalOptions(ri.intent.action, civic, ri.political?.stance, governor, ri.bill);
  return choosePoliticalOption(setup, ri.intent.action, civic, ri.political?.stance)?.option ?? null;
}

export interface PoliticalEffectArgs {
  decision: Decision;
  decisionId: string;
  eventId: string;
  npcId: string;
  /** Como a pessoa se chama e o cargo dela (para o aviso aos deputados). */
  npcName: string;
  npcTitle?: string | undefined;
  requesterId: string;
  label: string;
  at: Date;
  relCfg: RelConfig;
  politics?: PoliticsPort | undefined;
}

/** O efeito da opção escolhida (ver o cabeçalho). Idempotente pela causa `decision:<id>`. */
export async function applyPoliticalEffects(client: PoolClient, a: PoliticalEffectArgs): Promise<{ vote_commitments: number; told: number }> {
  const pol = a.decision.reply_facts.political;
  const result = { vote_commitments: 0, told: 0 };
  if (!pol?.option || pol.option === 'refuse' || pol.option === 'ask_return') return result;
  const causedBy = `decision:${a.decisionId}`;
  const vt = a.at.toISOString();
  const position = pol.action in VOTE_POSITION ? VOTE_POSITION[pol.action as keyof typeof VOTE_POSITION] : undefined;

  // Deputado: o voto prometido vira compromisso pela mesma conta do lobby.
  if (pol.option === 'commit' && pol.role === 'deputy' && position && pol.bill_number !== undefined && a.politics && a.relCfg.enabled) {
    for (const n of [pol.bill_number, ...(pol.more_bills ?? []).map((b) => b.number)]) {
      const out = await a.politics.lobby(client, {
        deputyId: a.npcId,
        speakerId: a.requesterId,
        speakerLabel: a.label,
        bill_ref: String(n),
        position,
        key: `msg:${a.eventId}:political:${n}`,
        causedBy,
        eventId: a.eventId,
        at: a.at,
      });
      if (out === 'accepted') result.vote_commitments += 1;
    }
  }

  // O que a pessoa prometeu (ou condicionou) fica com ela como compromisso, quando não há compromisso cobrável.
  if ((pol.option === 'commit' || pol.option === 'condition') && result.vote_commitments === 0) {
    await writeMemory(client, {
      citizen_id: a.npcId,
      kind: 'commitment',
      content: politicalDecisionWords(pol, a.label),
      source: `conversation:${a.eventId}`,
      importance: 7,
      subject_ref: `citizen:${a.requesterId}`,
      predicate: 'commitment',
      caused_by: causedBy,
      virtual_time: vt,
    });
  }

  // Levar à bancada: secretário e vice avisam deputados da base (mesmo partido do governador).
  if (pol.role === 'secretary' || pol.role === 'vice_governor') {
    const { rows } = await client.query<{ id: string }>(
      `SELECT m.holder_citizen_id AS id
         FROM mandates m JOIN offices o ON o.code = m.office_code JOIN citizens c ON c.id = m.holder_citizen_id
        WHERE o.kind = 'deputy' AND m.status = 'active' AND c.kind = 'npc' AND c.status = 'alive' AND m.holder_citizen_id <> $1
          AND m.party_code = (SELECT party_code FROM mandates WHERE office_code = 'state.governor' AND status = 'active' LIMIT 1)
        ORDER BY m.holder_citizen_id LIMIT $2`,
      [a.npcId, BANCADA_MAX],
    );
    const who = a.npcTitle ? `${a.npcName}, ${a.npcTitle},` : a.npcName;
    const what = politicalRequestWords(pol);
    const ask =
      pol.option === 'commit'
        ? ' e pediu o apoio da bancada da base'
        : pol.option === 'condition'
          ? `, desde que venha ${pol.counterpart ?? 'uma contrapartida'}`
          : '';
    for (const r of rows) {
      await writeMemory(client, {
        citizen_id: r.id,
        kind: 'episodic',
        content: `${who} avisou que o governador quer ${what}${ask}.`,
        source: `told_by:${a.npcId}`,
        importance: 4,
        subject_ref: `citizen:${a.requesterId}`,
        caused_by: causedBy,
        virtual_time: vt,
      });
      result.told += 1;
    }
  }
  return result;
}
