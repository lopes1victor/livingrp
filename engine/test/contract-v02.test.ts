import { randomUUID } from 'node:crypto';
import { connect } from 'node:net';
import type { AddressInfo } from 'node:net';
import { pino } from 'pino';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  checkResultData,
  classifyNpcStateDetail,
  commandPayloadSchemas,
  NPC_ENTITY_STATES,
} from '../src/bridge/contract.js';
import { enqueueCommand } from '../src/commands/outbox.js';
import { validateEvent } from '../src/events/ingest.js';
import { buildApp } from '../src/http/app.js';
import { runMigrations } from '../src/migrate.js';
import { createTestDatabase, type TestDatabase } from './helpers/db.js';

const coords = { x: 1, y: 2, z: 3 };
const ev = (type: string, payload: Record<string, unknown>) => ({
  id: randomUUID(),
  type,
  occurred_at: '2026-12-03T04:20:00Z',
  payload,
});
const accepted = (type: string, payload: Record<string, unknown>) => validateEvent(ev(type, payload));

describe('contrato v0.2 — eventos (ponte → motor)', () => {
  const npc = (extra: Record<string, unknown> = {}) => ({
    citizen_id: randomUUID(),
    task_id: randomUUID(),
    state: 'arrived',
    coords,
    heading: 0,
    ...extra,
  });

  it('npc.entity.state v0 (sem state_seq) continua aceito', () => {
    expect(accepted('npc.entity.state', npc())).toMatchObject({ ok: true });
  });

  it('npc.entity.state v0.2 completo: state_seq, left_relevance, jump, seat, speed, distância', () => {
    const r = accepted(
      'npc.entity.state',
      npc({
        state: 'stuck',
        command_id: randomUUID(),
        detail: 'recover:3',
        state_seq: 1796271600123,
        speed_mps: 0.2,
        distance_remaining_m: 420.5,
        jump: { from: coords, to: { x: 60, y: 2, z: 3 }, distance_m: 59 },
      }),
    );
    expect(r).toMatchObject({ ok: true, event: { payload: { state_seq: 1796271600123, jump: { distance_m: 59 } } } });
    expect(accepted('npc.entity.state', npc({ state: 'left_relevance' }))).toMatchObject({ ok: true });
    expect(accepted('npc.entity.state', npc({ state: 'player_entered_vehicle', citizenid: 'ABC123', seat: 1 }))).toMatchObject({
      ok: true,
    });
    expect(NPC_ENTITY_STATES).toContain('left_relevance');
  });

  it('npc.entity.state: valores fora do contrato são rejeitados; campo desconhecido é descartado', () => {
    expect(accepted('npc.entity.state', npc({ state_seq: -1 }))).toMatchObject({ ok: false });
    expect(accepted('npc.entity.state', npc({ seat: 9 }))).toMatchObject({ ok: false });
    expect(accepted('npc.entity.state', npc({ jump: { from: coords } }))).toMatchObject({ ok: false });
    expect(accepted('npc.entity.state', npc({ state: 'teleported' }))).toMatchObject({ ok: false });
    const r = accepted('npc.entity.state', npc({ campo_futuro: 1 }));
    expect(r.ok && 'campo_futuro' in r.event.payload).toBe(false);
  });

  const inbound = (extra: Record<string, unknown> = {}) => ({
    from_citizenid: 'ABC123',
    from_number: '5551234567',
    to_number: '5550100001',
    text: 'Carlos, me busca?',
    ...extra,
  });

  it('phone.message.inbound: v0 (npwd_message_id, sem has_embed) e v0.1 (npwd_conversation_id, has_embed)', () => {
    const v0 = accepted('phone.message.inbound', inbound({ npwd_message_id: 42 }));
    expect(v0).toMatchObject({ ok: true, event: { payload: { has_embed: false, npwd_message_id: 42 } } });
    expect(accepted('phone.message.inbound', inbound({ npwd_conversation_id: 7, has_embed: false }))).toMatchObject({ ok: true });
  });

  it('phone.message.inbound: texto vazio só com has_embed', () => {
    expect(accepted('phone.message.inbound', inbound({ text: '', has_embed: true }))).toMatchObject({ ok: true });
    expect(accepted('phone.message.inbound', inbound({ text: '' }))).toMatchObject({ ok: false });
  });

  it('phone.call.inbound: auto_declined e voice_requested; outros resultados ainda não', () => {
    const call = (outcome: string) =>
      accepted('phone.call.inbound', { from_citizenid: 'ABC123', from_number: '5551234567', to_number: '5550100001', outcome });
    expect(call('auto_declined')).toMatchObject({ ok: true });
    expect(call('voice_requested')).toMatchObject({ ok: true });
    expect(call('answered')).toMatchObject({ ok: false });
  });

  it('classifyNpcStateDetail lê os códigos padronizados', () => {
    expect(classifyNpcStateDetail('bridge_restart')).toEqual({ kind: 'known', code: 'bridge_restart' });
    expect(classifyNpcStateDetail('recover:2')).toEqual({ kind: 'recover', step: 2, skipped: false });
    expect(classifyNpcStateDetail('recover:3:skipped')).toEqual({ kind: 'recover', step: 3, skipped: true });
    expect(classifyNpcStateDetail('algo_novo')).toEqual({ kind: 'unknown', text: 'algo_novo' });
    expect(classifyNpcStateDetail(undefined)).toEqual({ kind: 'none' });
  });
});

