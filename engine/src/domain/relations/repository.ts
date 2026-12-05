// Livro dos pares e carma no banco (ADR 0010 §4.3, §4.6, §3.4, §7.1).
//
// Ordem global de travas (§8.3): cidadãos (FOR UPDATE, por id) → pares (relationship_state, por
// (subject_id, object_id)) → compromissos (por id) → tarefas/região/domicílio/contas → relógio.
// Toda escrita no par exige o CIDADÃO SUJEITO já travado pelo chamador: assim as escritas dos
// pares de um mesmo sujeito são serializadas (inclusive a poda forçada, que trava outro par do
// mesmo sujeito) e nenhuma transação que segura contas do ledger trava um par.
import { withTransaction, type Pool, type PoolClient } from '../../db.js';
import { toneOf, type Tone } from '../agent/social/tone.js';
import { rulesHash, type RelConfig, type RelRules } from './config.js';
import { AXES, decay, foldEntry, restAxes, toPoints, applyDelta, type Axes, type FoldState, type LedgerEntry } from './math.js';
import { effectiveTemperament, sameTemperament, temperamentHash, type Temperament } from './temperament.js';

const RULES_LOCK_CLASS = 4200;
const DAY_MS = 86_400_000;

// ---------------------------------------------------------------------------------------------
// Versões das regras
// ---------------------------------------------------------------------------------------------

/**
 * Versão das regras do replay para a configuração atual (cria na primeira vez).
 *
 * Chamar ANTES de travar qualquer par na transação: a trava consultiva só é tomada por quem cria
 * uma versão nova (rara; o boot já cria a do processo, veja warmRulesVersion), e quem espera por
 * ela ainda não segura par nenhum. Sem cache em memória: uma versão criada numa transação que
 * depois volta atrás não pode ficar lembrada, e a leitura é uma busca por índice único.
 */
export async function ensureRulesVersion(client: PoolClient, rules: RelRules): Promise<number> {
  const hash = rulesHash(rules);
  const find = async () =>
    (await client.query<{ version: number }>('SELECT version FROM rel_rules_versions WHERE config_hash = $1', [hash])).rows[0]?.version;
  const found = await find();
  if (found !== undefined) return found;
  await client.query('SELECT pg_advisory_xact_lock($1, 0)', [RULES_LOCK_CLASS]);
  const again = await find();
  if (again !== undefined) return again;
  const { rows } = await client.query<{ version: number }>(
    `INSERT INTO rel_rules_versions (version, config_hash, config)
     SELECT coalesce(max(version), 0) + 1, $1, $2 FROM rel_rules_versions RETURNING version`,
    [hash, JSON.stringify(rules)],
  );
  return rows[0]!.version;
}

/** Boot: cria (numa transação própria, já confirmada) a versão das regras do processo. */
export async function warmRulesVersion(pool: Pool, rules: RelRules): Promise<number> {
  return withTransaction(pool, (client) => ensureRulesVersion(client, rules));
}

/** Regras de uma versão; `memo` vale só para uma chamada (um replay). */
async function rulesOf(client: PoolClient, version: number, memo: Map<number, RelRules>): Promise<RelRules> {
  const hit = memo.get(version);
  if (hit) return hit;
  const { rows } = await client.query<{ config: RelRules }>('SELECT config FROM rel_rules_versions WHERE version = $1', [version]);
  if (!rows[0]) throw new Error(`rel_rules_versions sem a versão ${version}`);
  memo.set(version, rows[0].config);
  return rows[0].config;
}

// ---------------------------------------------------------------------------------------------
// Travas
// ---------------------------------------------------------------------------------------------

/** Trava cidadãos em ordem de id (passo 2 da ordem global). */
export async function lockCitizens(client: PoolClient, ids: readonly string[]): Promise<void> {
  const sorted = [...new Set(ids)].sort();
  if (sorted.length === 0) return;
  await client.query('SELECT id FROM citizens WHERE id = ANY($1::uuid[]) ORDER BY id FOR UPDATE', [sorted]);
}

