import { readFileSync } from 'node:fs';
import type { FastifyError, FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { withTransaction, type Pool } from '../../db.js';
import {
  CitizenInvariantError,
  getCitizen,
  getCurrentHousehold,
  getCurrentOccupations,
  getPositionHistory,
  getVehiclesOf,
  moveCitizen,
} from '../../domain/citizens/repository.js';
import { logicalPositionSchema, type LogicalPosition } from '../../domain/citizens/schemas.js';
import {
  getBalance,
  getMoneyRequest,
  getStatement,
  LedgerError,
  listOwnerAccounts,
  resolveUncertainMoneyRequest,
} from '../../domain/ledger/index.js';
import {
  currentVirtualTime,
  listAccounts,
  listCitizens,
  listMoneyRequests,
  listPlaces,
  MONEY_REQUEST_STATUSES,
  type CitizenListItem,
} from '../admin/queries.js';
import { maskPlayer, maskSettlementDescription, maskValue } from '../admin/privacy.js';
import { requireAdminToken, type AdminRateLimitOptions } from '../plugins/admin-auth.js';

/**
 * Painel admin mínimo (F1-15 / D3).
 *
 * - /v1/admin/*  API JSON, só com "Authorization: Bearer <LW_ADMIN_TOKEN>" (token próprio,
 *                diferente do da ponte, comparado em tempo constante).
 * - /admin       UI estática (engine/admin/). A página não traz dado nenhum: tudo que ela
 *                mostra ou faz passa pela API acima com o mesmo token. Sem cookie, então
 *                não há sessão para um site de terceiros explorar (CSRF).
 *
 * Leitura: cidadãos (posição, status, emprego, veículo), contas e extratos do ledger,
 * money_requests (ênfase nos 'uncertain'). Nome, telefone e nascimento de JOGADOR saem mascarados
 * (../admin/privacy.ts); POST /v1/admin/citizens/:id/reveal mostra e grava 'citizen.reveal'.
 * Escrita (só duas, pelos serviços de domínio, com causa 'admin:<operador>'):
 *   POST /v1/admin/money-requests/:id/resolve  → resolveUncertainMoneyRequest
 *   POST /v1/admin/citizens/:id/position       → moveCitizen com directJump autorizado pelo operador
 *                                                (desde o #16 a causa admin: sozinha não autoriza salto)
 * As duas são idempotentes: repetir a mesma ação devolve changed=false e não muda o domínio.
 * Toda ação (inclusive a repetição) grava uma linha em admin_actions com operador, causa e nota.
 * Freio por IP (429), token conferido primeiro: falhas bloqueiam só quem erra; o limite geral
 * conta só requisições com o token válido. Ver requireAdminToken.
 *
 * Ganchos de extensão: passe `extensions` com plugins de rota extra; eles herdam o token e o
 * tratamento de erro deste escopo. O app registra `worldListings` (world_events, tasks,
 * bridge_commands; só leitura, em ../admin/world-listings.ts).
 */

export type AdminExtension = (scope: FastifyInstance, ctx: { pool: Pool }) => Promise<void>;

export interface AdminRoutesOptions {
  token: string;
  pool: Pool;
  extensions?: readonly AdminExtension[];
  rateLimit?: AdminRateLimitOptions;
}

export type AdminAction =
  | 'citizen.position'
  | 'money_request.resolve'
  | 'citizen.reveal'
  | 'citizen.search'
  | 'money_request.reveal'
  | 'population.adjustment'
  | 'population.demotion'
  | 'police.stop';

/** Grava a ação em admin_actions (só inserção). `db` pode ser o client da transação da própria ação. */
export async function recordAction(
  db: Pick<Pool, 'query'>,
  entry: { action: AdminAction; operator: string; targetId: string | null; note: string; changed: boolean; detail: object },
): Promise<void> {
  await db.query(
    `INSERT INTO admin_actions (action, operator, caused_by, target_id, note, changed, detail)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [entry.action, entry.operator, `admin:${entry.operator}`, entry.targetId, entry.note, entry.changed, JSON.stringify(entry.detail)],
  );
}

/** Registra a API e a UI. Uma linha no app.ts, só quando LW_ADMIN_TOKEN existe. */
export async function adminRoutes(app: FastifyInstance, opts: AdminRoutesOptions): Promise<void> {
  await app.register(adminApiRoutes, { ...opts, prefix: '/v1/admin' });
  await app.register(adminUiRoutes, { prefix: '/admin' });
}

// ---------------------------------------------------------------------------
// Validação de entrada
// ---------------------------------------------------------------------------

/** Quem opera o painel. Vira a causa 'admin:<operador>' gravada no domínio. */
export const operatorSchema = z
  .string()
  .trim()
  .toLowerCase()
  .regex(/^[a-z0-9][a-z0-9_.-]{0,39}$/, 'operador: 1 a 40 caracteres em [a-z0-9_.-], começando por letra ou dígito');

const idParams = z.object({ id: z.uuid() });
const page = {
  limit: z.coerce.number().int().min(1).max(500).default(100),
  offset: z.coerce.number().int().min(0).max(1_000_000).default(0),
};

const citizensQuery = z.object({
  kind: z.enum(['npc', 'player']).optional(),
  status: z.enum(['alive', 'dead', 'missing', 'emigrated']).optional(),
  q: z.string().trim().min(1).max(100).optional(),
  ...page,
});

const accountsQuery = z.object({
  owner_kind: z.enum(['citizen', 'household', 'business', 'government', 'external', 'system']).optional(),
  owner_id: z.uuid().optional(),
  ...page,
});

const statementQuery = z.object({
  limit: z.coerce.number().int().min(1).max(500).default(50),
  before_entry_id: z.coerce.number().int().positive().optional(),
});

const moneyRequestsQuery = z.object({ status: z.enum(MONEY_REQUEST_STATUSES).optional(), ...page });

const resolveBody = z.object({
  operator: operatorSchema,
  resolution: z.enum(['confirmed', 'failed']),
  note: z.string().trim().min(1).max(500),
});

const revealBody = z.strictObject({
  operator: operatorSchema,
  note: z.string().trim().min(1).max(500),
});

const citizenSearchRevealBody = z.strictObject({
  kind: z.enum(['npc', 'player']).optional(),
  status: z.enum(['alive', 'dead', 'missing', 'emigrated']).optional(),
  q: z.string().trim().min(1).max(100),
  limit: z.coerce.number().int().min(1).max(200).default(50),
  offset: z.coerce.number().int().min(0).default(0),
  operator: operatorSchema,
  note: z.string().trim().min(1).max(500),
});

const positionBody = z.object({
  operator: operatorSchema,
  to: logicalPositionSchema,
  /** Posição que o operador viu na tela. Se mudou desde então, a ação é recusada (409). */
  expected_from: logicalPositionSchema.nullable().optional(),
  note: z.string().trim().min(1).max(500),
});

class AdminInputError extends Error {
  override readonly name = 'AdminInputError';
}

function parse<S extends z.ZodType>(schema: S, value: unknown, what: string): z.output<S> {
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join('.') || what}: ${i.message}`).join('; ');
    throw new AdminInputError(`${what} inválido: ${issues}`);
  }
  return parsed.data;
}