describe('contrato v0.2 — comandos (motor → ponte)', () => {
  const parse = <T extends keyof typeof commandPayloadSchemas>(type: T, p: unknown) =>
    commandPayloadSchemas[type].safeParse(p).success;
  const base = () => ({ citizen_id: randomUUID(), task_id: randomUUID() });

  it('npc.materialize exige relevant_citizenid (a ponte v0.2 recusa sem); aceita os campos novos', () => {
    const v0 = { ...base(), ped_model: 'a_m_m_business_01', coords, heading: 0 };
    expect(parse('npc.materialize', v0)).toBe(false);
    expect(
      parse('npc.materialize', {
        ...v0,
        relevant_citizenid: 'ABC123',
        max_snap_m: 250,
        vehicle: {
          model: 'asea',
          plate: 'LW 001',
          color: { primary: 0, secondary: 1 },
          condition: { fuel_pct: 60, engine_health: 900, body_health: 800 },
        },
      }),
    ).toBe(true);
    // limites de formato da ponte
    expect(parse('npc.materialize', { ...v0, relevant_citizenid: 'A', vehicle: { model: 'asea', plate: 'ABCDEFGHI' } })).toBe(false);
    expect(parse('npc.materialize', { ...v0, relevant_citizenid: 'A', ped_model: 'a_m; os.exit()' })).toBe(false);
    expect(parse('npc.materialize', { ...v0, relevant_citizenid: 'A', vehicle: { model: 'asea', plate: 'X', condition: { fuel_pct: 150 } } })).toBe(
      false,
    );
  });

  it('npc.drive_to: payload v0 continua válido; campos v0.2 opcionais; raio até 200 m', () => {
    const v0 = { ...base(), destination: coords, arrive_radius_m: 25, driving_style: 'normal' };
    expect(parse('npc.drive_to', v0)).toBe(true);
    expect(parse('npc.drive_to', { ...base(), destination: coords })).toBe(true);
    expect(parse('npc.drive_to', { ...v0, passenger_citizenid: 'ABC123', park: true, timeout_s: 600, target_citizenid: 'X' })).toBe(true);
    expect(parse('npc.drive_to', { ...v0, arrive_radius_m: 500 })).toBe(false);
  });

  it('npc.wait_for_player: timeout 1..600 e seats sem o banco do motorista', () => {
    const w = { ...base(), citizenid: 'ABC123', timeout_s: 60 };
    expect(parse('npc.wait_for_player', w)).toBe(true);
    expect(parse('npc.wait_for_player', { ...w, seats: [1, 2, 0] })).toBe(true);
    expect(parse('npc.wait_for_player', { ...w, seats: [-1] })).toBe(false);
    expect(parse('npc.wait_for_player', { ...w, timeout_s: 3600 })).toBe(false);
  });

  it('npc.dematerialize: v0 (só ids) e v0.2 (mode, timeout_s, away_hint)', () => {
    expect(parse('npc.dematerialize', base())).toBe(true);
    expect(parse('npc.dematerialize', { ...base(), mode: 'now', timeout_s: 30, away_hint: coords })).toBe(true);
    expect(parse('npc.dematerialize', { ...base(), mode: 'explode' })).toBe(false);
  });

  it('phone.send_message: to_number obrigatório, from_number de NPC (§4), texto 1..500', () => {
    const m = { from_number: '5550100001', to_citizenid: 'ABC123', to_number: '5551234567', text: 'Chego em 5 min' };
    expect(parse('phone.send_message', m)).toBe(true);
    const { to_number: _omit, ...v0 } = m;
    expect(parse('phone.send_message', v0)).toBe(false);
    expect(parse('phone.send_message', { ...m, from_number: '555-0199' })).toBe(false);
    expect(parse('phone.send_message', { ...m, text: 'x'.repeat(501) })).toBe(false);
  });

  it('phone.suggest_contact: número de NPC, nome em uma linha, avatar só https', () => {
    const s = { to_citizenid: 'ABC123', number: '5550100001', display_name: 'Carlos (motorista)' };
    expect(parse('phone.suggest_contact', s)).toBe(true);
    expect(parse('phone.suggest_contact', { ...s, avatar_url: 'https://exemplo.invalid/c.png' })).toBe(true);
    expect(parse('phone.suggest_contact', { ...s, avatar_url: 'http://exemplo.invalid/c.png' })).toBe(false);
    expect(parse('phone.suggest_contact', { ...s, display_name: 'Carlos\nhack' })).toBe(false);
    expect(parse('phone.suggest_contact', { ...s, number: '5551234567' })).toBe(false);
  });

  describe('mesmas regras de formato da ponte (lw_bridge)', () => {
    const m = { from_number: '5550100001', to_citizenid: 'ABC123', to_number: '5551234567', text: 'oi' };
    const s = { to_citizenid: 'ABC123', number: '5550100001', display_name: 'Carlos' };

    it('citizenid dos comandos: alfanumérico, até 32 (validate.citizenid)', () => {
      expect(parse('phone.send_message', { ...m, to_citizenid: 'A'.repeat(32) })).toBe(true);
      expect(parse('phone.send_message', { ...m, to_citizenid: 'A'.repeat(33) })).toBe(false);
      expect(parse('phone.send_message', { ...m, to_citizenid: 'ABC-123' })).toBe(false);
      expect(parse('money.charge_player', {
        citizenid: 'ABC 123', account: 'bank', amount_cents: 100, reason: 'r', idempotency_key: 'k',
      })).toBe(false);
      const w = { citizen_id: randomUUID(), task_id: randomUUID(), timeout_s: 60 };
      expect(parse('npc.wait_for_player', { ...w, citizenid: 'ABC123' })).toBe(true);
      expect(parse('npc.wait_for_player', { ...w, citizenid: 'ABC_123' })).toBe(false);
    });

    it('max_snap_m até 250 (lw_npc_max_snap_m)', () => {
      const v = { citizen_id: randomUUID(), task_id: randomUUID(), ped_model: 'a_m_m_business_01', relevant_citizenid: 'ABC123', coords, heading: 0 };
      expect(parse('npc.materialize', { ...v, max_snap_m: 250 })).toBe(true);
      expect(parse('npc.materialize', { ...v, max_snap_m: 251 })).toBe(false);
    });

    it('to_number: 3–15 dígitos canônicos, nunca número de NPC', () => {
      expect(parse('phone.send_message', { ...m, to_number: '123' })).toBe(true);
      expect(parse('phone.send_message', { ...m, to_number: '12' })).toBe(false);
      expect(parse('phone.send_message', { ...m, to_number: '555-123-4567' })).toBe(false);
      expect(parse('phone.send_message', { ...m, to_number: '5550100002' })).toBe(false);
    });

    it('texto: sem caractere de controle (\\n e \\t permitidos), não em branco, limite em caracteres', () => {
      expect(parse('phone.send_message', { ...m, text: 'linha 1\nlinha 2\tok' })).toBe(true);
      expect(parse('phone.send_message', { ...m, text: 'bip\u0007' })).toBe(false);
      expect(parse('phone.send_message', { ...m, text: '   ' })).toBe(false);
      expect(parse('phone.send_message', { ...m, text: '😀'.repeat(500) })).toBe(true); // 500 caracteres, 1000 unidades UTF-16
      expect(parse('phone.suggest_contact', { ...s, display_name: 'Carlos\tTab' })).toBe(false);
      expect(parse('phone.suggest_contact', { ...s, display_name: 'x'.repeat(65) })).toBe(false);
    });

    it('avatar_url: só https:// com caracteres de URL, até 512', () => {
      expect(parse('phone.suggest_contact', { ...s, avatar_url: 'https://cdn.exemplo.invalid/a/b.png?x=1' })).toBe(true);
      expect(parse('phone.suggest_contact', { ...s, avatar_url: 'https://exemplo.invalid/a b.png' })).toBe(false);
      expect(parse('phone.suggest_contact', { ...s, avatar_url: 'https://exemplo.invalid/"><script>' })).toBe(false);
      expect(parse('phone.suggest_contact', { ...s, avatar_url: `https://exemplo.invalid/${'a'.repeat(512)}` })).toBe(false);
    });
  });

  it('data dos resultados ok (só leitura, nunca recusa)', () => {
    expect(checkResultData('npc.materialize', 'ok', { ped_net_id: 1, vehicle_net_id: 2, coords, heading: 0, snapped_m: 12 })).toBeNull();
    expect(checkResultData('npc.materialize', 'ok', {})).not.toBeNull();
    expect(checkResultData('npc.wait_for_player', 'ok', { entered: false })).toBeNull();
    expect(checkResultData('npc.drive_to', 'ok', { coords, heading: 0, parked: true, distance_m: 3 })).toBeNull();
    expect(checkResultData('phone.suggest_contact', 'ok', { shown: true })).toBeNull();
    expect(checkResultData('phone.send_message', 'failed', {})).toBeNull(); // failed: não confere
  });
});

