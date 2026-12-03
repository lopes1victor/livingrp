// Contexto do LlmReplyComposer (ADR 0004 §6), lido só do lado do próprio NPC (percepção):
// quem ele é, a família que mora com ele, como ele conhece quem escreveu e as últimas trocas do
// par. Só leitura; nada aqui muda estado.
import type { PoolClient } from '../db.js';
import type { DialogueTurn, ReplyPersona, ReplySpeaker, Tone } from '../domain/agent/index.js';

/** Trocas anteriores do par lidas para a resposta (mensagem do contato + resposta do NPC). */
export const REPLY_DIALOGUE_TURNS = 4;
/** Janela do histórico em minutos VIRTUAIS. */
export const REPLY_DIALOGUE_WINDOW_MINUTES = 120;

type Role = 'head' | 'spouse' | 'child' | 'parent' | 'relative' | 'other';

/** Vínculo de `other` visto por quem tem o papel `self` no domicílio. */
export function familyRelation(self: Role, other: Role, otherSex: 'f' | 'm' | null): string {
  const f = otherSex === 'f';
  const couple = (self === 'head' && other === 'spouse') || (self === 'spouse' && other === 'head');
  if (couple) return f ? 'esposa' : 'marido';
  if (other === 'child' && (self === 'head' || self === 'spouse')) return f ? 'filha' : 'filho';
  if (self === 'child' && (other === 'head' || other === 'spouse')) return f ? 'mãe' : 'pai';
  if (other === 'parent') return f ? 'mãe' : 'pai';
  if (self === 'child' && other === 'child') return f ? 'irmã' : 'irmão';
  return 'parente';
}

function ageAt(birth: Date | null, now: Date): number | undefined {
  if (!birth) return undefined;
  let age = now.getUTCFullYear() - birth.getUTCFullYear();
  const m = now.getUTCMonth() - birth.getUTCMonth();
  if (m < 0 || (m === 0 && now.getUTCDate() < birth.getUTCDate())) age -= 1;
  return age >= 0 ? age : undefined;
}

interface TraitsJson {
  personality?: Record<string, number>;
  tags?: string[];
  values?: string[];
  likes?: string[];
  dislikes?: string[];
  speech_style?: string;
}

/** Big Five em palavras (só os traços marcados); nunca números no prompt. */
function personalityWords(p: Record<string, number> | undefined, sex: 'f' | 'm' | null): string[] {
  if (!p) return [];
  const out: string[] = [];
  const hi = (k: string) => (p[k] ?? 50) >= 65;
  const lo = (k: string) => (p[k] ?? 50) <= 35;
  // Adjetivo no gênero da pessoa (o terminado em -o vira -a no feminino).
  const g = (w: string) => (sex === 'f' ? w.replace(/o$/, 'a') : w);
  if (hi('extraversion')) out.push(g('comunicativo'));
  if (lo('extraversion')) out.push(g('reservado'));
  if (hi('agreeableness')) out.push('gentil');
  if (lo('agreeableness')) out.push(g('ríspido'));
  if (hi('conscientiousness')) out.push('responsável');
  if (lo('conscientiousness')) out.push(g('desleixado'));
  if (hi('neuroticism')) out.push(g('ansioso'));
  if (lo('neuroticism')) out.push('tranquila');
  if (hi('openness')) out.push(g('curioso'));
  return out;
}

export interface ReplyContextData {
  persona: ReplyPersona;
  speaker: ReplySpeaker;
  dialogue: DialogueTurn[];
}

