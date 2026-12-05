// Cargo público da pessoa (ADR 0011), lido pelo motor para o turno do agente: o que ela é na
// política (deputado da base ou não, secretário, vice, equipe pessoal do governador, cidadão comum),
// como ela chama o próprio cargo (contexto do parser e do compositor) e se quem fala é o governador
// em exercício. Só leitura; fatos públicos (mandatos, partidos) e do próprio NPC (ocupação, equipe).
import type { PoolClient } from '../db.js';
import type { CivicSelf, Tone } from '../domain/agent/index.js';

type Db = Pick<PoolClient, 'query'>;

export interface CivicRead {
  civic: CivicSelf;
  /** Cargo ou ocupação em pt-BR, no gênero do cadastro e em minúsculas no começo. */
  title?: string;
  /** Quem fala é o titular do mandato ativo de governador. */
  requesterIsGovernor: boolean;
  /** Código do cargo do mandato ativo (state.secretary.health...), se houver. */
  office?: string;
}

const STAFF_TITLE: Record<string, string> = {
  motorista: 'motorista do governador',
  seguranca: 'segurança do governador',
  chefe_seguranca: 'chefe da segurança do governador',
};

/** Título do cargo no gênero do cadastro: "Secretário estadual de Saúde" → "Secretária estadual de Saúde". */
export function genderedTitle(title: string, sex: 'f' | 'm' | null | undefined): string {
  const t = title.trim();
  if (sex !== 'f') return t;
  return t
    .replace(/^Secretário\b/, 'Secretária')
    .replace(/^Deputado\b/, 'Deputada')
    .replace(/^Vice-governador\b/, 'Vice-governadora')
    .replace(/^Governador\b/, 'Governadora')
    .replace(/^Prefeito\b/, 'Prefeita');
}

/** Título no gênero do cadastro e com minúscula no começo ("secretária estadual de Saúde"). */
export function titleFor(title: string, sex: 'f' | 'm' | null | undefined): string {
  const t = genderedTitle(title, sex);
  return t.length > 0 ? t[0]!.toLowerCase() + t.slice(1) : t;
}

/** Faixa de como a pessoa está com quem fala (para a regra do pedido político). */
export function regardOf(t: Tone): NonNullable<CivicSelf['regard']> {
  if (t.affection === 'hostile' || t.trust === 'distrust' || t.anger === 'furious' || t.grudge === 'bitter') return 'bad';
  if (t.affection === 'warm' || t.affection === 'close') return 'good';
  return 'neutral';
}

/**
 * Lê o cargo do NPC no instante `at`. Mandato ativo primeiro (deputado, secretário, vice...), depois a
 * equipe pessoal do governador (gov_staff vigente), depois a ocupação (cidadão comum). `tone`, se
 * dado, vira a faixa `regard`.
 */
export async function readCivic(client: Db, npcId: string, requesterId: string, at: Date, tone?: Tone): Promise<CivicRead> {
  const { rows } = await client.query<{
    kind: CivicSelf['role'] | null;
    office: string | null;
    title: string | null;
    party: string | null;
    staff: string | null;
    occupation: string | null;
    sex: 'f' | 'm' | null;
    gov_id: string | null;
    gov_party: string | null;
  }>(
    `WITH gov AS (
       SELECT holder_citizen_id AS id, party_code AS party FROM mandates
        WHERE office_code = 'state.governor' AND status = 'active' ORDER BY started_virtual DESC NULLS LAST LIMIT 1),
     office AS (
       SELECT o.kind, o.code, o.title, m.party_code AS party FROM mandates m JOIN offices o ON o.code = m.office_code
        WHERE m.holder_citizen_id = $1 AND m.status = 'active'
        ORDER BY array_position(ARRAY['governor','vice_governor','secretary','deputy','mayor'], o.kind) LIMIT 1)
     SELECT (SELECT kind FROM office) AS kind, (SELECT code FROM office) AS office, (SELECT title FROM office) AS title, (SELECT party FROM office) AS party,
            (SELECT role FROM gov_staff WHERE citizen_id = $1 AND valid_to IS NULL LIMIT 1) AS staff,
            (SELECT title FROM occupations WHERE citizen_id = $1 AND valid_from <= $2 AND (valid_to IS NULL OR valid_to > $2)
              ORDER BY valid_from DESC LIMIT 1) AS occupation,
            (SELECT sex FROM citizens WHERE id = $1) AS sex,
            (SELECT id FROM gov) AS gov_id, (SELECT party FROM gov) AS gov_party`,
    [npcId, at],
  );
  const r = rows[0];
  const requesterIsGovernor = Boolean(r?.gov_id && r.gov_id === requesterId);
  const regard = tone ? { regard: regardOf(tone) } : {};
  if (r?.kind) {
    const civic: CivicSelf = {
      role: r.kind,
      ...(r.kind === 'deputy' ? { bloc: r.party && r.gov_party && r.party === r.gov_party ? ('base' as const) : ('outside' as const) } : {}),
      ...regard,
    };
    return { civic, ...(r.title ? { title: titleFor(r.title, r.sex) } : {}), ...(r.office ? { office: r.office } : {}), requesterIsGovernor };
  }
  if (r?.staff) return { civic: { role: 'staff', ...regard }, title: STAFF_TITLE[r.staff] ?? 'equipe do governador', requesterIsGovernor };
  return { civic: { role: 'civil', ...regard }, ...(r?.occupation ? { title: titleFor(r.occupation, r.sex) } : {}), requesterIsGovernor };
}