/** Igualdade de posições lógicas independente da ordem das chaves. */
function samePosition(a: LogicalPosition | null, b: LogicalPosition | null): boolean {
  const canon = (v: unknown): unknown =>
    v && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(
          Object.entries(v as Record<string, unknown>)
            .filter(([, x]) => x !== undefined)
            .sort(([x], [y]) => (x < y ? -1 : x > y ? 1 : 0))
            .map(([k, x]) => [k, canon(x)]),
        )
      : v;
  return JSON.stringify(canon(a)) === JSON.stringify(canon(b));
}

// ---------------------------------------------------------------------------
// Erros → HTTP
// ---------------------------------------------------------------------------

function statusForError(error: unknown): { status: number; code: string } {
  if (error instanceof AdminInputError) return { status: 400, code: 'invalid_input' };
  if (error instanceof CitizenInvariantError) {
    if (error.code === 'not_found') return { status: 404, code: error.code };
    if (error.code === 'invalid_input' || error.code === 'unknown_place') return { status: 400, code: error.code };
    return { status: 409, code: error.code };
  }
  if (error instanceof LedgerError) {
    if (error.code === 'validation') return { status: 400, code: error.code };
    if (error.code === 'account_not_found' || error.code === 'money_request_not_found') {
      return { status: 404, code: error.code };
    }
    return { status: 409, code: error.code };
  }
  const fe = error as Partial<FastifyError>;
  if (typeof fe.statusCode === 'number' && fe.statusCode >= 400 && fe.statusCode < 500) {
    return { status: fe.statusCode, code: fe.code ?? 'bad_request' };
  }
  return { status: 500, code: 'internal_error' };
}

