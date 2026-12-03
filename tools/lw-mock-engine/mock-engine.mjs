#!/usr/bin/env node
// Mock mínimo do motor Living World (docs/CONTRACT.md v0) para TESTE MANUAL da lw_bridge.
// Sem dependências: `node tools/lw-mock-engine/mock-engine.mjs`.
// NÃO é o motor: não tem banco, ledger nem regras. Guarda tudo em memória e loga no console.
//
// Variáveis: PORT (4100), HOST (127.0.0.1), LW_BRIDGE_TOKEN (dev-token-troque-me).
//
// Rotas do contrato: GET /v1/health, POST /v1/bridge/events, GET /v1/bridge/commands,
//   POST /v1/bridge/commands/:id/result, GET /v1/bridge/npc-numbers.
// Rotas do mock (exigem o mesmo token):
//   POST /mock/commands  { type, payload, deadline_s? }  -> enfileira um comando
//   GET  /mock/state                                    -> eventos, comandos e resultados recebidos
//   POST /mock/npc-numbers { numbers: [...] }           -> troca a lista de números de NPC
//     (padrão: Carlos 5550100001; ou env LW_MOCK_NPC_NUMBERS com o JSON da lista)
import http from 'node:http';
import { randomUUID } from 'node:crypto';

const PORT = Number(process.env.PORT || 4100);
const HOST = process.env.HOST || '127.0.0.1';
const TOKEN = process.env.LW_BRIDGE_TOKEN || 'dev-token-troque-me';

const events = new Map();   // id -> evento
const commands = [];        // { seq, id, type, issued_at, deadline, payload }
const results = new Map();  // id -> resultado
const waiters = new Set();  // long-polls pendentes
let seq = 0;
// Números de NPC (CONTRACT.md §4): 10 dígitos, só números, prefixo 5550.
const DEFAULT_NPC_NUMBERS = [{ number: '5550100001', citizen_id: '0b7a1c52-4a43-4a3f-9d0e-1f2a3b4c5d6e', display_name: 'Carlos' }];
function loadNpcNumbers(raw) {
  if (!raw) return DEFAULT_NPC_NUMBERS;
  try {
    const v = JSON.parse(raw);
    if (Array.isArray(v)) return v;
    console.warn('LW_MOCK_NPC_NUMBERS não é uma lista JSON; usando o Carlos padrão');
  } catch (e) {
    console.warn(`LW_MOCK_NPC_NUMBERS com JSON inválido (${e.message}); usando o Carlos padrão`);
  }
  return DEFAULT_NPC_NUMBERS;
}
let npcNumbers = loadNpcNumbers(process.env.LW_MOCK_NPC_NUMBERS);

const log = (...a) => console.log(new Date().toISOString(), ...a);

function send(res, status, body) {
  const text = JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(text) });
  res.end(text);
}

function readJson(req) {
  return new Promise((resolve) => {
    let raw = '';
    req.on('data', (c) => { raw += c; if (raw.length > 1e6) req.destroy(); });
    req.on('end', () => { try { resolve(JSON.parse(raw || '{}')); } catch { resolve(undefined); } });
  });
}

const authorized = (req) => req.headers.authorization === `Bearer ${TOKEN}`;
const pendingAfter = (after) => commands.filter((c) => c.seq > after && !results.has(c.id));

function wakeWaiters() {
  for (const w of [...waiters]) {
    const list = pendingAfter(w.after);
    if (list.length) { waiters.delete(w); clearTimeout(w.timer); send(w.res, 200, { commands: list }); }
  }
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const path = url.pathname;

  if (req.method === 'GET' && path === '/v1/health') {
    return send(res, 200, { ok: true, version: 'mock-0', virtual_time: new Date().toISOString() });
  }
  if (!authorized(req)) { log('401', req.method, path); return send(res, 401, { error: 'unauthorized' }); }

  if (req.method === 'POST' && path === '/v1/bridge/events') {
    const body = await readJson(req);
    if (!body || !Array.isArray(body.events)) return send(res, 400, { error: 'events ausente' });
    const out = { accepted: [], duplicates: [], rejected: [] };
    for (const ev of body.events) {
      if (!ev || typeof ev.id !== 'string' || typeof ev.type !== 'string') {
        out.rejected.push({ id: ev?.id ?? null, reason: 'evento inválido' });
      } else if (events.has(ev.id)) {
        out.duplicates.push(ev.id);
      } else {
        events.set(ev.id, ev);
        out.accepted.push(ev.id);
        log('evento', ev.type, JSON.stringify(ev.payload));
      }
    }
    return send(res, 200, out);
  }

  if (req.method === 'GET' && path === '/v1/bridge/commands') {
    const after = Number(url.searchParams.get('after') || 0);
    const wait = Math.min(Number(url.searchParams.get('wait') || 25), 55);
    const list = pendingAfter(after);
    if (list.length) return send(res, 200, { commands: list });
    const w = { after, res };
    w.timer = setTimeout(() => { waiters.delete(w); send(res, 200, { commands: [] }); }, wait * 1000);
    req.on('close', () => { waiters.delete(w); clearTimeout(w.timer); });
    waiters.add(w);
    return;
  }

  const m = path.match(/^\/v1\/bridge\/commands\/([0-9a-fA-F-]{36})\/result$/);
  if (req.method === 'POST' && m) {
    const id = m[1];
    const body = await readJson(req);
    if (!commands.some((c) => c.id === id)) return send(res, 404, { error: 'comando desconhecido' });
    if (!body || !['ok', 'failed', 'rejected'].includes(body.status)) return send(res, 400, { error: 'status inválido' });
    const prev = results.get(id);
    const same = prev && prev.status === body.status && JSON.stringify(prev.data ?? null) === JSON.stringify(body.data ?? null);
    if (prev && !same) { log('409 resultado divergente', id); return send(res, 409, { error: 'resultado diferente' }); }
    if (!prev) { results.set(id, body); log('resultado', id, JSON.stringify(body)); }
    return send(res, 200, { ok: true });
  }

  if (req.method === 'GET' && path === '/v1/bridge/npc-numbers') return send(res, 200, { numbers: npcNumbers });

  if (req.method === 'POST' && path === '/mock/npc-numbers') {
    const body = await readJson(req);
    if (!body || !Array.isArray(body.numbers)) return send(res, 400, { error: 'numbers ausente' });
    npcNumbers = body.numbers;
    log('npc-numbers trocados', JSON.stringify(npcNumbers));
    return send(res, 200, { numbers: npcNumbers });
  }

  if (req.method === 'POST' && path === '/mock/commands') {
    const body = await readJson(req);
    if (!body || typeof body.type !== 'string') return send(res, 400, { error: 'type ausente' });
    const now = Date.now();
    const cmd = {
      seq: ++seq,
      id: randomUUID(),
      type: body.type,
      issued_at: new Date(now).toISOString(),
      deadline: new Date(now + (body.deadline_s ?? 300) * 1000).toISOString(),
      payload: body.payload ?? {},
    };
    commands.push(cmd);
    log('comando enfileirado', cmd.seq, cmd.type, cmd.id);
    wakeWaiters();
    return send(res, 200, cmd);
  }

  if (req.method === 'GET' && path === '/mock/state') {
    return send(res, 200, {
      events: [...events.values()],
      commands,
      results: Object.fromEntries(results),
      npc_numbers: npcNumbers,
    });
  }

  send(res, 404, { error: 'rota desconhecida' });
});

server.listen(PORT, HOST, () => log(`mock do motor em http://${HOST}:${PORT} (token via LW_BRIDGE_TOKEN)`));
