// Contexto do LlmReplyComposer (ADR 0004 §6), lido só do lado do próprio NPC (percepção):
// quem ele é, a família que mora com ele, como ele conhece quem escreveu e as últimas trocas do
// par. Só leitura; nada aqui muda estado.
import type { PoolClient } from '../db.js';
import { dutyCard, type DialogueTurn, type ReplyPersona, type ReplySpeaker, type ReplyVoice, type Tone } from '../domain/agent/index.js';
import { servedPrincipal, type ServedPrincipal } from '../domain/government/principal.js';
import { readRecentDialogue } from './ContextAssembler.js';

type Role = 'head' | 'spouse' | 'child' | 'parent' | 'relative' | 'other';

/**
 * Vínculo de `other` visto por quem tem o papel `self` no domicílio. `parent` é pai/mãe do chefe:
 * para o chefe é pai/mãe, para o cônjuge é sogro/sogra e para o filho é avô/avó.
 */
export function familyRelation(self: Role, other: Role, otherSex: 'f' | 'm' | null): string {
  const w = (m: string, f: string) => (otherSex === 'f' ? f : m);
  const parents = new Set<Role>(['head', 'spouse']);
  if (parents.has(self) && parents.has(other)) return w('marido', 'esposa');
  if (parents.has(self) && other === 'child') return w('filho', 'filha');
  if (self === 'head' && other === 'parent') return w('pai', 'mãe');
  if (self === 'spouse' && other === 'parent') return w('sogro', 'sogra');
  if (self === 'child' && parents.has(other)) return w('pai', 'mãe');
  if (self === 'child' && other === 'child') return w('irmão', 'irmã');
  if (self === 'child' && other === 'parent') return w('avô', 'avó');
  if (self === 'parent' && other === 'head') return w('filho', 'filha');
  if (self === 'parent' && other === 'spouse') return w('genro', 'nora');
  if (self === 'parent' && other === 'child') return w('neto', 'neta');
  if (self === 'parent' && other === 'parent') return w('marido', 'esposa');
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
  if (lo('neuroticism')) out.push(g('tranquilo'));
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
  args: { npcId: string; requesterId: string; decisionId: string; virtualTime: Date; label: string; tone?: Tone; voice?: ReplyVoice },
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
  const family = fam.rows.map((r) => ({ id: r.citizen_id, relation: familyRelation(r.self_role, r.role, r.sex), name: r.first_name, sex: r.sex }));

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
    // Task E: a equipe de segurança fala pelo cartão da função (gravado na decisão).
    ...(args.voice ? { duty: dutyCard(args.voice, npc.sex) } : {}),
  };

  // Quem escreveu, do jeito que o NPC sabe: família da casa, patrão, o governador que ele serve,
  // alguém com quem já falou ou desconhecido. Nunca pelo que o contato diz de si.
  const member = family.find((m) => m.id === requesterId);
  let speaker: ReplySpeaker;
  let principal: ServedPrincipal | null = null;
  if (args.voice?.principal) {
    // Task E: o segurança reconhece o governador que protege (decidido pela delegação, não pelo texto).
    const who = await client.query<{ sex: 'f' | 'm' | null }>('SELECT sex FROM citizens WHERE id = $1', [requesterId]);
    const sex = who.rows[0]?.sex;
    speaker = { relation: 'principal', label: args.label, ...(sex ? { sex } : {}) };
  } else if (member) {
    speaker = { relation: 'family', family_relation: member.relation, name: member.name, label: args.label, ...(member.sex ? { sex: member.sex } : {}) };
  } else if (occ.rows[0]?.employer_citizen_id === requesterId) {
    // Patrão: a pessoa sabe quem é (concordância pelo sexo do cadastro, se houver).
    const boss = await client.query<{ sex: 'f' | 'm' | null }>('SELECT sex FROM citizens WHERE id = $1', [requesterId]);
    const sex = boss.rows[0]?.sex;
    speaker = { relation: 'employer', label: args.label, ...(sex ? { sex } : {}) };
  } else if ((principal = await servedPrincipal(client, npcId, requesterId))) {
    // Equipe do governo (gov_staff, secretário, vice): o Estado paga, mas a pessoa sabe que quem
    // escreveu é o governador em exercício a quem ela serve (titular do mandato ativo, lido agora).
    speaker = { relation: 'governor', label: principal.label, ...(principal.sex ? { sex: principal.sex } : {}) };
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

  // Mesma leitura do contexto do parser (#83), sem a própria decisão.
  return { persona, speaker, dialogue: await readRecentDialogue(client, npcId, requesterId, virtualTime, { excludeDecisionId: args.decisionId }) };
}