/** Temperamento efetivo do sujeito agora (override sobre a derivação). */
export async function currentTemperament(client: PoolClient, citizenId: string, version: number): Promise<Temperament> {
  const { rows } = await client.query<{ traits: unknown }>('SELECT traits FROM citizens WHERE id = $1', [citizenId]);
  return effectiveTemperament(citizenId, version, rows[0]?.traits ?? null);
}

interface StateRow {
  affection: number;
  trust: number;
  anger: number;
  grudge: number;
  temperament: Temperament | null;
  as_of_virtual: Date | null;
  last_seq: string | null;
  interactions: number;
}

export interface PairState {
  axes: Axes;
  t0: number;
  temp: Temperament;
  /** O par já tem alguma entrada no livro (para a 1ª entrada gravar os traços em params). */
  hasEntries: boolean;
  interactions: number;
}

/** Trava a linha do par (criada vazia se não existir) e devolve o estado atual (§4.3). */
async function lockPair(client: PoolClient, s: string, o: string, cfg: RelConfig): Promise<PairState> {
  await client.query('INSERT INTO relationship_state (subject_id, object_id) VALUES ($1, $2) ON CONFLICT DO NOTHING', [s, o]);
  const { rows } = await client.query<StateRow>(
    `SELECT affection, trust, anger, grudge, temperament, as_of_virtual, last_seq, interactions
       FROM relationship_state WHERE subject_id = $1 AND object_id = $2 FOR UPDATE`,
    [s, o],
  );
  const r = rows[0]!;
  if (r.last_seq !== null && r.temperament && r.as_of_virtual) {
    return {
      axes: { affection: r.affection, trust: r.trust, anger: r.anger, grudge: r.grudge },
      t0: r.as_of_virtual.getTime(),
      temp: r.temperament,
      hasEntries: true,
      interactions: r.interactions,
    };
  }
  // Sem cache: par novo, ou podado (o estado recomeça do resíduo da última 'prune').
  const rebuilt = await rebuildPair(client, s, o);
  if (rebuilt) return { axes: rebuilt.axes, t0: rebuilt.t0, temp: rebuilt.temp, hasEntries: true, interactions: 0 };
  const temp = await currentTemperament(client, s, cfg.rules.temperamentVersion);
  return { axes: restAxes(temp), t0: 0, temp, hasEntries: false, interactions: 0 };
}

// ---------------------------------------------------------------------------------------------
// Escrita
// ---------------------------------------------------------------------------------------------

export type EntrySource = 'speech' | 'economy' | 'task' | 'commitment' | 'politics';

export interface WriteEntryInput {
  subject: string;
  object: string;
  kind: string;
  source: EntrySource;
  idempotencyKey: string;
  causedBy: string;
  /** Instante virtual do evento (o par aplica em max(t0, t), §4.2). */
  at: Date;
  /** Delta já multiplicado, calculado sobre o estado esfriado até o instante da entrada. */
  delta: (current: Axes, temp: Temperament) => Axes;
  /** Versão das regras já obtida NESTA transação (evita a releitura; o efeito é o mesmo). */
  rulesVersion?: number;
}

export interface WriteEntryResult {
  created: boolean;
  seq?: number;
  axes: Axes;
}

/**
 * Grava uma entrada do par (§4.3): trava o par, esfria até t_aplic, soma o delta, grava a entrada
 * e o cache na mesma transação. Idempotente pela chave. O cidadão sujeito JÁ deve estar travado.
 */