function audit(request: FastifyRequest, entry: Record<string, unknown>): void {
  request.log.info({ audit: true, ...entry }, 'admin: ação executada');
}

// ---------------------------------------------------------------------------
// API
// ---------------------------------------------------------------------------

export async function adminApiRoutes(app: FastifyInstance, opts: AdminRoutesOptions): Promise<void> {
  requireAdminToken(app, opts.token, opts.rateLimit);
  const { pool } = opts;

  app.addHook('onSend', async (_request, reply, payload) => {
    reply.header('cache-control', 'no-store');
    return payload;
  });

  app.setErrorHandler((error: unknown, request: FastifyRequest, reply: FastifyReply) => {
    const { status, code } = statusForError(error);
    if (status >= 500) {
      request.log.error({ err: error }, 'admin: erro interno');
      return reply.code(500).send({ error: 'internal_error' });
    }
    return reply.code(status).send({ error: code, message: (error as Error).message });
  });

  // --- Cidadãos -----------------------------------------------------------

  // Ficha e lista: nome, telefone, posição, emprego, domicílio e histórico de JOGADOR saem
  // mascarados (privacy.ts). A busca `q` casa jogador só por id/citizenid exatos (sem oráculo do
  // nome mascarado); por nome/telefone de jogador, só POST /citizens/search/reveal (com nota).
  const maskListItem = (c: CitizenListItem): CitizenListItem => {
    if (c.kind !== 'player') {
      return c.occupation?.employer_kind === 'player'
        ? { ...c, occupation: { ...c.occupation, employer_name: maskValue(c.occupation.employer_name) as string | null } }
        : c;
    }
    return { ...maskPlayer(c), occupation: c.occupation ? (maskValue(c.occupation) as never) : null };
  };

  app.get('/citizens', async (request) => {
    const result = await listCitizens(pool, parse(citizensQuery, request.query, 'query'));
    return { ...result, items: result.items.map(maskListItem) };
  });

  app.post('/citizens/search/reveal', async (request) => {
    const body = parse(citizenSearchRevealBody, request.body, 'corpo');
    const { operator, note, ...filter } = body;
    const result = await listCitizens(pool, { ...filter, matchPlayerPersonal: true });
    const entry = {
      action: 'citizen.search' as const,
      operator,
      targetId: null,
      note,
      changed: false,
      detail: { q: filter.q, kind: filter.kind ?? null, status: filter.status ?? null, total: result.total },
    };
    await recordAction(pool, entry);
    audit(request, { ...entry, detail: { total: result.total }, caused_by: `admin:${operator}` });
    return { ...result, revealed: true };
  });

  /** Ficha completa (sem máscara); quem chama decide se mascara. */
  const citizenDetail = async (id: string) => {
    const citizen = await getCitizen(pool, id);
    if (!citizen) return null;
    const [occupations, vehicles, household, history, accounts] = await Promise.all([
      getCurrentOccupations(pool, id),
      getVehiclesOf(pool, id),
      getCurrentHousehold(pool, id),
      getPositionHistory(pool, id),
      listOwnerAccounts(pool, 'citizen', id),
    ]);
    const balances = await Promise.all(accounts.map((a) => getBalance(pool, { account_id: a.id })));
    return {
      citizen,
      // salary_cents é bigint no domínio; JSON não serializa bigint.
      occupations: occupations.map((o) => ({ ...o, salary_cents: Number(o.salary_cents) })),
      vehicles,
      household,
      position_history: history.slice(-50).reverse(),
      accounts: accounts.map((a, i) => ({ ...a, ...balances[i] })),
    };
  };

  app.get('/citizens/:id', async (request, reply) => {
    const { id } = parse(idParams, request.params, 'id');
    const d = await citizenDetail(id);
    if (!d) return reply.code(404).send({ error: 'not_found', message: `cidadão ${id} não existe` });
    if (d.citizen.kind !== 'player') return d;
    return {
      ...d,
      citizen: maskPlayer(d.citizen),
      occupations: d.occupations.map((o) => ({ ...o, title: maskValue(o.title), employer_citizen_id: maskValue(o.employer_citizen_id) })),
      household: d.household ? maskValue(d.household) : null,
      position_history: d.position_history.map((h) => ({ ...h, from_position: maskValue(h.from_position), to_position: maskValue(h.to_position) })),
    };
  });

  app.post('/citizens/:id/reveal', async (request) => {
    const { id } = parse(idParams, request.params, 'id');
    // Nota no corpo (não na URL): não cai em log de acesso.
    const body = parse(revealBody, request.body, 'corpo');
    const d = await citizenDetail(id);
    if (!d) throw new CitizenInvariantError('not_found', `cidadão ${id} não existe`);
    const entry = {
      action: 'citizen.reveal' as const,
      operator: body.operator,
      targetId: id,
      note: body.note,
      changed: false,
      detail: { kind: d.citizen.kind },
    };
    await recordAction(pool, entry);
    audit(request, { ...entry, caused_by: `admin:${body.operator}` });
    return d;
  });

  app.post('/citizens/:id/position', async (request) => {
    const { id } = parse(idParams, request.params, 'id');
    const body = parse(positionBody, request.body, 'corpo');
    const causedBy = `admin:${body.operator}`;

    const before = await getCitizen(pool, id);
    if (!before) throw new CitizenInvariantError('not_found', `cidadão ${id} não existe`);
    if (before.kind !== 'npc') {
      // A posição do jogador vem do jogo; corrigir aqui seria sobrescrita na próxima atualização.
      throw new CitizenInvariantError('invalid_input', 'só a posição de NPC é corrigida pelo painel');
    }

    const entryFor = (changed: boolean, vehicleMoved: string | null) => ({
      action: 'citizen.position' as const,
      operator: body.operator,
      targetId: id,
      note: body.note,
      changed,
      detail: { from: before.logical_position, to: body.to, vehicle_moved: vehicleMoved },
    });
    const respond = (changed: boolean, citizen: typeof before, vehicleMoved: string | null) => {
      audit(request, { ...entryFor(changed, vehicleMoved), caused_by: causedBy });
      return { changed, citizen, vehicle_moved: vehicleMoved, caused_by: causedBy };
    };

    try {
      // A linha de auditoria entra na MESMA transação da mudança de posição (inTransaction):
      // não existe posição corrigida sem registro, nem registro de correção que não aconteceu.
      const result = await moveCitizen(pool, {
        citizenId: id,
        to: body.to,
        causedBy,
        // Desde o #16 a causa admin: sozinha não autoriza salto direto: o operador autoriza
        // explicitamente, e o domínio registra o salto em log (authorized_by).
        directJump: { authorizedBy: body.operator, logger: request.log },
        ...(body.expected_from !== undefined ? { expectedFrom: body.expected_from } : {}),
      }, {
        inTransaction: (client, r) => recordAction(client, entryFor(r.changed, r.vehicleMoved)),
      });
      return respond(result.changed, result.citizen, result.vehicleMoved);
    } catch (error) {
      // Repetição da mesma correção: a posição já é a pedida, então nada a fazer (idempotente).
      if (error instanceof CitizenInvariantError && error.code === 'position_conflict') {
        const now = await getCitizen(pool, id);
        if (now && samePosition(now.logical_position, body.to)) {
          await recordAction(pool, entryFor(false, null));
          return respond(false, now, null);
        }
      }
      throw error;
    }
  });

  app.get('/places', async () => ({ items: await listPlaces(pool) }));

  // --- Ledger -------------------------------------------------------------

  app.get('/accounts', async (request) => ({
    items: (await listAccounts(pool, parse(accountsQuery, request.query, 'query'))).map((a) =>
      a.owner_citizen_kind === 'player' ? { ...a, owner_name: maskValue(a.owner_name) as string | null } : a,
    ),
  }));

  app.get('/accounts/:id/statement', async (request) => {
    const { id } = parse(idParams, request.params, 'id');
    const q = parse(statementQuery, request.query, 'query');
    const balance = await getBalance(pool, { account_id: id });
    const lines = await getStatement(pool, { account_id: id }, {
      limit: q.limit,
      ...(q.before_entry_id !== undefined ? { before_entry_id: q.before_entry_id } : {}),
    });
    // Descrição de liquidação de pedido ao jogador: "<kind> <citizenid>: <reason>" → só o kind.
    return { balance, lines: lines.map((l) => ({ ...l, description: maskSettlementDescription(l.description) })) };
  });

  // --- money_requests -----------------------------------------------------

  // citizenid (jogador) e reason (texto) mascarados; POST /money-requests/:id/reveal mostra,
  // com nota (o operador precisa do citizenid para conferir o banco no Qbox antes de conciliar).
  const maskMoney = <T extends { citizenid: string; reason: string }>(r: T): T => ({
    ...r,
    citizenid: maskValue(r.citizenid) as string,
    reason: maskValue(r.reason) as string,
  });

  app.get('/money-requests', async (request) => {
    const result = await listMoneyRequests(pool, parse(moneyRequestsQuery, request.query, 'query'));
    return { ...result, items: result.items.map(maskMoney) };
  });

  app.get('/money-requests/:id', async (request, reply) => {
    const { id } = parse(idParams, request.params, 'id');
    const found = await getMoneyRequest(pool, { request_id: id });
    if (!found) return reply.code(404).send({ error: 'money_request_not_found', message: `pedido ${id} não existe` });
    return { request: maskMoney(found) };
  });

  app.post('/money-requests/:id/reveal', async (request, reply) => {
    const { id } = parse(idParams, request.params, 'id');
    const body = parse(revealBody, request.body, 'corpo');
    const found = await getMoneyRequest(pool, { request_id: id });
    if (!found) return reply.code(404).send({ error: 'money_request_not_found', message: `pedido ${id} não existe` });
    const entry = { action: 'money_request.reveal' as const, operator: body.operator, targetId: id, note: body.note, changed: false, detail: {} };
    await recordAction(pool, entry);
    audit(request, { ...entry, caused_by: `admin:${body.operator}` });
    return { request: found };
  });

  app.post('/money-requests/:id/resolve', async (request) => {
    const { id } = parse(idParams, request.params, 'id');
    const body = parse(resolveBody, request.body, 'corpo');
    const causedBy = `admin:${body.operator}`;
    const virtualTime = await currentVirtualTime(pool);
    // A conciliação e a linha de auditoria entram na MESMA transação: ou as duas, ou nenhuma.
    return withTransaction(pool, async (client) => {
      const result = await resolveUncertainMoneyRequest(client, {
        request_id: id,
        resolution: body.resolution,
        caused_by: causedBy,
        note: body.note,
        virtual_time: virtualTime,
      });
      const entry = {
        action: 'money_request.resolve' as const,
        operator: body.operator,
        targetId: id,
        note: body.note,
        changed: result.changed,
        detail: { resolution: body.resolution, transaction_id: result.transaction?.id ?? null },
      };
      await recordAction(client, entry);
      audit(request, { ...entry, caused_by: causedBy });
      return result;
    });
  });

  // --- Ganchos (PR #10: world_events, tasks, bridge_commands) ---------------
  for (const extension of opts.extensions ?? []) await extension(app, { pool });
}

