import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { enqueueCommand } from '../../src/commands/outbox.js';
import { withTransaction } from '../../src/db.js';
import {
  ensureCitizenAccount,
  getMoneyRequest,
  linkMoneyRequestCommand,
  requestChargePlayer,
} from '../../src/domain/ledger/index.js';
import { FakeBridge, installNpcAutopilot, type Plan } from './fake-bridge.js';
import { createWorld, E2E_TOKEN, type TestWorld } from './harness.js';
import { insertNpc } from '../helpers/npc.js';

// Arquivo pesado (vários bancos/mundos e DROP DATABASE com a suíte em paralelo): folga só aqui;
// o padrão global (30 s / 60 s) segue valendo para o resto da suíte (revisão do #45).
vi.setConfig({ testTimeout: 120_000, hookTimeout: 300_000 });

/**
 * Ponta a ponta do slice SEM FXServer: motor real (startEngine + Postgres descartável) em
 * HTTP de verdade, e a FakeBridge falando o docs/CONTRACT.md como a lw_bridge.
 *
 * O mundo principal usa os tetos de execução padrão; o cenário de resultado tardio sobe um
 * mundo próprio com money.charge_player = 1 s e folga 0 (vira final incerto do motor em ~1 s).
 */
const PLAYER = 'E2EPLAYER1';
let world: TestWorld;
let lateWorld: TestWorld;
let npcAccountId: string;
let lateNpcAccountId: string;
const bridges: FakeBridge[] = [];

function newBridge(w: TestWorld = world): FakeBridge {
  const b = new FakeBridge({ baseUrl: () => w.baseUrl, token: E2E_TOKEN, pollWaitS: 1, retryMs: 50 });
  b.wallet.setPlayer(PLAYER, 1_000_000 * 100);
  bridges.push(b);
  return b;
}

async function npcAccount(w: TestWorld): Promise<string> {
  const rows = [{ id: await insertNpc(w.db.pool, { first_name: 'Carlos' }) }];
  return (await ensureCitizenAccount(w.db.pool, rows[0]!.id)).id;
}

beforeAll(async () => {
  // allSettled: se um mundo falhar ao subir, o outro já criado é fechado (sem banco órfão).
  const [a, b] = await Promise.allSettled([
    createWorld('bridge_sim'),
    createWorld('bridge_sim_late', { env: { LW_COMMAND_EXEC_TIMEOUTS: '{"money.charge_player":1}' } }),
  ]);
  if (a.status === 'fulfilled') world = a.value;
  if (b.status === 'fulfilled') lateWorld = b.value;
  if (a.status === 'rejected' || b.status === 'rejected') {
    throw a.status === 'rejected' ? a.reason : (b as PromiseRejectedResult).reason;
  }
  npcAccountId = await npcAccount(world);
  lateNpcAccountId = await npcAccount(lateWorld);
});

afterEach(async () => {
  // Erro em tarefa de segundo plano da ponte (ex.: motor recusou um evento) falha o teste que o
  // causou, em vez de aparecer solto como Unhandled Rejection no fim da suíte.
  const errors: unknown[] = [];
  while (bridges.length) {
    const b = bridges.pop()!;
    await b.dispose();
    errors.push(...b.backgroundErrors);
  }
  if (errors.length > 0) throw new AggregateError(errors, `FakeBridge: ${errors.length} erro(s) em segundo plano`);
});

afterAll(async () => {
  // fecha tudo mesmo se algo falhar no meio: nenhum banco lw_test_e2e_* fica para trás
  await Promise.allSettled(bridges.splice(0).map((b) => b.dispose()));
  const closed = await Promise.allSettled([world?.close(), lateWorld?.close()]);
  const failed = closed.find((r): r is PromiseRejectedResult => r.status === 'rejected');
  if (failed) throw failed.reason;
});

/** Como o domínio faz (ledger B3): pedido + comando + ligação numa transação. */
async function charge(amountUnits = 25, w: TestWorld = world) {
  return withTransaction(w.db.pool, async (client) => {
    const { request, command } = await requestChargePlayer(client, {
      idempotency_key: `e2e:${randomUUID()}`,
      citizenid: PLAYER,
      account: { account_id: w === world ? npcAccountId : lateNpcAccountId },
      amount_cents: amountUnits * 100,
      reason: 'Corrida E2E',
      caused_by: `task:${randomUUID()}`,
      virtual_time: new Date('2030-01-01T12:00:00Z'),
    });
    const cmd = await enqueueCommand(client, { ...command, causedBy: `money_request:${request.id}` });
    await linkMoneyRequestCommand(client, request.id, cmd.id);
    return { requestId: request.id, commandId: cmd.id, key: command.payload.idempotency_key };
  });
}

const requestStatus = async (id: string, w: TestWorld = world) =>
  (await getMoneyRequest(w.db.pool, { request_id: id }))?.status;

async function commandRow(id: string, w: TestWorld = world) {
  const { rows } = await w.db.pool.query(
    'SELECT status, result, reconciliation, delivery_count FROM bridge_commands WHERE id = $1',
    [id],
  );
  return rows[0];
}

async function ledgerTransactionsFor(requestId: string): Promise<number> {
  const r = await getMoneyRequest(world.db.pool, { request_id: requestId });
  return r?.ledger_transaction_id ? 1 : 0;
}

