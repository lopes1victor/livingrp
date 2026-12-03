// Reputação conhecida (ADR 0010 §7.2): o que um observador SABE de um ator, na escala única
// −100..100. Nunca lê o carma (REL-27): só o par observador → ator e as memórias do observador
// com peso moral (o que ele viu, ouviu ou leu). Um estranho sem memória nem par lê 0.
//
// M = clamp(escala × Σ moral_weight × confidence × 2^(−Δ/h), −100, 100), só das memórias cujo
//     caused_by NÃO produziu entrada no par observador → ator (sem contagem dupla).
// P = (trust + affection) / 2 do par, esfriado até t.
// sem par: M; com par: clamp(peso × P + (1 − peso) × M).
// Os consumidores leem a FAIXA (`hated` | `bad` | `neutral` | `good` | `admired`), nunca o número.
import type { PoolClient } from '../../db.js';
import type { RelConfig } from './config.js';
import { toPoints } from './math.js';
import { readPair } from './repository.js';

const DAY_MS = 86_400_000;

export type ReputationBand = 'hated' | 'bad' | 'neutral' | 'good' | 'admired';

export function reputationBand(v: number): ReputationBand {
  if (v < -50) return 'hated';
  if (v < -15) return 'bad';
  if (v < 15) return 'neutral';
  if (v < 50) return 'good';
  return 'admired';
}

const clamp = (v: number) => Math.max(-100, Math.min(100, v));

/** Número da reputação (só para o motor e os testes; quem decide lê `knownReputation`). */
export async function reputationScore(client: PoolClient, cfg: RelConfig, observer: string, actor: string, at: Date): Promise<number> {
  const { rows } = await client.query<{ moral_weight: number; confidence: number; virtual_time: Date }>(
    `SELECT m.moral_weight, m.confidence, m.virtual_time
       FROM memories m
      WHERE m.citizen_id = $1 AND m.subject_ref = $2 AND m.moral_weight <> 0 AND m.virtual_time <= $3
        AND NOT EXISTS (SELECT 1 FROM relationship_entries e
                         WHERE e.subject_id = $1 AND e.object_id = $4 AND e.caused_by = m.caused_by)`,
    [observer, `citizen:${actor}`, at, actor],
  );
  let raw = 0;
  for (const r of rows) {
    raw += r.moral_weight * r.confidence * Math.pow(2, -(at.getTime() - r.virtual_time.getTime()) / (cfg.repHalfLifeD * DAY_MS));
  }
  const M = clamp(cfg.repMemoryScale * raw);
  const pair = await readPair(client, cfg, observer, actor, at);
  if (!pair.exists) return Math.round(M * 1000) / 1000;
  const p = toPoints(pair.axes);
  const P = (p.trust + p.affection) / 2;
  return Math.round(clamp(cfg.repPairWeight * P + (1 - cfg.repPairWeight) * M) * 1000) / 1000;
}

/** Faixa da reputação conhecida do ator para o observador (o que preços, favores e votos leem). */
export async function knownReputation(client: PoolClient, cfg: RelConfig, observer: string, actor: string, at: Date): Promise<ReputationBand> {
  return reputationBand(await reputationScore(client, cfg, observer, actor, at));
}
