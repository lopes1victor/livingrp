#!/usr/bin/env node
// Atalho para TESTE MANUAL do orquestrador físico: enfileira comandos npc.* no mock do motor
// (mock-engine.mjs precisa estar rodando) e mostra os npc.entity.state/resultados recebidos.
// Sem dependências. Exemplos (troque CID pelo citizenid do seu personagem):
//   node tools/lw-mock-engine/npc.mjs materialize --player CID --at -540.5,-210.3,37.6
//   node tools/lw-mock-engine/npc.mjs drive --follow CID            (ir até o jogador)
//   node tools/lw-mock-engine/npc.mjs drive --to 215.8,-810.1,30.7 --style careful [--park] [--passenger CID]
//   node tools/lw-mock-engine/npc.mjs wait --player CID [--timeout 60] [--seats 1,2,0]
//   node tools/lw-mock-engine/npc.mjs dematerialize [--now] [--timeout 60]
//   node tools/lw-mock-engine/npc.mjs raw '{"type":"npc.drive_to","payload":{...}}'
//   node tools/lw-mock-engine/npc.mjs state                         (eventos npc.* e resultados)
// Variáveis: LW_MOCK_URL (http://127.0.0.1:4100), LW_BRIDGE_TOKEN, LW_NPC_CID (UUID do NPC de teste).
const BASE = process.env.LW_MOCK_URL || 'http://127.0.0.1:4100';
const TOKEN = process.env.LW_BRIDGE_TOKEN || 'dev-token-troque-me';
const CID = process.env.LW_NPC_CID || 'c0ffee00-0000-4000-8000-000000000001';

const [op, ...rest] = process.argv.slice(2);
const args = {};
for (let i = 0; i < rest.length; i++) {
  if (rest[i].startsWith('--')) {
    const k = rest[i].slice(2);
    const v = rest[i + 1] && !rest[i + 1].startsWith('--') ? rest[++i] : true;
    args[k] = v;
  } else {
    args._ = rest[i];
  }
}

const xyz = (s) => {
  const [x, y, z] = String(s).split(',').map(Number);
  if (![x, y, z].every(Number.isFinite)) throw new Error(`coordenada inválida: ${s} (use x,y,z)`);
  return { x, y, z };
};

async function call(method, path, body) {
  const res = await fetch(BASE + path, {
    method,
    headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${JSON.stringify(json)}`);
  return json;
}

const enqueue = async (type, payload, deadline_s) => {
  const cmd = await call('POST', '/mock/commands', { type, payload, deadline_s });
  console.log(`enfileirado ${cmd.type} id=${cmd.id} seq=${cmd.seq}`);
};

const task_id = args.task || 'manual-1';
const deadline = args.deadline ? Number(args.deadline) : 600;

try {
  if (op === 'materialize') {
    if (!args.player || !args.at) throw new Error('use --player CID --at x,y,z');
    await enqueue('npc.materialize', {
      citizen_id: CID, task_id, relevant_citizenid: args.player,
      ped_model: args.ped || 'a_m_m_business_01',
      coords: xyz(args.at), heading: Number(args.heading || 0),
      ...(args['no-vehicle'] ? {} : {
        vehicle: { model: args.model || 'asea', plate: args.plate || 'LW 001', condition: {
          fuel_pct: 60,
          engine_health: args.engine ? Number(args.engine) : undefined,
          body_health: args.body ? Number(args.body) : undefined,
        } },
      }),
    }, deadline);
  } else if (op === 'drive') {
    if (!args.to && !args.follow) throw new Error('use --to x,y,z ou --follow CID');
    await enqueue('npc.drive_to', {
      citizen_id: CID, task_id,
      destination: args.to ? xyz(args.to) : { x: 0, y: 0, z: 0 },
      target_citizenid: args.follow || undefined,
      arrive_radius_m: Number(args.radius || 25),
      driving_style: args.style || 'normal',
      timeout_s: args.timeout ? Number(args.timeout) : undefined,
      park: args.park ? true : undefined,
      passenger_citizenid: args.passenger || undefined,
    }, deadline);
  } else if (op === 'wait') {
    if (!args.player) throw new Error('use --player CID');
    await enqueue('npc.wait_for_player', {
      citizen_id: CID, task_id, citizenid: args.player,
      timeout_s: Number(args.timeout || 60),
      seats: args.seats ? String(args.seats).split(',').map(Number) : undefined,
    }, deadline);
  } else if (op === 'dematerialize') {
    await enqueue('npc.dematerialize', {
      citizen_id: CID, task_id, mode: args.now ? 'now' : 'when_hidden',
      timeout_s: args.timeout ? Number(args.timeout) : undefined,
      away_hint: args.away ? xyz(args.away) : undefined,
    }, deadline);
  } else if (op === 'raw') {
    const body = JSON.parse(args._ || '{}');
    await enqueue(body.type, body.payload ?? {}, body.deadline_s ?? deadline);
  } else if (op === 'state') {
    const s = await call('GET', '/mock/state');
    for (const ev of s.events.filter((e) => e.type === 'npc.entity.state')) {
      const p = ev.payload;
      console.log(`[${p.state_seq}] ${p.state}${p.detail ? ` (${p.detail})` : ''} @ ${p.coords.x},${p.coords.y},${p.coords.z}`
        + (p.distance_remaining_m != null ? ` faltam ${p.distance_remaining_m}m` : '')
        + (p.jump ? ` salto ${p.jump.distance_m}m` : ''));
    }
    for (const c of s.commands.filter((x) => x.type.startsWith('npc.'))) {
      const r = s.results[c.id];
      console.log(`${c.seq} ${c.type} -> ${r ? `${r.status}${r.detail ? ` (${r.detail})` : ''} ${JSON.stringify(r.data ?? {})}` : 'pendente'}`);
    }
  } else {
    console.log('uso: npc.mjs materialize|drive|wait|dematerialize|raw|state (veja o cabeçalho do arquivo)');
    process.exitCode = 1;
  }
} catch (e) {
  console.error(e.message);
  process.exitCode = 1;
}