describe('E2E: cobrança de jogador através do ledger', () => {
  it('ok: o pedido confirma, o resultado reenviado é duplicate e o jogador paga uma vez só', async () => {
    const bridge = newBridge();
    bridge.script('money.charge_player', (c) => ({ result: bridge.wallet.execute('charge', c.payload), repeat: 3 }));
    bridge.start();
    const before = bridge.wallet.balances.get(PLAYER)!;
    const c = await charge(25);

    await expect.poll(() => requestStatus(c.requestId), { timeout: 10_000 }).toBe('confirmed');
    const reports = await bridge.waitFor(() => (bridge.reportsFor(c.commandId).length === 3 ? bridge.reportsFor(c.commandId) : null));
    expect(reports.map((r) => r.http)).toEqual([200, 200, 200]);
    expect(reports[0]!.response).toMatchObject({ duplicate: false });
    expect(reports[1]!.response).toMatchObject({ duplicate: true });
    expect(bridge.wallet.balances.get(PLAYER)).toBe(before - 2500);
    expect(await ledgerTransactionsFor(c.requestId)).toBe(1);
  });

  it('retryable: player_offline → motor reenfileira com a MESMA chave → jogador volta → confirma', async () => {
    const bridge = newBridge();
    bridge.wallet.online.delete(PLAYER); // 1ª tentativa: jogador offline (ex.: logo após reinício da ponte)
    let first = true;
    bridge.script('money.charge_player', (cmd) => {
      const result = bridge.wallet.execute('charge', cmd.payload);
      if (first) {
        first = false;
        bridge.wallet.online.add(PLAYER); // ...e ele volta antes da reentrega
      }
      return { result };
    });
    bridge.start();
    const c = await charge(10);

    await expect.poll(() => requestStatus(c.requestId), { timeout: 15_000 }).toBe('confirmed');
    expect(bridge.reportsFor(c.commandId)[0]!.body).toMatchObject({ status: 'rejected', detail: 'player_offline' });
    const r = await getMoneyRequest(world.db.pool, { request_id: c.requestId });
    expect(r!.retry_count).toBe(1);
    expect(r!.command_id).not.toBe(c.commandId);
    // a reentrega é um comando NOVO com a MESMA idempotency_key; só um movimento na carteira
    const sameKey = bridge.received.filter((x) => x.payload.idempotency_key === c.key);
    expect(new Set(sameKey.map((x) => x.id)).size).toBe(2);
    expect(bridge.wallet.moves.filter((m) => m.key === c.key)).toHaveLength(1);
  });

  it('uncertain: failed com data.uncertain deixa o pedido para conciliação (nada lançado)', async () => {
    const bridge = newBridge();
    bridge.script('money.charge_player', () => ({
      result: { status: 'failed', detail: 'crash no meio', data: { charged: false, uncertain: true } },
    }));
    bridge.start();
    const c = await charge(5);
    await expect.poll(() => requestStatus(c.requestId), { timeout: 10_000 }).toBe('uncertain');
    expect(await ledgerTransactionsFor(c.requestId)).toBe(0);
  });

  it('resultado divergente para comando já finalizado → 409 e o primeiro vale', async () => {
    const bridge = newBridge();
    bridge.script('money.charge_player', (cmd) => ({
      result: bridge.wallet.execute('charge', cmd.payload),
      divergent: { status: 'failed', detail: 'outro', data: { charged: false } },
    }));
    bridge.start();
    const c = await charge(3);
    const reports = await bridge.waitFor(() => (bridge.reportsFor(c.commandId).length === 2 ? bridge.reportsFor(c.commandId) : null));
    expect(reports.map((r) => r.http)).toEqual([200, 409]);
    expect(await requestStatus(c.requestId)).toBe('confirmed');
  });
});

describe('E2E: eventos', () => {
  it('reenvio do mesmo lote volta como duplicates e não grava de novo', async () => {
    const bridge = newBridge();
    const loaded = bridge.event('player.loaded', FakeBridge.playerLoaded({ citizenid: PLAYER, name: 'Jogador E2E', phone_number: '5550001' }));
    const pos = bridge.event('player.position', FakeBridge.playerPosition({ citizenid: PLAYER, coords: { x: 1, y: 2, z: 3 } }));
    const sms = bridge.event(
      'phone.message.inbound',
      FakeBridge.phoneInbound({ from_citizenid: PLAYER, from_number: '5550001', to_number: '5550100001', text: 'Oi Carlos' }),
    );
    const npc = bridge.event(
      'npc.entity.state',
      bridge.npcState({ citizen_id: randomUUID(), task_id: randomUUID(), state: 'materialized' }),
    );
    const batch = [loaded, pos, sms, npc];

    const first = await bridge.sendEvents(batch);
    expect(first.accepted.sort()).toEqual(batch.map((e) => e.id).sort());
    const again = await bridge.sendEvents(batch);
    expect(again.accepted).toEqual([]);
    expect(again.duplicates.sort()).toEqual(batch.map((e) => e.id).sort());

    const { rows } = await world.db.pool.query('SELECT count(*)::int AS n FROM world_events WHERE id = ANY($1)', [
      batch.map((e) => e.id),
    ]);
    expect(rows[0].n).toBe(4);
  });

  it('evento inválido é rejected (definitivo) sem derrubar o lote', async () => {
    const bridge = newBridge();
    const ok = bridge.event('player.dropped', { citizenid: PLAYER, reason: 'quit' });
    const bad = bridge.event('player.position', { citizenid: PLAYER }); // sem coords
    const res = await bridge.sendEvents([ok, bad]);
    expect(res.accepted).toEqual([ok.id]);
    expect(res.rejected.map((r) => r.id)).toEqual([bad.id]);
  });
});

