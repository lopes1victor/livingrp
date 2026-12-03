// Resumo de memórias por template (ADR 0004 §9.3; tick lento). Arquiva as originais e NUNCA
// apaga. Memórias importance ≥ 8, fatos e compromissos nunca são resumidos.
import { withTransaction, type Pool } from '../../db.js';
import { neutralize } from '../agent/perception/rules.js';
import { guardedText, safeLabel, type ImmersionMetricsSink } from '../agent/reply/ImmersionGuard.js';
import { writeMemory } from './repository.js';

const LABEL_MAX = 60;

export interface SummarizeOptions {
  citizenId: string;
  /** Hora virtual do tick (até o relógio do #10, por parâmetro). */
  nowVirtual: string;
  /** LW_MEMORY_SUMMARY_MIN: resume quando há MAIS que isso. Padrão 10. */
  minCount?: number;
  /** LW_MEMORY_SUMMARY_AGE_DAYS. Padrão 7. */
  ageDays?: number;
  /** Conta as rejeições do ImmersionGuard (surface=summary). */
  metrics?: ImmersionMetricsSink;
}

export interface SummaryResult {
  subject_ref: string;
  summary_id: string;
  archived: number;
}

function ddmm(d: Date): string {
  return `${String(d.getUTCDate()).padStart(2, '0')}/${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

export async function summarizeMemories(pool: Pool, opts: SummarizeOptions): Promise<SummaryResult[]> {
  const minCount = opts.minCount ?? 10;
  const ageDays = opts.ageDays ?? 7;
  return withTransaction(pool, async (client) => {
    // Um resumo por cidadão por vez (dois ticks concorrentes não arquivam em dobro).
    await client.query(`SELECT pg_advisory_xact_lock(hashtext('memory-summary:' || $1::text))`, [opts.citizenId]);
    const { rows } = await client.query<{ subject_ref: string; ids: string[]; first: Date; last: Date; max_imp: number; n: number }>(
      `SELECT subject_ref, array_agg(id ORDER BY virtual_time, id) AS ids, min(virtual_time) AS first,
              max(virtual_time) AS last, max(importance)::int AS max_imp, count(*)::int AS n
         FROM memories
        WHERE citizen_id = $1 AND kind = 'episodic' AND NOT archived AND superseded_by IS NULL
          AND importance <= 5 AND subject_ref IS NOT NULL
          AND (source ~ '^(conversation|witnessed|told_by|rumor|public)(:\\S.*)?$' OR source = 'self_summary')
          AND virtual_time < $2::timestamptz - make_interval(days => $3)
        GROUP BY subject_ref
       HAVING count(*) > $4
        ORDER BY subject_ref`,
      [opts.citizenId, opts.nowVirtual, ageDays, minCount],
    );
    const out: SummaryResult[] = [];
    for (const g of rows) {
      const label = await knownLabel(client, opts.citizenId, g.subject_ref);
      // ADR 0013 §3.3: o resumo vira memória do mundo; o rótulo veio do jogador. Reprovado, usa o
      // resumo por template sem rótulo.
      const content = guardedText(
        `Entre ${ddmm(g.first)} e ${ddmm(g.last)}, ${g.n} lembranças envolvendo ${label}.`,
        `Entre ${ddmm(g.first)} e ${ddmm(g.last)}, ${g.n} lembranças envolvendo essa pessoa.`,
        'summary',
        opts.metrics,
      ).text;
      const { id } = await writeMemory(client, {
        citizen_id: opts.citizenId,
        kind: 'summary',
        content,
        summary: content.slice(0, 200),
        source: 'self_summary',
        importance: Math.min(10, g.max_imp + 1),
        subject_ref: g.subject_ref,
        // Uma causa por tick (instante virtual): um segundo resumo no mesmo dia cria a própria
        // linha, com a contagem certa; reprocessar o mesmo tick é idempotente.
        caused_by: `tick:summary:${opts.nowVirtual}`,
        virtual_time: opts.nowVirtual,
      });
      const res = await client.query(
        `UPDATE memories SET archived = true WHERE citizen_id = $1 AND id = ANY($2::uuid[]) AND NOT archived`,
        [opts.citizenId, g.ids],
      );
      out.push({ subject_ref: g.subject_ref, summary_id: id, archived: res.rowCount ?? 0 });
    }
    return out;
  });
}

/** Como o NPC chama o sujeito (fato `contact_name` dele), sem consultar dados de outros. */
async function knownLabel(client: Pick<Pool, 'query'>, citizenId: string, subjectRef: string): Promise<string> {
  const { rows } = await client.query<{ content: string }>(
    `SELECT content FROM memories
      WHERE citizen_id = $1 AND kind = 'fact' AND subject_ref = $2 AND predicate = 'contact_name'
        AND NOT archived AND superseded_by IS NULL
      ORDER BY virtual_time DESC LIMIT 1`,
    [citizenId, subjectRef],
  );
  // O rótulo vem do jogador: sem delimitadores/quebras e curto, para o resumo nunca estourar a
  // validação (500 caracteres) e travar os resumos daquele NPC.
  if (rows[0]) return safeLabel(neutralize(rows[0].content).trim().slice(0, LABEL_MAX), 'essa pessoa') || 'essa pessoa';
  return subjectRef.startsWith('place:') ? 'um lugar' : 'essa pessoa';
}