export async function writeEntry(client: PoolClient, cfg: RelConfig, input: WriteEntryInput): Promise<WriteEntryResult> {
  // Versão das regras ANTES da trava do par (a trava consultiva nunca espera segurando um par).
  const version = input.rulesVersion ?? (await ensureRulesVersion(client, cfg.rules));
  const st = await lockPair(client, input.subject, input.object, cfg);
  const t = Math.max(st.t0, input.at.getTime());
  const cooled = st.hasEntries ? decay(st.axes, st.temp, cfg.rules, st.t0, t) : st.axes;
  const d = input.delta(cooled, st.temp);
  const next = applyDelta(cooled, d);
  const params = st.hasEntries ? null : { temperament: st.temp, hash: temperamentHash(st.temp) };
  const ins = await client.query<{ seq: string }>(
    `INSERT INTO relationship_entries (idempotency_key, subject_id, object_id, kind, source, d_affection, d_trust, d_anger, d_grudge,
                                       params, applied_virtual, caused_by, rules_version)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
     ON CONFLICT (idempotency_key) DO NOTHING RETURNING seq`,
    [input.idempotencyKey, input.subject, input.object, input.kind, input.source, d.affection, d.trust, d.anger, d.grudge,
      params ? JSON.stringify(params) : null, new Date(t), input.causedBy, version],
  );
  // Chave repetida: o INSERT não grava e o cache não muda (o par já estava travado acima).
  if (!ins.rows[0]) return { created: false, axes: st.axes };
  const seq = Number(ins.rows[0].seq);
  await client.query(
    `UPDATE relationship_state SET affection = $3, trust = $4, anger = $5, grudge = $6, temperament = $7, as_of_virtual = $8,
            last_seq = $9, interactions = interactions + 1, last_interaction_virtual = $8
      WHERE subject_id = $1 AND object_id = $2`,
    [input.subject, input.object, next.affection, next.trust, next.anger, next.grudge, JSON.stringify(st.temp), new Date(t), seq],
  );
  if (!st.hasEntries) await enforcePairCap(client, cfg, input.subject, input.object, new Date(t), version);
  return { created: true, seq, axes: next };
}

// ---------------------------------------------------------------------------------------------
// Leitura, replay e tom
// ---------------------------------------------------------------------------------------------

interface EntryRow {
  seq: string;
  kind: string;
  d_affection: number;
  d_trust: number;
  d_anger: number;
  d_grudge: number;
  params: LedgerEntry['params'];
  applied_virtual: Date;
  rules_version: number;
}

/** Replay do par (§4.3): dobra as entradas desde a última 'prune', com as regras de cada uma. */
export async function rebuildPair(client: PoolClient, s: string, o: string): Promise<FoldState | null> {
  const { rows } = await client.query<EntryRow>(
    `SELECT seq, kind, d_affection, d_trust, d_anger, d_grudge, params, applied_virtual, rules_version
       FROM relationship_entries
      WHERE subject_id = $1 AND object_id = $2
        AND seq >= coalesce((SELECT max(seq) FROM relationship_entries WHERE subject_id = $1 AND object_id = $2 AND kind = 'prune'), 0)
      ORDER BY seq`,
    [s, o],
  );
  let state: FoldState | null = null;
  const memo = new Map<number, RelRules>();
  for (const r of rows) {
    state = foldEntry(state, {
      seq: Number(r.seq),
      kind: r.kind,
      d: { affection: r.d_affection, trust: r.d_trust, anger: r.d_anger, grudge: r.d_grudge },
      params: r.params,
      applied_virtual_ms: r.applied_virtual.getTime(),
      rules: await rulesOf(client, r.rules_version, memo),
    });
  }
  return state;
}

/** Valores do par esfriados até `at` (ler não grava nada). Sem par: o repouso do sujeito. */
export async function readPair(client: PoolClient, cfg: RelConfig, s: string, o: string, at: Date): Promise<{ axes: Axes; exists: boolean }> {
  const { rows } = await client.query<StateRow>(
    `SELECT affection, trust, anger, grudge, temperament, as_of_virtual, last_seq, interactions
       FROM relationship_state WHERE subject_id = $1 AND object_id = $2`,
    [s, o],
  );
  const r = rows[0];
  if (r && r.last_seq !== null && r.temperament && r.as_of_virtual) {
    const axes = { affection: r.affection, trust: r.trust, anger: r.anger, grudge: r.grudge };
    const t0 = r.as_of_virtual.getTime();
    return { axes: decay(axes, r.temperament, cfg.rules, t0, Math.max(t0, at.getTime())), exists: true };
  }
  const rebuilt = await rebuildPair(client, s, o);
  if (rebuilt) return { axes: decay(rebuilt.axes, rebuilt.temp, cfg.rules, rebuilt.t0, Math.max(rebuilt.t0, at.getTime())), exists: true };
  return { axes: restAxes(await currentTemperament(client, s, cfg.rules.temperamentVersion)), exists: false };
}