describe('E2E: reinícios', () => {
  it('motor reinicia com o resultado em voo: a ponte reenvia até gravar e o pedido confirma', async () => {
    const bridge = newBridge();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    bridge.script('money.charge_player', async (cmd): Promise<Plan> => {
      await gate; // segura o resultado até o motor cair
      return { result: bridge.wallet.execute('charge', cmd.payload) };
    });
    bridge.start();
    const c = await charge(7);
    await bridge.waitFor(() => bridge.executed.some((x) => x.id === c.commandId));

    await world.stopEngine(); // motor cai com o comando entregue e sem resultado
    release(); // a ponte tenta reportar com o motor fora (erro de rede → reenvia)
    await new Promise((r) => setTimeout(r, 300));
    await world.startAgain();

    await expect.poll(() => requestStatus(c.requestId), { timeout: 15_000 }).toBe('confirmed');
    expect(bridge.wallet.moves.filter((m) => m.key === c.key)).toHaveLength(1);
    // long-poll voltou sozinho: um comando novo depois do reinício também é atendido
    const c2 = await charge(1);
    await expect.poll(() => requestStatus(c2.requestId), { timeout: 15_000 }).toBe('confirmed');
  });

  it('ponte reinicia no meio: after=0, o motor reentrega o pendente e a ponte NÃO reexecuta', async () => {
    const bridge = newBridge();
    // resultado demora 3 s: o reinício acontece com o comando entregue e ainda pendente no motor
    bridge.script('money.charge_player', (cmd) => ({ result: bridge.wallet.execute('charge', cmd.payload), delayMs: 3000 }));
    bridge.start();
    const c = await charge(2);
    await bridge.waitFor(() => bridge.executed.some((x) => x.id === c.commandId));
    await bridge.restart(); // perde a memória (after=0); journal e carteira (KVP) ficam

    // prova da reentrega: depois do reinício o motor devolve o pendente (2ª entrega do mesmo id)...
    await bridge.waitFor(() => bridge.received.filter((x) => x.id === c.commandId).length >= 2);
    expect(await requestStatus(c.requestId)).toBe('requested'); // ainda sem resultado
    expect((await commandRow(c.commandId)).delivery_count).toBeGreaterThanOrEqual(2);
    // ...e a ponte não reexecuta: o resultado da 1ª execução chega e confirma
    await expect.poll(() => requestStatus(c.requestId), { timeout: 15_000 }).toBe('confirmed');
    expect(bridge.executed.filter((x) => x.id === c.commandId)).toHaveLength(1);
    expect(bridge.wallet.moves.filter((m) => m.key === c.key)).toHaveLength(1);
  });

  it('ponte CAI com cobrança em execução: a reentrega recebe failed + uncertain e o pedido vai para conciliação', async () => {
    const bridge = newBridge();
    // o dinheiro move na hora (registro "applying" na ponte real) e o resultado se perde no crash
    bridge.script('money.charge_player', (cmd) => ({ result: bridge.wallet.execute('charge', cmd.payload), delayMs: 3000 }));
    bridge.start();
    const c = await charge(6);
    await bridge.waitFor(() => bridge.executed.some((x) => x.id === c.commandId));
    await bridge.restart({ crash: true });

    await expect.poll(() => requestStatus(c.requestId), { timeout: 15_000 }).toBe('uncertain');
    expect(bridge.reportsFor(c.commandId)[0]!.body).toMatchObject({
      status: 'failed',
      data: { charged: false, uncertain: true },
    });
    expect(bridge.executed.filter((x) => x.id === c.commandId)).toHaveLength(1);
    expect(bridge.wallet.moves.filter((m) => m.key === c.key)).toHaveLength(1); // cobrou uma vez; o motor concilia
  });
});

describe('E2E: ponte cai com comando físico em execução', () => {
  it('crash: a reentrega recebe failed bridge_restart e nada é reexecutado', async () => {
    const bridge = newBridge();
    installNpcAutopilot(bridge, { stepMs: 1500 });
    bridge.start();
    const cmd = await withTransaction(world.db.pool, (client) =>
      enqueueCommand(client, {
        type: 'npc.materialize',
        payload: {
          citizen_id: randomUUID(),
          task_id: randomUUID(),
          ped_model: 'a_m_m_business_01',
          relevant_citizenid: PLAYER,
          coords: { x: 10, y: 20, z: 30 },
          heading: 0,
        },
        causedBy: 'test:e2e-crash',
      }),
    );
    await bridge.waitFor(() => bridge.executed.some((x) => x.id === cmd.id));
    await bridge.restart({ crash: true });

    await expect.poll(async () => (await commandRow(cmd.id))?.status, { timeout: 10_000 }).not.toBe('pending');
    expect((await commandRow(cmd.id)).result).toMatchObject({ status: 'failed', detail: 'bridge_restart' });
    expect(bridge.executed.filter((x) => x.id === cmd.id)).toHaveLength(1);
    expect((await commandRow(cmd.id)).delivery_count).toBeGreaterThanOrEqual(2);
  });
});