describe('contrato v0.2 — banco e HTTP', () => {
  let db: TestDatabase;
  beforeAll(async () => {
    db = await createTestDatabase('contract_v02');
    await runMigrations(db.pool);
  });
  afterAll(async () => {
    await db?.drop();
  });

  it('phone.suggest_contact é um tipo aceito pelo banco (migração 0013)', async () => {
    const cmd = await enqueueCommand(db.pool, {
      type: 'phone.suggest_contact',
      payload: { to_citizenid: 'ABC123', number: '5550100001', display_name: 'Carlos' },
      causedBy: 'test:v02',
    });
    const { rows } = await db.pool.query('SELECT type, status FROM bridge_commands WHERE id = $1', [cmd.id]);
    expect(rows[0]).toEqual({ type: 'phone.suggest_contact', status: 'pending' });
  });

  it('close() não fica preso por conexão com requisição pela metade (prazo closeGraceMs)', async () => {
    const app = await buildApp({
      config: { LW_BRIDGE_TOKEN: 'token-de-teste-com-mais-de-32-caracteres-0123456789' },
      pool: db.pool,
      logger: pino({ level: 'silent' }),
      closeGraceMs: 300,
    });
    await app.listen({ host: '127.0.0.1', port: 0 });
    const { port } = app.server.address() as AddressInfo;
    // cabeçalho pela metade: para o Node é uma conexão ATIVA (não ociosa)
    const sock = connect(port, '127.0.0.1');
    await new Promise<void>((r) => sock.once('connect', () => r()));
    sock.write('GET /v1/health HTTP/1.1\r\nHost: x\r\n');
    sock.on('error', () => undefined);
    await new Promise((r) => setTimeout(r, 100));
    const t0 = Date.now();
    await app.close();
    expect(Date.now() - t0).toBeLessThan(2000);
    sock.destroy();
  });
});
