import type { PoolClient } from '../../db.js';
import type { StepEnv } from './types.js';

/**
 * Decisões-chave da história (roteiro v1 §10.3) e flags de continuidade (§5), nas tabelas da 0049:
 * `story_decisions` (três opções com os efeitos declarados; a escolha é gravada uma vez) e
 * `story_flags` (só acréscimo; o valor vigente é a linha mais nova da chave). Os efeitos da opção
 * escolhida vão para `story_decision_effects` (0050, uma linha por decisão, `pending` até alguém os
 * aplicar).
 */

export interface DecisionOption {
  id: string;
  label: string;
  /** Flags que a opção grava (§5.3). */
  flags: Record<string, string | number | boolean>;
  /**
   * Efeitos declarados (ex.: aprovação por região, prioridade do orçamento). Gravados em
   * story_decision_effects na escolha, para o aplicador (o estado quebrado, PR 113) aplicar uma vez.
   */
  effects?: Record<string, unknown>;
}

export interface DecisionDef {
  key: string;
  title: string;
  text?: string;
  options: readonly [DecisionOption, DecisionOption, DecisionOption];
}

/** Abre a decisão do passo (idempotente por run e chave). */
export async function openDecision(env: StepEnv, d: DecisionDef): Promise<void> {
  await env.client.query(
    `INSERT INTO story_decisions (run_id, key, step, options, caused_by) VALUES ($1, $2, $3, $4::jsonb, $5)
     ON CONFLICT (run_id, key) DO NOTHING`,
    [env.run.id, d.key, env.run.step, JSON.stringify(d.options), env.causedBy],
  );
}

/** A escolha já feita (ou null). */
export async function choiceOf(client: PoolClient, runId: string, key: string): Promise<string | null> {
  const { rows } = await client.query<{ choice: string | null }>('SELECT choice FROM story_decisions WHERE run_id = $1 AND key = $2', [runId, key]);
  return rows[0]?.choice ?? null;
}

/**
 * Grava a escolha (uma vez) e as flags da opção. Devolve a opção, ou null se a escolha não vale
 * (opção desconhecida, decisão não aberta ou já escolhida).
 */
export async function choose(env: StepEnv, d: DecisionDef, optionId: string): Promise<DecisionOption | null> {
  const opt = d.options.find((o) => o.id === optionId);
  if (!opt) return null;
  const { rows } = await env.client.query<{ id: string }>(
    `UPDATE story_decisions SET choice = $3, chosen_virtual = $4, choice_caused_by = $5
      WHERE run_id = $1 AND key = $2 AND choice IS NULL RETURNING id`,
    [env.run.id, d.key, opt.id, env.at, env.causedBy],
  );
  const id = rows[0]?.id;
  if (!id) return null;
  for (const [key, value] of Object.entries(opt.flags)) await setFlag(env, key, value, id);
  if (opt.effects && Object.keys(opt.effects).length > 0) {
    await env.client.query(
      `INSERT INTO story_decision_effects (decision_id, citizen_id, decision_key, choice, effects, caused_by, virtual_time)
       VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7) ON CONFLICT (decision_id) DO NOTHING`,
      [id, env.run.citizen_id, d.key, opt.id, JSON.stringify(opt.effects), env.causedBy, env.at],
    );
  }
  env.log.info({ run_id: env.run.id, decision: d.key, choice: opt.id, flags: opt.flags, effects: opt.effects ?? null }, 'história: decisão');
  return opt;
}

/**
 * Reiniciar (teste do admin, revisão do PR 117, B5): os efeitos ainda pendentes das tentativas anteriores
 * desta história não valem mais. Viram `skipped` com o motivo em detail (o gatilho da 0050 deixa a linha
 * mudar uma vez, de pending para skipped); as decisões e os efeitos já aplicados ficam como estão.
 */
export async function skipPendingEffects(env: StepEnv, reason: string): Promise<number> {
  const r = await env.client.query(
    `UPDATE story_decision_effects e
        SET status = 'skipped', detail = jsonb_build_object('reason', $3::text, 'next_run_id', $4::text),
            applied_virtual = $5, applied_caused_by = $6
       FROM story_decisions d JOIN story_runs r ON r.id = d.run_id
      WHERE e.decision_id = d.id AND e.status = 'pending' AND e.citizen_id = $1 AND r.story = $2 AND r.id <> $4`,
    [env.run.citizen_id, env.run.story, reason, env.run.id, env.at, env.causedBy],
  );
  return r.rowCount ?? 0;
}

export async function setFlag(env: StepEnv, key: string, value: unknown, decisionId: string | null = null): Promise<void> {
  await env.client.query(
    `INSERT INTO story_flags (citizen_id, key, value, decision_id, caused_by, virtual_time) VALUES ($1, $2, $3::jsonb, $4, $5, $6)`,
    [env.run.citizen_id, key, JSON.stringify(value), decisionId, env.causedBy, env.at],
  );
}

export async function flagOf(client: Pick<PoolClient, 'query'>, citizenId: string, key: string): Promise<unknown> {
  const { rows } = await client.query<{ value: unknown }>(
    'SELECT value FROM story_flags WHERE citizen_id = $1 AND key = $2 ORDER BY id DESC LIMIT 1',
    [citizenId, key],
  );
  return rows[0]?.value;
}

/** O prompt de cena da decisão (até 3 opções; o rótulo leva a consequência curta). */
export function promptOp(d: DecisionDef): { op: 'prompt'; prompt_id: string; title: string; text?: string; options: { id: string; label: string }[] } {
  return { op: 'prompt', prompt_id: d.key, title: d.title, ...(d.text ? { text: d.text } : {}), options: d.options.map((o) => ({ id: o.id, label: o.label })) };
}