describe('E2E: resultado tardio vira reconciliação', () => {
  it('teto de execução vence (uncertain); o ok que chega depois é reconciled e o pedido segue uncertain', async () => {
    const bridge = newBridge(lateWorld);
    bridge.script('money.charge_player', (cmd) => ({ result: bridge.wallet.execute('charge', cmd.payload), delayMs: 2500 }));
    bridge.start();
    const c = await charge(4, lateWorld);

    await expect.poll(() => requestStatus(c.requestId, lateWorld), { timeout: 10_000 }).toBe('uncertain');
    const engineFinal = await commandRow(c.commandId, lateWorld);
    expect(engineFinal.result).toMatchObject({ status: 'failed', detail: 'execution_timeout', source: 'engine' });

    const report = await bridge.waitFor(() => bridge.reportsFor(c.commandId)[0]);
    expect(report.http).toBe(200);
    expect(report.response).toMatchObject({ reconciled: true, status: 'ok' });
    const row = await commandRow(c.commandId, lateWorld);
    expect(row.reconciliation).toMatchObject({ status: 'ok', source: 'bridge' });
    expect(await requestStatus(c.requestId, lateWorld)).toBe('uncertain'); // só sai por conciliação manual
  });
});

describe('E2E: ganchos do Carlos (C3)', () => {
  it('autopilot físico responde npc.* com eventos npc.entity.state e resultado ok', async () => {
    const bridge = newBridge();
    installNpcAutopilot(bridge, { stepMs: 10 });
    bridge.start();
    const citizenId = randomUUID();
    const taskId = randomUUID();
    const cmd = await withTransaction(world.db.pool, (client) =>
      enqueueCommand(client, {
        type: 'npc.materialize',
        payload: {
          citizen_id: citizenId,
          task_id: taskId,
          ped_model: 'a_m_m_business_01',
          relevant_citizenid: PLAYER,
          vehicle: { model: 'asea', plate: 'LW 001' },
          coords: { x: 100, y: 200, z: 30 },
          heading: 90,
        },
        causedBy: 'test:e2e-carlos',
      }),
    );
    await expect.poll(async () => (await commandRow(cmd.id))?.status, { timeout: 10_000 }).not.toBe('pending');
    expect((await commandRow(cmd.id)).result).toMatchObject({ status: 'ok' });
    const { rows } = await world.db.pool.query(
      `SELECT payload FROM world_events WHERE type = 'npc.entity.state' AND payload->>'citizen_id' = $1`,
      [citizenId],
    );
    expect(rows.map((r) => r.payload.state)).toEqual(['materialized']);
  });

  it.todo('Carlos: pedido do jogador → decisão → tarefas → npc.materialize/drive_to/wait_for_player (C3)');
  it.todo('Carlos: no_hidden_spawn / stuck → motor replaneja (C4)');
  it.todo('Carlos: corrida cobrada no fim (money.charge_player ligado à tarefa)');
});

describe('E2E: contrato v0.2 (antes bloqueado pelo esquema v0 do motor)', () => {
  it('npc.entity.state v0.2: left_relevance, state_seq crescente, stuck recover:3 com jump', async () => {
    const bridge = newBridge();
    const citizenId = randomUUID();
    const taskId = randomUUID();
    const s1 = bridge.event('npc.entity.state', bridge.npcState({ citizen_id: citizenId, task_id: taskId, state: 'left_relevance' }));
    const s2 = bridge.event(
      'npc.entity.state',
      bridge.npcState({
        citizen_id: citizenId,
        task_id: taskId,
        state: 'stuck',
        detail: 'recover:3',
        extra: { jump: { from: { x: 0, y: 0, z: 30 }, to: { x: 0, y: 60, z: 30 }, distance_m: 60 }, speed_mps: 0 },
      }),
    );
    const res = await bridge.sendEvents([s1, s2]);
    expect(res.accepted).toEqual([s1.id, s2.id]);
    expect(res.rejected).toEqual([]);
    const { rows } = await world.db.pool.query(
      `SELECT payload FROM world_events WHERE payload->>'citizen_id' = $1 ORDER BY ingest_seq`,
      [citizenId],
    );
    expect(rows.map((r) => r.payload.state)).toEqual(['left_relevance', 'stuck']);
    expect(rows[1].payload.state_seq).toBeGreaterThan(rows[0].payload.state_seq);
    expect(rows[1].payload.jump).toMatchObject({ distance_m: 60 });
  });

  it('phone.call.inbound (auto_declined e voice_requested) e SMS só com anexo (has_embed)', async () => {
    const bridge = newBridge();
    const call = { from_citizenid: PLAYER, from_number: '5551234567', to_number: '5550100001' } as const;
    const declined = bridge.event('phone.call.inbound', FakeBridge.phoneCall({ ...call, outcome: 'auto_declined' }));
    const voice = bridge.event('phone.call.inbound', FakeBridge.phoneCall({ ...call, outcome: 'voice_requested' }));
    const photo = bridge.event(
      'phone.message.inbound',
      { ...FakeBridge.phoneInbound({ ...call, text: '' }), has_embed: true, npwd_conversation_id: 7 },
    );
    const noText = bridge.event('phone.message.inbound', FakeBridge.phoneInbound({ ...call, text: '' }));
    const res = await bridge.sendEvents([declined, voice, photo, noText]);
    expect(res.accepted).toEqual([declined.id, voice.id, photo.id]);
    expect(res.rejected.map((r) => r.id)).toEqual([noText.id]);
  });

  it('phone.suggest_contact: o motor enfileira, a ponte responde {shown:true}', async () => {
    const bridge = newBridge();
    bridge.script('phone.suggest_contact', () => ({ result: { status: 'ok', data: { shown: true } } }));
    bridge.start();
    const cmd = await withTransaction(world.db.pool, (client) =>
      enqueueCommand(client, {
        type: 'phone.suggest_contact',
        payload: { to_citizenid: PLAYER, number: '5550100001', display_name: 'Carlos (motorista)' },
        causedBy: 'test:e2e-contato',
      }),
    );
    await expect.poll(async () => (await commandRow(cmd.id))?.status, { timeout: 10_000 }).toBe('ok');
    expect(bridge.received.find((c) => c.id === cmd.id)?.payload).toMatchObject({ number: '5550100001' });
    expect((await commandRow(cmd.id)).result).toMatchObject({ status: 'ok', data: { shown: true } });
  });
});