/** Faixas do NPC sobre o outro (§8.2). */
export async function readTone(client: PoolClient, cfg: RelConfig, s: string, o: string, at: Date): Promise<Tone> {
  return toneOf(toPoints((await readPair(client, cfg, s, o, at)).axes));
}

// ---------------------------------------------------------------------------------------------
// Poda (§4.6)
// ---------------------------------------------------------------------------------------------

/**
 * Poda um par: grava a entrada 'prune' com o resíduo (retomado se o par voltar a interagir) e
 * apaga a linha do cache. O par e o cidadão sujeito JÁ devem estar travados.
 */
async function prunePair(client: PoolClient, cfg: RelConfig, s: string, o: string, at: Date, forced: boolean, version: number): Promise<boolean> {
  const st = await lockPair(client, s, o, cfg);
  if (!st.hasEntries) {
    await client.query('DELETE FROM relationship_state WHERE subject_id = $1 AND object_id = $2 AND last_seq IS NULL', [s, o]);
    return false;
  }
  const t = Math.max(st.t0, at.getTime());
  const residue = decay(st.axes, st.temp, cfg.rules, st.t0, t);
  const last = (await client.query<{ seq: string }>('SELECT max(seq) AS seq FROM relationship_entries WHERE subject_id = $1 AND object_id = $2', [s, o])).rows[0]!.seq;
  const ins = await client.query(
    `INSERT INTO relationship_entries (idempotency_key, subject_id, object_id, kind, source, params, applied_virtual, caused_by, rules_version)
     VALUES ($1, $2, $3, 'prune', 'prune', $4, $5, $6, $7) ON CONFLICT (idempotency_key) DO NOTHING`,
    [`prune:${s}:${o}:${last}`, s, o, JSON.stringify({ temperament: st.temp, residue, forced }), new Date(t), `prune:${s}:${o}`, version],
  );
  await client.query('DELETE FROM relationship_state WHERE subject_id = $1 AND object_id = $2', [s, o]);
  return (ins.rowCount ?? 0) > 0;
}

/** Há compromisso aberto entre os dois (em qualquer direção)? */
async function hasOpenCommitment(client: PoolClient, s: string, o: string): Promise<boolean> {
  const { rowCount } = await client.query(
    `SELECT 1 FROM commitments WHERE status = 'open'
        AND ((creditor_ref = $1 AND debtor_ref = $2) OR (creditor_ref = $2 AND debtor_ref = $1)) LIMIT 1`,
    [`citizen:${s}`, `citizen:${o}`],
  );
  return (rowCount ?? 0) > 0;
}

/**
 * Teto de pares por sujeito: acima dele, poda primeiro o par mais "apagado" (menor
 * max|v − repouso|, sem compromisso aberto; empate pela interação mais antiga e pelo object_id).
 */