export async function readReplyContext(
  client: PoolClient,
  args: { npcId: string; requesterId: string; decisionId: string; virtualTime: Date; label: string; tone?: Tone },
): Promise<ReplyContextData> {
  const { npcId, requesterId, virtualTime } = args;
  const { rows } = await client.query<{ first_name: string; last_name: string; birth_date: Date | null; sex: 'f' | 'm' | null; traits: TraitsJson | null }>(
    'SELECT first_name, last_name, birth_date, sex, traits FROM citizens WHERE id = $1',
    [npcId],
  );
  const npc = rows[0];
  if (!npc) throw new Error(`NPC ${npcId} não encontrado`);
  const t = npc.traits ?? {};

  const occ = await client.query<{ title: string; employer_citizen_id: string | null }>(
    `SELECT title, employer_citizen_id FROM occupations
      WHERE citizen_id = $1 AND valid_from <= $2 AND (valid_to IS NULL OR valid_to > $2)
      ORDER BY valid_from DESC LIMIT 1`,
    [npcId, virtualTime],
  );

  // Família que mora com o NPC agora (o próprio domicílio).
  const fam = await client.query<{ citizen_id: string; first_name: string; role: Role; self_role: Role; sex: 'f' | 'm' | null }>(
    `SELECT o.citizen_id, c.first_name, o.role, s.role AS self_role, c.sex
       FROM household_members s
       JOIN household_members o ON o.household_id = s.household_id AND o.citizen_id <> s.citizen_id AND o.left_at IS NULL
       JOIN citizens c ON c.id = o.citizen_id AND c.status = 'alive'
      WHERE s.citizen_id = $1 AND s.left_at IS NULL
      ORDER BY o.joined_at, c.first_name`,
    [npcId],
  );
  const family = fam.rows.map((r) => ({ id: r.citizen_id, relation: familyRelation(r.self_role, r.role, r.sex), name: r.first_name }));

  const persona: ReplyPersona = {
    name: npc.first_name,
    full_name: `${npc.first_name} ${npc.last_name}`.trim(),
    ...(ageAt(npc.birth_date, virtualTime) !== undefined ? { age: ageAt(npc.birth_date, virtualTime)! } : {}),
    ...(npc.sex ? { sex: npc.sex } : {}),
    ...(occ.rows[0] ? { occupation: occ.rows[0].title } : {}),
    traits: [...personalityWords(t.personality, npc.sex), ...(t.tags ?? [])],
    ...(t.values ? { values: t.values } : {}),
    ...(t.likes ? { likes: t.likes } : {}),
    ...(t.dislikes ? { dislikes: t.dislikes } : {}),
    ...(t.speech_style ? { speech_style: t.speech_style } : {}),
    family: family.map(({ relation, name }) => ({ relation, name })),
  };

  // Quem escreveu, do jeito que o NPC sabe: família da casa, patrão, alguém com quem já falou ou
  // desconhecido. Nunca pelo que o contato diz de si.
  const member = family.find((m) => m.id === requesterId);
  let speaker: ReplySpeaker;
  if (member) {
    speaker = { relation: 'family', family_relation: member.relation, name: member.name, label: args.label };
  } else if (occ.rows[0]?.employer_citizen_id === requesterId) {
    speaker = { relation: 'employer', label: args.label };
  } else {
    const rel = await client.query<{ interactions: number }>(
      'SELECT interactions FROM relationship_state WHERE subject_id = $1 AND object_id = $2',
      [npcId, requesterId],
    );
    const earlier = await client.query(
      `SELECT 1 FROM agent_decisions WHERE citizen_id = $1 AND requester_citizen_id = $2 AND id <> $3 AND virtual_time <= $4 LIMIT 1`,
      [npcId, requesterId, args.decisionId, virtualTime],
    );
    const known = (rel.rows[0]?.interactions ?? 0) > 1 || (earlier.rowCount ?? 0) > 0;
    speaker = { relation: known ? 'known' : 'stranger', label: args.label };
  }
  if (args.tone) speaker.tone = args.tone;

  return { persona, speaker, dialogue: await readPairDialogue(client, npcId, requesterId, args.decisionId, virtualTime) };
}

/**
 * Trocas anteriores DESTE NPC com ESTE contato, pelo tempo virtual, sem a decisão atual: texto da
 * mensagem de entrada e da resposta enfileirada de cada decisão, da mais antiga para a mais nova.
 * Mesma leitura do histórico do ContextAssembler do PR #83 (quando entrar, as duas se juntam).
 */
export async function readPairDialogue(client: PoolClient, npcId: string, requesterId: string, decisionId: string, virtualTime: Date): Promise<DialogueTurn[]> {
  const { rows } = await client.query<{ at: Date; inbound: string | null; reply: string | null }>(
    `SELECT d.virtual_time AS at, e.payload->>'text' AS inbound, c.payload->>'text' AS reply
       FROM agent_decisions d
       JOIN world_events e ON e.id = d.inbound_event_id
       LEFT JOIN bridge_commands c ON c.idempotency_key = 'decision:' || d.id::text || ':reply'
      WHERE d.citizen_id = $1 AND d.requester_citizen_id = $2 AND d.id <> $3
        AND d.virtual_time > $4::timestamptz - make_interval(mins => $5) AND d.virtual_time <= $4::timestamptz
      ORDER BY d.virtual_time DESC, d.created_at DESC, d.id DESC
      LIMIT $6`,
    [npcId, requesterId, decisionId, virtualTime, REPLY_DIALOGUE_WINDOW_MINUTES, REPLY_DIALOGUE_TURNS],
  );
  const turns: DialogueTurn[] = [];
  for (const r of rows.reverse()) {
    const at = r.at.toISOString();
    if (r.inbound) turns.push({ from: 'contact', text: r.inbound.slice(0, 300), at });
    if (r.reply) turns.push({ from: 'npc', text: r.reply.slice(0, 300), at });
  }
  return turns;
}