describe('E2E: conformidade com as regras de validação da ponte real', () => {
  it('todo comando que o motor aceita passa nas regras da ponte (nenhum rejected por formato)', async () => {
    const bridge = newBridge();
    for (const t of ['npc.materialize', 'npc.drive_to', 'npc.wait_for_player', 'npc.dematerialize', 'phone.send_message', 'phone.suggest_contact']) {
      bridge.script(t, () => ({ result: { status: 'ok', data: {} } }));
    }
    bridge.start();
    const ids = { citizen_id: randomUUID(), task_id: randomUUID() };
    const payloads = [
      { type: 'npc.materialize', payload: { ...ids, ped_model: 'a_m_m_business_01', relevant_citizenid: PLAYER, coords: { x: 100, y: 200, z: 30 }, heading: 0, max_snap_m: 250, vehicle: { model: 'asea', plate: 'LW 001', color: { primary: 0, secondary: 1 }, condition: { fuel_pct: 60 } } } },
      { type: 'npc.drive_to', payload: { ...ids, destination: { x: 1, y: 2, z: 3 }, arrive_radius_m: 200, driving_style: 'careful', target_citizenid: PLAYER, passenger_citizenid: PLAYER, park: true, timeout_s: 600 } },
      { type: 'npc.wait_for_player', payload: { ...ids, citizenid: PLAYER, timeout_s: 600, seats: [1, 2, 0] } },
      { type: 'npc.dematerialize', payload: { ...ids, mode: 'when_hidden', timeout_s: 120, away_hint: { x: 1, y: 2, z: 3 } } },
      { type: 'phone.send_message', payload: { from_number: '5550100001', to_citizenid: PLAYER, to_number: '5551234567', text: 'Chego em 5 min\nAbraço' } },
      { type: 'phone.suggest_contact', payload: { to_citizenid: PLAYER, number: '5550100001', display_name: 'Carlos (motorista)', avatar_url: 'https://cdn.exemplo.invalid/c.png' } },
    ] as const;
    const cmds = await withTransaction(world.db.pool, async (client) => {
      const out = [];
      for (const p of payloads) out.push(await enqueueCommand(client, { ...(p as unknown as Parameters<typeof enqueueCommand>[1]), causedBy: 'test:conformidade' }));
      return out;
    });
    for (const c of cmds) await expect.poll(async () => (await commandRow(c.id))?.status, { timeout: 10_000 }).toBe('ok');
    expect(bridge.rejectedByRules).toEqual([]);
  });

  it('payload que não passou pelo validador do motor é recusado pela ponte com o mesmo detail da ponte real', async () => {
    const bridge = newBridge();
    bridge.start();
    // INSERT direto (sem enqueueCommand): to_number é número de NPC
    const { rows } = await world.db.pool.query<{ id: string }>(
      `INSERT INTO bridge_commands (type, payload, caused_by) VALUES ('phone.send_message', $1, 'test:direto') RETURNING id`,
      [JSON.stringify({ from_number: '5550100001', to_citizenid: PLAYER, to_number: '5550100002', text: 'oi' })],
    );
    const id = rows[0]!.id;
    await expect.poll(async () => (await commandRow(id))?.status, { timeout: 10_000 }).toBe('rejected');
    expect((await commandRow(id)).result).toMatchObject({ status: 'rejected', detail: 'invalid_to_number' });
    expect(bridge.rejectedByRules).toEqual([{ id, type: 'phone.send_message', detail: 'invalid_to_number' }]);
  });
});

