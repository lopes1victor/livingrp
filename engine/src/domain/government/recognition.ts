import { createHash, randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from '../../db.js';
import { withTransaction } from '../../db.js';
import { readPoll } from './panel.js';

type Db = Pick<PoolClient, 'query'>;

/**
 * Reconhecimento do governador na rua (capacidade `recognition` da ponte; LW_STREET_RECOGNITION_ENABLED,
 * desligado por padrão). A ponte acha um pedestre ambiente do GTA perto do jogador e pergunta ao motor
 * se ele reconhece o governador e como reage. A regra é determinística e só com inteiros:
 *
 * - aprovação = pesquisa mais recente da região do jogador (opinion_snapshots, ponderada pelas coortes,
 *   como no painel); a região sai das coordenadas (o mesmo regionOf do teto físico);
 * - faixa: alta (≥ +30), baixa (≤ −30), neutra no meio;
 * - chance (bps) = 2500 + 50 × |aprovação|, presa em 1000–8000: quanto mais polarizado, mais gente reage;
 * - reação: alta → greet; neutra → stare; baixa → scowl ou insult (insult em
 *   3000 + 100 × (−aprovação − 30) bps, até 9000);
 * - sorteio: sha256 de `<citizenid>:<janela de 10 s>` (a mesma janela dá a mesma resposta, por mais que a
 *   ponte pergunte); fala: do banco de frases, pelo mesmo hash;
 * - limite: depois de uma reação, a próxima só depois de 20–40 s (pelo hash), por jogador.
 *
 * Cada reação vira o evento `street.recognition` em world_events, com caused_by. Neste MVP a
 * aprovação não muda.
 */

export const RECOGNITION_CAPABILITY = 'recognition';
export const RECOGNITION_EVENT = 'street.recognition';
export const GOVERNOR_OFFICE_CODE = 'state.governor';

export const HIGH_APPROVAL = 30;
export const LOW_APPROVAL = -30;
export const CHANCE_BASE_BPS = 2500;
export const CHANCE_PER_POINT_BPS = 50;
export const CHANCE_MIN_BPS = 1000;
export const CHANCE_MAX_BPS = 8000;
export const INSULT_BASE_BPS = 3000;
export const INSULT_PER_POINT_BPS = 100;
export const INSULT_MAX_BPS = 9000;
export const ROLL_WINDOW_S = 10;
export const COOLDOWN_MIN_S = 20;
export const COOLDOWN_MAX_S = 40;

export type ApprovalBand = 'alta' | 'neutra' | 'baixa';
export type RecognitionKind = 'greet' | 'stare' | 'scowl' | 'insult';

/** Banco de frases (pt-BR, sem IA). `{saudacao}` vira bom dia / boa tarde / boa noite pela hora virtual. */
export const LINES: Readonly<Record<RecognitionKind, readonly string[]>> = {
  greet: [
    '{saudacao}, governador!',
    'Governador! Tira uma foto comigo?',
    'Opa, governador! Tamo junto!',
    'Valeu pelo trabalho, governador!',
    'Governador, posso tirar uma selfie?',
  ],
  stare: ['É o governador?', 'Aquele ali não é o governador?', 'Olha quem tá aqui...'],
  scowl: ['Hmpf.', 'Lá vem ele...', 'Tá passeando, né, governador?'],
  insult: [
    'Cadê a promessa, governador?',
    'Vai trabalhar, governador!',
    'Devolve meu imposto!',
    'Promessa de campanha, né?',
  ],
};

/** Inteiro não negativo (53 bits) do sha256 do texto. */
export function hashInt(text: string): number {
  return Number.parseInt(createHash('sha256').update(text).digest('hex').slice(0, 13), 16);
}

export function bandOf(approval: number): ApprovalBand {
  if (approval >= HIGH_APPROVAL) return 'alta';
  if (approval <= LOW_APPROVAL) return 'baixa';
  return 'neutra';
}

export function chanceBps(approval: number): number {
  const a = Math.trunc(Math.abs(approval));
  return Math.min(CHANCE_MAX_BPS, Math.max(CHANCE_MIN_BPS, CHANCE_BASE_BPS + CHANCE_PER_POINT_BPS * a));
}

export function insultBps(approval: number): number {
  const below = Math.max(0, Math.trunc(-approval) - Math.abs(LOW_APPROVAL));
  return Math.min(INSULT_MAX_BPS, INSULT_BASE_BPS + INSULT_PER_POINT_BPS * below);
}

/** Saudação pela hora virtual: 5–11 bom dia, 12–17 boa tarde, o resto boa noite. */
export function greetingOf(virtualTime: Date): string {
  const h = virtualTime.getUTCHours();
  if (h >= 5 && h < 12) return 'Bom dia';
  if (h >= 12 && h < 18) return 'Boa tarde';
  return 'Boa noite';
}

/** Espera depois de uma reação (s), 20–40 pelo hash. */
export function cooldownS(seed: string): number {
  return COOLDOWN_MIN_S + (hashInt(`cooldown:${seed}`) % (COOLDOWN_MAX_S - COOLDOWN_MIN_S + 1));
}

export interface RecognitionDecision {
  recognized: boolean;
  band: ApprovalBand;
  chance_bps: number;
  roll: number;
  kind?: RecognitionKind;
  line_id?: string;
  line?: string;
}

/** A regra pura: aprovação (−100..100), semente e hora virtual → reconhece? como? o que diz? */
export function decide(approval: number, seed: string, virtualTime: Date): RecognitionDecision {
  const band = bandOf(approval);
  const chance = chanceBps(approval);
  const roll = hashInt(`roll:${seed}`) % 10_000;
  if (roll >= chance) return { recognized: false, band, chance_bps: chance, roll };
  let kind: RecognitionKind;
  if (band === 'alta') kind = 'greet';
  else if (band === 'neutra') kind = 'stare';
  else kind = hashInt(`kind:${seed}`) % 10_000 < insultBps(approval) ? 'insult' : 'scowl';
  const bank = LINES[kind];
  const idx = hashInt(`line:${seed}`) % bank.length;
  const line = bank[idx]!.replace('{saudacao}', greetingOf(virtualTime));
  return { recognized: true, band, chance_bps: chance, roll, kind, line_id: `${kind}.${idx}`, line };
}

/** Região → aprovação da pesquisa mais recente (null sem pesquisa ou sem a região). */
export async function approvalOfRegion(client: Db, region: string): Promise<{ approval: number | null; week: string | null }> {
  const poll = await readPoll(client);
  const v = poll.byRegion[region];
  return { approval: v === undefined || v === null ? null : Number(v), week: poll.week };
}

export type RecognitionResult =
  | { react: false; reason: 'not_governor' | 'no_poll' | 'cooldown' | 'not_recognized'; region: string; approval?: number; retry_after_s?: number }
  | { react: true; kind: RecognitionKind; line: string; line_id: string; region: string; approval: number; event_id: string };

export interface RecognitionDeps {
  pool: Pool;
  regionOf: (p: { x: number; y: number }) => string;
  /** Hora virtual (a saudação e o carimbo do evento): `clock.peek`. */
  virtualNow: (client: PoolClient) => Promise<Date>;
  /** Persiste o relógio no fim da transação que gravou o evento (`clock.stamp`; a 0006 cobre sem ele). */
  stamp?: (client: PoolClient, at: Date) => Promise<Date>;
  /** Relógio real (janela do sorteio e limite por jogador). */
  now?: () => Date;
}

/**
 * Pergunta da ponte: um pedestre perto do jogador `citizenid` em `coords` reconhece o governador?
 * Trava por jogador (advisory lock) para duas perguntas simultâneas não passarem juntas no limite.
 */
export async function recognize(deps: RecognitionDeps, input: { citizenid: string; coords: { x: number; y: number; z: number } }): Promise<RecognitionResult> {
  const now = (deps.now ?? (() => new Date()))();
  const region = deps.regionOf(input.coords);
  return withTransaction(deps.pool, async (client) => {
    await client.query(`SELECT pg_advisory_xact_lock(hashtext('lw:recognition:' || $1))`, [input.citizenid]);
    const gov = await client.query(
      `SELECT 1 FROM mandates m JOIN citizens c ON c.id = m.holder_citizen_id
        WHERE m.office_code = $1 AND m.status = 'active' AND c.qbox_citizenid = $2 LIMIT 1`,
      [GOVERNOR_OFFICE_CODE, input.citizenid],
    );
    if ((gov.rowCount ?? 0) === 0) return { react: false, reason: 'not_governor', region };
    const { approval } = await approvalOfRegion(client, region);
    if (approval === null) return { react: false, reason: 'no_poll', region };
    // Última reação deste jogador (o índice de tipo + tempo limita a busca ao último minuto e pouco).
    const last = await client.query<{ next_allowed_at: string }>(
      `SELECT payload->>'next_allowed_at' AS next_allowed_at FROM world_events
        WHERE type = $1 AND occurred_at > $3::timestamptz - make_interval(secs => $4::int) AND payload->>'citizenid' = $2
        ORDER BY occurred_at DESC LIMIT 1`,
      [RECOGNITION_EVENT, input.citizenid, now.toISOString(), COOLDOWN_MAX_S + 5],
    );
    const nextAllowed = last.rows[0] ? new Date(last.rows[0].next_allowed_at) : null;
    if (nextAllowed && nextAllowed.getTime() > now.getTime()) {
      return { react: false, reason: 'cooldown', region, approval, retry_after_s: Math.ceil((nextAllowed.getTime() - now.getTime()) / 1000) };
    }
    const window = Math.floor(now.getTime() / (ROLL_WINDOW_S * 1000));
    const seed = `${input.citizenid}:${window}`;
    const virtualTime = await deps.virtualNow(client);
    const d = decide(approval, seed, virtualTime);
    if (!d.recognized) return { react: false, reason: 'not_recognized', region, approval };
    const eventId = randomUUID();
    const next = new Date(now.getTime() + cooldownS(seed) * 1000);
    await client.query(
      `INSERT INTO world_events (id, type, payload, occurred_at, virtual_time, caused_by) VALUES ($1, $2, $3::jsonb, $4, $5, $6)`,
      [
        eventId,
        RECOGNITION_EVENT,
        JSON.stringify({
          citizenid: input.citizenid,
          region,
          approval,
          band: d.band,
          kind: d.kind,
          line_id: d.line_id,
          line: d.line,
          chance_bps: d.chance_bps,
          roll: d.roll,
          window,
          next_allowed_at: next.toISOString(),
        }),
        now,
        virtualTime,
        `bridge:recognition:${input.citizenid}:${window}`,
      ],
    );
    if (deps.stamp) await deps.stamp(client, virtualTime);
    return { react: true, kind: d.kind!, line: d.line!, line_id: d.line_id!, region, approval, event_id: eventId };
  });
}

/** Boot: sem a capacidade `recognition` na ponte, alerta e nada é exposto. */
export async function ensureRecognitionSupport(client: Db, capabilities: readonly string[], bootId: string): Promise<boolean> {
  if (capabilities.includes(RECOGNITION_CAPABILITY)) return true;
  await client.query(
    `INSERT INTO system_alerts (kind, severity, caused_by, detail) VALUES ('gov.recognition_unsupported', 'warning', $1, $2::jsonb)`,
    [`boot:${bootId}`, JSON.stringify({ capabilities, required: RECOGNITION_CAPABILITY })],
  );
  return false;
}