async function enforcePairCap(client: PoolClient, cfg: RelConfig, s: string, keep: string, at: Date, version: number): Promise<void> {
  const { rows } = await client.query<{ n: string }>('SELECT count(*) AS n FROM relationship_state WHERE subject_id = $1 AND last_seq IS NOT NULL', [s]);
  if (Number(rows[0]!.n) <= cfg.maxPairsPerSubject) return;
  const cands = await client.query<StateRow & { object_id: string; last_interaction_virtual: Date | null }>(
    `SELECT object_id, affection, trust, anger, grudge, temperament, as_of_virtual, last_seq, interactions, last_interaction_virtual
       FROM relationship_state WHERE subject_id = $1 AND object_id <> $2 AND last_seq IS NOT NULL`,
    [s, keep],
  );
  const scored: Array<{ object_id: string; score: number; last: number }> = [];
  for (const c of cands.rows) {
    if (!c.temperament || !c.as_of_virtual) continue;
    if (await hasOpenCommitment(client, s, c.object_id)) continue;
    const t0 = c.as_of_virtual.getTime();
    const v = decay({ affection: c.affection, trust: c.trust, anger: c.anger, grudge: c.grudge }, c.temperament, cfg.rules, t0, Math.max(t0, at.getTime()));
    const rest = restAxes(c.temperament);
    scored.push({ object_id: c.object_id, score: Math.max(...AXES.map((a) => Math.abs(v[a] - rest[a]))), last: c.last_interaction_virtual?.getTime() ?? 0 });
  }
  scored.sort((a, b) => a.score - b.score || a.last - b.last || (a.object_id < b.object_id ? -1 : 1));
  const victim = scored[0];
  if (victim) await prunePair(client, cfg, s, victim.object_id, at, true, version);
}

/**
 * Poda normal de um sujeito (job fora do tick): pares com os quatro eixos a menos de
 * LW_REL_PRUNE_EPSILON do repouso, sem compromisso aberto e sem interação há
 * LW_REL_PRUNE_AFTER_D dias virtuais. Trava o cidadão e depois os pares em ordem. Teto de 50.
 */
export async function pruneSubject(client: PoolClient, cfg: RelConfig, s: string, at: Date, max = 50): Promise<number> {
  await lockCitizens(client, [s]);
  const version = await ensureRulesVersion(client, cfg.rules);
  const cutoff = new Date(at.getTime() - cfg.pruneAfterD * DAY_MS);
  const { rows } = await client.query<{ object_id: string }>(
    `SELECT object_id FROM relationship_state
      WHERE subject_id = $1 AND last_seq IS NOT NULL AND last_interaction_virtual < $2
      ORDER BY object_id LIMIT $3`,
    [s, cutoff, max],
  );
  let pruned = 0;
  for (const { object_id } of rows) {
    const st = await lockPair(client, s, object_id, cfg);
    if (!st.hasEntries) continue;
    const v = decay(st.axes, st.temp, cfg.rules, st.t0, Math.max(st.t0, at.getTime()));
    const rest = restAxes(st.temp);
    const faint = AXES.every((a) => Math.abs(v[a] - rest[a]) < cfg.pruneEpsilon * 1000);
    if (!faint || (await hasOpenCommitment(client, s, object_id))) continue;
    if (await prunePair(client, cfg, s, object_id, at, false, version)) pruned++;
  }
  return pruned;
}

// ---------------------------------------------------------------------------------------------
// Override do temperamento com 'rebase' (§3.4)
// ---------------------------------------------------------------------------------------------

/**
 * Grava o override de temperamento (causa `seed:` ou `admin:`). Se o NPC já tem pares, grava uma
 * entrada 'rebase' em cada um: esfria até `at` com os traços antigos e troca os traços dali para
 * frente. Ordem: cidadão → pares (por object_id) → citizens.traits.
 */