// ---------------------------------------------------------------------------
// Máquina de estados física da ponte real (bridge-fsm.ts, porta do fsm.lua)
// ---------------------------------------------------------------------------
describe('E2E: FSM física da ponte (um comando por cidadão, recusa por estado)', () => {
  const npcIds = () => ({ citizen_id: randomUUID(), task_id: randomUUID() });
  const materialize = (ids: { citizen_id: string; task_id: string }) => ({
    type: 'npc.materialize' as const,
    payload: { ...ids, ped_model: 'a_m_m_business_01', relevant_citizenid: PLAYER, coords: { x: 100, y: 200, z: 30 }, heading: 0 },
    causedBy: 'test:fsm',
  });
  const driveTo = (ids: { citizen_id: string; task_id: string }) => ({
    type: 'npc.drive_to' as const,
    payload: { ...ids, destination: { x: 300, y: 400, z: 30 }, arrive_radius_m: 25, driving_style: 'normal' as const },
    causedBy: 'test:fsm',
  });
  const enqueue = (c: Parameters<typeof enqueueCommand>[1]) => withTransaction(world.db.pool, (client) => enqueueCommand(client, c));
  const finalOf = async (id: string) => {
    await expect.poll(async () => (await commandRow(id))?.status, { timeout: 10_000 }).not.toBe('pending');
    return (await commandRow(id)).result;
  };

  it('drive_to enquanto o materialize ainda cria a entidade → rejected invalid_state (como a ponte real)', async () => {
    const bridge = newBridge();
    installNpcAutopilot(bridge, { stepMs: 800 });
    bridge.start();
    const ids = npcIds();
    const m = await enqueue(materialize(ids));
    await bridge.waitFor(() => bridge.physical.stateOf(ids.citizen_id) === 'spawning');
    const d = await enqueue(driveTo(ids));
    expect(await finalOf(d.id)).toMatchObject({ status: 'rejected', detail: 'invalid_state' });
    expect(await finalOf(m.id)).toMatchObject({ status: 'ok' }); // a recusa não derruba o materialize
    // depois de materializado, o mesmo drive_to (comando novo) é aceito
    const d2 = await enqueue(driveTo(ids));
    expect(await finalOf(d2.id)).toMatchObject({ status: 'ok', data: { parked: false } });
    const { rows } = await world.db.pool.query(
      `SELECT payload->>'state' AS s FROM world_events WHERE type = 'npc.entity.state' AND payload->>'citizen_id' = $1 ORDER BY ingest_seq`,
      [ids.citizen_id],
    );
    expect(rows.map((r) => r.s)).toEqual(['materialized', 'en_route', 'arrived']);
  });

  it('drive_to sem entidade → rejected not_materialized; dematerialize sem entidade → ok already_gone', async () => {
    const bridge = newBridge();
    bridge.start();
    const ids = npcIds();
    expect(await finalOf((await enqueue(driveTo(ids))).id)).toMatchObject({ status: 'rejected', detail: 'not_materialized' });
    const g = await enqueue({ type: 'npc.dematerialize', payload: ids, causedBy: 'test:fsm' });
    expect(await finalOf(g.id)).toMatchObject({ status: 'ok', detail: 'already_gone', data: { hidden: true } });
  });

  it('um comando físico por cidadão: o novo encerra o anterior com failed superseded', async () => {
    const bridge = newBridge();
    installNpcAutopilot(bridge, { stepMs: 50 });
    bridge.physical.configure({ delayMs: { 'npc.drive_to': 3000 } });
    bridge.start();
    const ids = npcIds();
    expect(await finalOf((await enqueue(materialize(ids))).id)).toMatchObject({ status: 'ok' });
    const first = await enqueue(driveTo(ids));
    await bridge.waitFor(() => bridge.physical.stateOf(ids.citizen_id) === 'driving');
    const stop = await enqueue({ type: 'npc.dematerialize', payload: ids, causedBy: 'test:fsm' });
    expect(await finalOf(first.id)).toMatchObject({ status: 'failed', detail: 'superseded' });
    expect(await finalOf(stop.id)).toMatchObject({ status: 'ok', data: { hidden: true } });
    expect(bridge.physical.stateOf(ids.citizen_id)).toBe('idle');
  });

  it('desfecho forçado: stuck deixa o NPC terminal (FAILED) e drive_to seguinte é invalid_state', async () => {
    const bridge = newBridge();
    installNpcAutopilot(bridge, {
      stepMs: 50,
      outcome: (cmd) => (cmd.type === 'npc.drive_to' ? { event: 'stuck' } : undefined),
    });
    bridge.start();
    const ids = npcIds();
    await finalOf((await enqueue(materialize(ids))).id);
    expect(await finalOf((await enqueue(driveTo(ids))).id)).toMatchObject({ status: 'failed', detail: 'stuck' });
    expect(bridge.physical.stateOf(ids.citizen_id)).toBe('failed');
    expect(await finalOf((await enqueue(driveTo(ids))).id)).toMatchObject({ status: 'rejected', detail: 'invalid_state' });
  });
});

