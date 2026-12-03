// Leitura do carma (ADR 0010 §7.1). NENHUMA regra que decide como um terceiro trata o ator lê
// o carma: só o gerador de fatos noticiáveis e a auditoria/painel admin (mascarado). As coortes
// da Fase 5 nunca importam este módulo (teste de arquitetura REL-27); elas leem só os fatos
// `public:` que chegaram a elas.
import type { Db } from '../memory/repository.js';

const DAY_MS = 86_400_000;

/** Soma do carma do ator até `at`, com meia-vida longa (LW_KARMA_HALFLIFE_D). */
export async function readKarma(db: Db, actorId: string, at: Date, halfLifeD: number): Promise<number> {
  const { rows } = await db.query<{ weight: number; virtual_time: Date }>(
    'SELECT weight, virtual_time FROM karma_entries WHERE actor_id = $1 AND virtual_time <= $2',
    [actorId, at],
  );
  let sum = 0;
  for (const r of rows) sum += r.weight * Math.pow(2, -(at.getTime() - r.virtual_time.getTime()) / (halfLifeD * DAY_MS));
  return Math.round(sum * 1000) / 1000;
}