export async function setTemperamentOverride(
  client: PoolClient,
  cfg: RelConfig,
  citizenId: string,
  override: Partial<Omit<Temperament, 'v'>>,
  causedBy: string,
  at: Date,
): Promise<{ rebased: number }> {
  if (!/^(?:seed|admin):\S/.test(causedBy)) throw new Error('override de temperamento só por causa seed: ou admin:');
  await lockCitizens(client, [citizenId]);
  const { rows: c } = await client.query<{ traits: Record<string, unknown> | null }>('SELECT traits FROM citizens WHERE id = $1', [citizenId]);
  const traits = { ...(c[0]?.traits ?? {}), temperament: { v: cfg.rules.temperamentVersion, ...override } };
  const next = effectiveTemperament(citizenId, cfg.rules.temperamentVersion, traits);
  const version = await ensureRulesVersion(client, cfg.rules);
  const pairs = await client.query<{ object_id: string }>(
    'SELECT object_id FROM relationship_state WHERE subject_id = $1 AND last_seq IS NOT NULL ORDER BY object_id',
    [citizenId],
  );
  let rebased = 0;
  for (const { object_id } of pairs.rows) {
    const st = await lockPair(client, citizenId, object_id, cfg);
    if (!st.hasEntries || sameTemperament(st.temp, next)) continue;
    const t = Math.max(st.t0, at.getTime());
    const cooled = decay(st.axes, st.temp, cfg.rules, st.t0, t);
    const ins = await client.query<{ seq: string }>(
      `INSERT INTO relationship_entries (idempotency_key, subject_id, object_id, kind, source, params, applied_virtual, caused_by, rules_version)
       VALUES ($1, $2, $3, 'rebase', 'rebase', $4, $5, $6, $7) ON CONFLICT (idempotency_key) DO NOTHING RETURNING seq`,
      [`rebase:${citizenId}:${object_id}:${temperamentHash(next)}:${causedBy}`, citizenId, object_id,
        JSON.stringify({ temperament: next, hash: temperamentHash(next) }), new Date(t), causedBy, version],
    );
    if (!ins.rows[0]) continue;
    await client.query(
      `UPDATE relationship_state SET affection = $3, trust = $4, anger = $5, grudge = $6, temperament = $7, as_of_virtual = $8, last_seq = $9
        WHERE subject_id = $1 AND object_id = $2`,
      [citizenId, object_id, cooled.affection, cooled.trust, cooled.anger, cooled.grudge, JSON.stringify(next), new Date(t), Number(ins.rows[0].seq)],
    );
    rebased++;
  }
  await client.query(`UPDATE citizens SET traits = $2 WHERE id = $1`, [citizenId, JSON.stringify(traits)]);
  return { rebased };
}

// ---------------------------------------------------------------------------------------------
// Conferência (drift)
// ---------------------------------------------------------------------------------------------

/** Compara o replay de uma amostra de pares com o cache. Devolve quantos divergiram. */
export async function checkDrift(client: PoolClient, sample = 50): Promise<{ checked: number; drift: number }> {
  const { rows } = await client.query<StateRow & { subject_id: string; object_id: string }>(
    `SELECT subject_id, object_id, affection, trust, anger, grudge, temperament, as_of_virtual, last_seq, interactions
       FROM relationship_state WHERE last_seq IS NOT NULL ORDER BY random() LIMIT $1`,
    [sample],
  );
  let drift = 0;
  for (const r of rows) {
    const rebuilt = await rebuildPair(client, r.subject_id, r.object_id);
    const cache = { affection: r.affection, trust: r.trust, anger: r.anger, grudge: r.grudge };
    const same =
      rebuilt !== null &&
      AXES.every((a) => rebuilt.axes[a] === cache[a]) &&
      rebuilt.t0 === r.as_of_virtual?.getTime() &&
      r.temperament !== null &&
      sameTemperament(rebuilt.temp, r.temperament);
    if (!same) drift++;
  }
  return { checked: rows.length, drift };
}

// ---------------------------------------------------------------------------------------------
// Carma (§7.1): só escrita aqui; a leitura fica em karma.ts (leitores restritos, REL-27).
// ---------------------------------------------------------------------------------------------

export async function writeKarma(
  client: PoolClient,
  cfg: RelConfig,
  input: { actor: string; kind: string; weight: number; idempotencyKey: string; causedBy: string; at: Date; rulesVersion?: number },
): Promise<boolean> {
  if (input.weight === 0) return false;
  const version = input.rulesVersion ?? (await ensureRulesVersion(client, cfg.rules));
  const r = await client.query(
    `INSERT INTO karma_entries (idempotency_key, actor_id, kind, weight, caused_by, virtual_time, rules_version)
     VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT (idempotency_key) DO NOTHING`,
    [input.idempotencyKey, input.actor, input.kind, input.weight, input.causedBy, input.at, version],
  );
  return (r.rowCount ?? 0) > 0;
}