// ---------------------------------------------------------------------------
// Slice do Carlos: TaskEngine real (C3) + FakeBridge com a FSM da ponte
// ---------------------------------------------------------------------------
describe('E2E: PICKUP_PLAYER pelo motor de tarefas contra a FSM da ponte', () => {
  /**
   * Achado da revisão do #33, corrigido no #35: o TaskEngine encadeia os comandos físicos pelos
   * resultados (drive_to só depois do `ok` do materialize), então a ponte não recusa por estado.
   *
   * Comportamento esperado: o drive_to do PICKUP nunca é recusado por estado e a tarefa chega em
   * `arrived` com o NPC parado no ponto de encontro.
   */
  it('PICKUP aceito → materialize e depois drive_to → drive_to NÃO é recusado e a tarefa chega', async () => {
    const { TaskEngine } = await import('../../src/tasks/TaskEngine.js');
    const { seedCarlos, SEED_IDS } = await import('../../src/seed/carlos.js');
    const { seedSlicePlaces } = await import('../../src/seed/slice-places.js');
    const { pino } = await import('pino');
    const engine = world.engine;
    const tasks = new TaskEngine({ clock: engine.clock, logger: pino({ level: 'silent' }) });
    // O runtime (#28) já registra um TaskEngine nos registros do motor; este só grava o plano.
    await seedCarlos(world.db.pool).catch(() => undefined);
    await seedSlicePlaces(world.db.pool).catch(() => undefined);

    const bridge = newBridge();
    installNpcAutopilot(bridge, { stepMs: 500 }); // materialize leva 500 ms: drive_to chega no meio
    bridge.start();

    const requester = (
      await world.db.pool.query<{ id: string }>(
        `INSERT INTO citizens (kind, first_name, qbox_citizenid, phone_number) VALUES ('player', 'Jogador', $1, $2) RETURNING id`,
        [`PK${randomUUID().slice(0, 8).toUpperCase().replace(/-/g, '')}`, `4155${String(Math.floor(Math.random() * 1e6)).padStart(6, '0')}`],
      )
    ).rows[0]!.id;
    const npc = randomUUID();
    await insertNpc(world.db.pool, {
      id: npc,
      first_name: 'Carlos',
      last_name: 'E2E',
      logical_position: { kind: 'at_place', place_id: SEED_IDS.places.ramosHome },
      position_caused_by: 'seed:e2e',
      position_updated_at: new Date(),
      phone_number: `5550${String(Math.floor(Math.random() * 1e6)).padStart(6, '0')}`,
    });
    await world.db.pool.query(`INSERT INTO vehicles (owner_citizen_id, model, plate, state) VALUES ($1, 'asea', $2, 'ok')`, [
      npc,
      randomUUID().slice(0, 6).toUpperCase(),
    ]);
    const [pickupTask] = await withTransaction(world.db.pool, (client) =>
      tasks.insertPlan(client, {
        npc_citizen_id: npc,
        requester_citizen_id: requester,
        requester_label: 'chefe',
        decision_id: null,
        caused_by: `event:${randomUUID()}`,
        transition_caused_by: `decision:${randomUUID()}`,
        plan: [
          {
            seq: 0,
            intent_index: 0,
            type: 'PICKUP_PLAYER',
            is_movement: true,
            initial_status: 'accepted',
            start_condition: null,
            params: {
              pickup: { kind: 'place', place_id: SEED_IDS.places.cityHall, code: 'city_hall', label: 'Prefeitura', coords: { x: -265.0, y: -963.6, z: 31.2 }, heading: 0 },
              requester_citizen_id: requester,
            },
            eta_minutes: 10,
            deadline_virtual: new Date(engine.clock.nowMs() + 120 * 60_000).toISOString(),
          } as never,
        ],
      }),
    );

    // #30: o NPC está em casa, longe da Prefeitura — parte em viagem abstrata, sem comando físico.
    expect(
      (await world.db.pool.query(`SELECT count(*)::int AS n FROM bridge_commands WHERE task_id = $1 AND type LIKE 'npc.%'`, [pickupTask])).rows[0].n,
    ).toBe(0);
    const pos = (await world.db.pool.query('SELECT logical_position FROM citizens WHERE id = $1', [npc])).rows[0].logical_position;
    expect(pos).toMatchObject({ kind: 'in_transit', to: SEED_IDS.places.cityHall });
    // Jogador na Prefeitura (posição fresca) e tick rápido 15 min virtuais depois: chegou ao
    // embarque, no raio → npc.materialize.
    const cid = (await world.db.pool.query('SELECT qbox_citizenid FROM citizens WHERE id = $1', [requester])).rows[0].qbox_citizenid;
    await world.db.pool.query(
      `INSERT INTO world_events (id, type, payload, occurred_at) VALUES ($1, 'player.position', $2::jsonb, now())`,
      [randomUUID(), JSON.stringify({ citizenid: cid, coords: { x: -265.0, y: -963.6, z: 31.2 }, heading: 0 })],
    );
    // Tick 15 min virtuais depois: o relógio persistido acompanha (como o agendador faria).
    const later = new Date(engine.clock.nowMs() + 15 * 60_000);
    await world.db.pool.query('UPDATE world_clock SET virtual_time = GREATEST(virtual_time, $1) WHERE id', [later]);
    await withTransaction(world.db.pool, (client) => tasks.advanceTravel(client, later, `tick:fast:e2e-${randomUUID()}`));

    // o drive_to do PICKUP é respondido pela ponte...
    const drive = await bridge.waitFor(async () => {
      const { rows } = await world.db.pool.query(
        `SELECT id, status, result FROM bridge_commands WHERE task_id = $1 AND type = 'npc.drive_to' AND status <> 'pending'`,
        [pickupTask],
      );
      return rows[0];
    }, 15_000);
    // ...e NÃO pode ser recusado por estado (hoje é: rejected invalid_state)
    expect(drive.result).not.toMatchObject({ status: 'rejected', detail: 'invalid_state' });
    await expect
      .poll(async () => (await world.db.pool.query('SELECT status FROM tasks WHERE id = $1', [pickupTask])).rows[0]?.status, {
        timeout: 15_000,
      })
      .toMatch(/^(arrived|in_progress|completed)$/);
  });

  /**
   * Re-revisão do #30: uma queda da ponte com o drive_to em execução gera dois sinais do mesmo
   * episódio (evento dematerialized{bridge_restart} e failed bridge_restart na reentrega). O
   * PICKUP volta à viagem abstrata contando UMA tentativa.
   */
  it('queda da ponte (restart crash) com o drive_to em execução: PICKUP volta ao abstrato com attempts 1', async () => {
    const { TaskEngine } = await import('../../src/tasks/TaskEngine.js');
    const { seedCarlos, SEED_IDS } = await import('../../src/seed/carlos.js');
    const { seedSlicePlaces } = await import('../../src/seed/slice-places.js');
    const { pino } = await import('pino');
    const engine = world.engine;
    const tasks = new TaskEngine({ clock: engine.clock, logger: pino({ level: 'silent' }) });
    await seedCarlos(world.db.pool).catch(() => undefined);
    await seedSlicePlaces(world.db.pool).catch(() => undefined);

    const bridge = newBridge();
    installNpcAutopilot(bridge, { stepMs: 300 });
    bridge.physical.configure({ delayMs: { 'npc.drive_to': 60_000 } }); // fica em execução
    bridge.start();

    const cid = `PR${randomUUID().slice(0, 8).toUpperCase().replace(/-/g, '')}`;
    const requester = (
      await world.db.pool.query<{ id: string }>(
        `INSERT INTO citizens (kind, first_name, qbox_citizenid, phone_number) VALUES ('player', 'Jogador', $1, $2) RETURNING id`,
        [cid, `4155${String(Math.floor(Math.random() * 1e6)).padStart(6, '0')}`],
      )
    ).rows[0]!.id;
    await world.db.pool.query(
      `INSERT INTO world_events (id, type, payload, occurred_at) VALUES ($1, 'player.position', $2::jsonb, now())`,
      [randomUUID(), JSON.stringify({ citizenid: cid, coords: { x: -265.0, y: -963.6, z: 31.2 }, heading: 0 })],
    );
    const npc = randomUUID();
    await insertNpc(world.db.pool, {
      id: npc,
      first_name: 'Carlos',
      last_name: 'E2E',
      logical_position: { kind: 'at_place', place_id: SEED_IDS.places.cityHall },
      position_caused_by: 'seed:e2e',
      position_updated_at: new Date(),
      phone_number: `5550${String(Math.floor(Math.random() * 1e6)).padStart(6, '0')}`,
    });
    await world.db.pool.query(`INSERT INTO vehicles (owner_citizen_id, model, plate, state) VALUES ($1, 'asea', $2, 'ok')`, [
      npc,
      randomUUID().slice(0, 6).toUpperCase(),
    ]);
    const [pickupTask] = await withTransaction(world.db.pool, (client) =>
      tasks.insertPlan(client, {
        npc_citizen_id: npc,
        requester_citizen_id: requester,
        requester_label: 'chefe',
        decision_id: null,
        caused_by: `event:${randomUUID()}`,
        transition_caused_by: `decision:${randomUUID()}`,
        plan: [
          {
            seq: 0,
            intent_index: 0,
            type: 'PICKUP_PLAYER',
            is_movement: true,
            initial_status: 'accepted',
            start_condition: null,
            params: {
              pickup: { kind: 'place', place_id: SEED_IDS.places.cityHall, code: 'city_hall', label: 'Prefeitura', coords: { x: -265.0, y: -963.6, z: 31.2 }, heading: 0 },
              requester_citizen_id: requester,
            },
            eta_minutes: 10,
            deadline_virtual: new Date(engine.clock.nowMs() + 120 * 60_000).toISOString(),
          } as never,
        ],
      }),
    );
    // NPC já no embarque: materialize → ok → drive_to (em execução).
    await bridge.waitFor(async () => {
      const { rows } = await world.db.pool.query(
        `SELECT 1 FROM bridge_commands WHERE task_id = $1 AND type = 'npc.drive_to'`,
        [pickupTask],
      );
      return rows[0];
    }, 10_000);
    await new Promise((r) => setTimeout(r, 300)); // a ponte pega o drive_to
    await bridge.restart({ crash: true });
    // Os dois sinais chegam: o evento do start e o failed bridge_restart da reentrega.
    await bridge.waitFor(async () => {
      const { rows } = await world.db.pool.query(
        `SELECT 1 FROM bridge_commands WHERE task_id = $1 AND type = 'npc.drive_to' AND status <> 'pending'`,
        [pickupTask],
      );
      return rows[0];
    }, 15_000);
    await expect
      .poll(async () => (await world.db.pool.query(`SELECT params->>'physical' AS p FROM tasks WHERE id = $1`, [pickupTask])).rows[0].p, {
        timeout: 10_000,
      })
      .toBe('dematerialized');
    await new Promise((r) => setTimeout(r, 500));
    const t = (await world.db.pool.query('SELECT status, attempts FROM tasks WHERE id = $1', [pickupTask])).rows[0];
    expect(t).toEqual({ status: 'en_route', attempts: 1 });
    // Os dois sinais da mesma queda de fato chegaram.
    const drv = (await world.db.pool.query(`SELECT result FROM bridge_commands WHERE task_id = $1 AND type = 'npc.drive_to'`, [pickupTask])).rows[0];
    expect(drv.result).toMatchObject({ status: 'failed', detail: 'bridge_restart' });
    const ev = await world.db.pool.query(
      `SELECT 1 FROM world_events WHERE type = 'npc.entity.state' AND payload->>'citizen_id' = $1 AND payload->>'state' = 'dematerialized'`,
      [npc],
    );
    expect(ev.rowCount).toBeGreaterThanOrEqual(1);
    await bridge.stop();
  });
});