// ---------------------------------------------------------------------------
// UI estática (engine/admin/)
// ---------------------------------------------------------------------------

const UI_DIR = new URL('../../../admin/', import.meta.url);
const UI_FILES = {
  'index.html': 'text/html; charset=utf-8',
  'admin.js': 'text/javascript; charset=utf-8',
  'admin.css': 'text/css; charset=utf-8',
} as const;

const UI_HEADERS = {
  'cache-control': 'no-store',
  'content-security-policy':
    "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'no-referrer',
} as const;

export async function adminUiRoutes(app: FastifyInstance): Promise<void> {
  // Lidos uma vez no registro: o conjunto de arquivos é fixo (sem caminho vindo do usuário).
  const files = Object.fromEntries(
    Object.keys(UI_FILES).map((name) => [name, readFileSync(new URL(name, UI_DIR), 'utf8')]),
  ) as Record<keyof typeof UI_FILES, string>;

  const serve = (name: keyof typeof UI_FILES) => async (_request: FastifyRequest, reply: FastifyReply) =>
    reply.headers(UI_HEADERS).type(UI_FILES[name]).send(files[name]);

  app.get('/', serve('index.html'));
  app.get('/admin.js', serve('admin.js'));
  app.get('/admin.css', serve('admin.css'));
}
