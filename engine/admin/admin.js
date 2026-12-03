// Painel admin do Living World (F1-15). JS puro, sem dependências.
// Tudo que aparece aqui vem de /v1/admin/* com "Authorization: Bearer <token>".
// O token fica só no sessionStorage desta aba (some ao fechar). Nenhum dado do banco vira
// HTML: os nós são criados com createElement e o texto entra como texto (append de string).
'use strict';

const $ = (selector) => document.querySelector(selector);
const state = {
  token: sessionStorage.getItem('lw_admin_token') || '',
  operator: sessionStorage.getItem('lw_admin_operator') || '',
  places: null,
};

// ---------------------------------------------------------------------------
// Utilidades
// ---------------------------------------------------------------------------

function el(tag, attrs, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs || {})) {
    if (value === undefined || value === null || value === false) continue;
    if (key === 'class') node.className = value;
    else if (key.startsWith('on')) node.addEventListener(key.slice(2), value);
    else node.setAttribute(key, value === true ? '' : String(value));
  }
  for (const child of children.flat()) {
    if (child === undefined || child === null || child === false) continue;
    node.append(child instanceof Node ? child : String(child));
  }
  return node;
}

const money = (cents) => (Number(cents) / 100).toLocaleString('pt-BR', { style: 'currency', currency: 'USD' });
const when = (iso) => (iso ? new Date(iso).toLocaleString('pt-BR') : '');
const short = (id) => (id ? String(id).slice(0, 8) : '');

function setStatus(text, isError) {
  const status = $('#status');
  status.textContent = text || '';
  status.className = isError ? 'error' : 'muted';
}

async function api(path, { method = 'GET', body } = {}) {
  const headers = { authorization: `Bearer ${state.token}` };
  if (body !== undefined) headers['content-type'] = 'application/json';
  const res = await fetch(`/v1/admin${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    cache: 'no-store',
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401) {
    logout('Token recusado.');
    throw new Error('não autorizado');
  }
  if (!res.ok) throw new Error(data.message || data.error || `HTTP ${res.status}`);
  return data;
}

function positionText(pos, label) {
  if (!pos) return 'sem posição';
  if (pos.kind === 'at_place') return `em ${label || short(pos.place_id)}`;
  if (pos.kind === 'in_transit') return `em trânsito → ${label || (typeof pos.to === 'string' ? short(pos.to) : 'coords')}`;
  if (pos.kind === 'coords') return `coords ${Math.round(pos.x)}, ${Math.round(pos.y)}, ${Math.round(pos.z)}`;
  return JSON.stringify(pos);
}

// ---------------------------------------------------------------------------
// Login e abas
// ---------------------------------------------------------------------------

function showApp(on) {
  $('#tabs').hidden = !on;
  $('#app').hidden = !on;
  $('#logout').hidden = !on;
  $('#token').disabled = on;
  $('#operator').disabled = on;
}

function logout(message) {
  state.token = '';
  sessionStorage.removeItem('lw_admin_token');
  $('#token').value = '';
  showApp(false);
  setStatus(message || '', Boolean(message));
}

$('#login').addEventListener('submit', async (event) => {
  event.preventDefault();
  state.token = $('#token').value.trim();
  state.operator = $('#operator').value.trim().toLowerCase();
  try {
    await api('/money-requests?status=uncertain&limit=1');
  } catch (error) {
    setStatus(error.message, true);
    return;
  }
  sessionStorage.setItem('lw_admin_token', state.token);
  sessionStorage.setItem('lw_admin_operator', state.operator);
  showApp(true);
  setStatus(`Operando como admin:${state.operator}`);
  loadCitizens();
  refreshUncertainBadge();
});

$('#logout').addEventListener('click', () => logout('Saiu.'));

for (const button of document.querySelectorAll('#tabs button')) {
  button.addEventListener('click', () => {
    for (const b of document.querySelectorAll('#tabs button')) b.classList.toggle('active', b === button);
    for (const section of document.querySelectorAll('main > section')) section.hidden = section.id !== `tab-${button.dataset.tab}`;
    if (button.dataset.tab === 'accounts') loadAccounts();
    if (button.dataset.tab === 'money') loadMoney();
    if (button.dataset.tab === 'world') loadWorld();
    if (button.dataset.tab === 'economy') loadEconomy();
  });
}

function formQuery(form) {
  const params = new URLSearchParams();
  for (const [key, value] of new FormData(form)) if (value) params.set(key, String(value));
  return params.toString();
}

// ---------------------------------------------------------------------------
// Diálogo de confirmação (toda ação de escrita pede nota)
// ---------------------------------------------------------------------------

function openDialog(title, bodyNodes, onConfirm) {
  const dialog = $('#dialog');
  $('#dialog-title').textContent = title;
  $('#dialog-body').replaceChildren(...bodyNodes);
  $('#dialog-note').value = '';
  $('#dialog-error').textContent = '';
  const form = $('#dialog-form');
  form.onsubmit = async (event) => {
    if (event.submitter && event.submitter.value === 'cancel') return;
    event.preventDefault();
    const note = $('#dialog-note').value.trim();
    if (!note) {
      $('#dialog-error').textContent = 'Escreva uma nota.';
      return;
    }
    $('#dialog-ok').disabled = true;
    try {
      const message = await onConfirm(note);
      dialog.close();
      setStatus(message);
    } catch (error) {
      $('#dialog-error').textContent = error.message;
    } finally {
      $('#dialog-ok').disabled = false;
    }
  };
  dialog.showModal();
}

// ---------------------------------------------------------------------------
// Cidadãos
// ---------------------------------------------------------------------------

async function loadCitizens() {
  const fields = Object.fromEntries(new FormData($('#citizen-filter')));
  let request;
  if (fields.reveal === '1' && fields.q) {
    // Nome/telefone de jogador só por POST com motivo (registrado em admin_actions).
    const note = (window.prompt('Motivo para buscar por nome/telefone de jogador (vai para admin_actions):') || '').trim();
    if (!note) return setStatus('Sem motivo, a busca não inclui jogadores por nome/telefone.', true);
    const body = { q: fields.q, operator: state.operator, note };
    if (fields.kind) body.kind = fields.kind;
    if (fields.status) body.status = fields.status;
    request = api('/citizens/search/reveal', { method: 'POST', body });
  } else {
    const params = new URLSearchParams();
    for (const key of ['q', 'kind', 'status']) if (fields[key]) params.set(key, fields[key]);
    request = api(`/citizens?${params}`);
  }
  try {
    const data = await request;
    $('#citizens-body').replaceChildren(
      ...data.items.map((c) =>
        el(
          'tr',
          {},
          el('td', {}, c.display_name, el('div', { class: 'muted' }, c.phone_number || '')),
          el('td', {}, c.kind),
          el('td', {}, c.status),
          el('td', {}, positionText(c.logical_position, c.position_label), el('div', { class: 'muted' }, c.position_caused_by || '')),
          el('td', {}, c.occupation ? `${c.occupation.title}${c.occupation.employer_name ? ` (${c.occupation.employer_name})` : ''}` : ''),
          el('td', {}, c.vehicles.map((v) => el('div', {}, `${v.model} ${v.plate} (${v.state})`))),
          el('td', {}, el('button', { onclick: () => showCitizen(c.id) }, 'Abrir')),
        ),
      ),
    );
    setStatus(`${data.total} cidadão(s).`);
  } catch (error) {
    setStatus(error.message, true);
  }
}

$('#citizen-filter').addEventListener('submit', (event) => {
  event.preventDefault();
  loadCitizens();
});

function revealCitizen(c) {
  openDialog(
    `Revelar dados do jogador ${short(c.id)}`,
    [el('p', {}, 'Mostra nome, telefone e nascimento do jogador. A consulta fica registrada em admin_actions com a nota.')],
    async (note) => {
      const { citizen } = await api(`/citizens/${c.id}/reveal`, { method: 'POST', body: { operator: state.operator, note } });
      return `${citizen.display_name} · telefone ${citizen.phone_number || 'nenhum'} · nascimento ${citizen.birth_date || '?'}`;
    },
  );
}

async function showCitizen(id) {
  const panel = $('#citizen-detail');
  try {
    const d = await api(`/citizens/${id}`);
    const c = d.citizen;
    panel.replaceChildren(
      el('h2', {}, `${c.display_name} `, el('span', { class: 'muted' }, `${c.kind} · ${c.status} · ${c.id}`)),
      el('p', {}, `Posição: ${positionText(c.logical_position)} `, el('span', { class: 'muted' }, `(${c.position_caused_by || 'sem causa'}, ${when(c.position_updated_at)})`)),
      c.kind === 'npc' ? el('button', { onclick: () => correctPosition(c) }, 'Corrigir posição') : null,
      c.kind === 'player' ? el('button', { onclick: () => revealCitizen(c) }, 'Revelar nome e telefone') : null,
      el('h3', {}, 'Emprego'),
      d.occupations.length
        ? d.occupations.map((o) => el('div', {}, `${o.title} · ${money(o.salary_cents)}/${o.pay_period}`))
        : el('div', { class: 'muted' }, 'nenhum'),
      el('h3', {}, 'Veículos'),
      d.vehicles.length
        ? d.vehicles.map((v) => el('div', {}, `${v.model} ${v.plate} (${v.state}) · ${positionText(v.logical_position)}`))
        : el('div', { class: 'muted' }, 'nenhum'),
      el('h3', {}, 'Domicílio'),
      d.household
        ? el('div', {}, `${d.household.address} · `, d.household.members.map((m) => `${m.display_name} (${m.role})`).join(', '))
        : el('div', { class: 'muted' }, 'nenhum'),
      el('h3', {}, 'Contas'),
      d.accounts.length
        ? d.accounts.map((a) =>
            el('div', {}, `${a.type}: ${money(a.balance_cents)} (disponível ${money(a.available_cents)}) `,
              el('button', { onclick: () => showStatement(a.id, `${c.display_name} · ${a.type}`) }, 'Extrato')),
          )
        : el('div', { class: 'muted' }, 'nenhuma'),
      el('h3', {}, 'Histórico de posição (últimos 50)'),
      el(
        'table',
        {},
        el('tbody', {}, d.position_history.map((h) =>
          el('tr', {}, el('td', {}, when(h.changed_at)), el('td', {}, h.caused_by), el('td', {}, el('pre', {}, JSON.stringify(h.to_position)))),
        )),
      ),
    );
    panel.hidden = false;
    panel.scrollIntoView({ behavior: 'smooth' });
  } catch (error) {
    setStatus(error.message, true);
  }
}

async function correctPosition(citizen) {
  if (!state.places) state.places = (await api('/places')).items;
  const placeSelect = el('select', {}, state.places.map((p) => el('option', { value: p.id }, `${p.name} (${p.code})`)));
  const x = el('input', { type: 'number', step: 'any', placeholder: 'x' });
  const y = el('input', { type: 'number', step: 'any', placeholder: 'y' });
  const z = el('input', { type: 'number', step: 'any', placeholder: 'z' });
  const usePlace = el('input', { type: 'radio', name: 'target', checked: true });
  const useCoords = el('input', { type: 'radio', name: 'target' });
  openDialog(
    `Corrigir posição de ${citizen.display_name}`,
    [
      el('p', {}, `Atual: ${positionText(citizen.logical_position)}. A correção pula direto para o destino, com causa admin:${state.operator}.`),
      el('label', {}, usePlace, 'Lugar', placeSelect),
      el('label', {}, useCoords, 'Coordenadas', x, y, z),
    ],
    async (note) => {
      const to = usePlace.checked
        ? { kind: 'at_place', place_id: placeSelect.value }
        : { kind: 'coords', x: Number(x.value), y: Number(y.value), z: Number(z.value) };
      const result = await api(`/citizens/${citizen.id}/position`, {
        method: 'POST',
        body: { operator: state.operator, to, expected_from: citizen.logical_position, note },
      });
      showCitizen(citizen.id);
      loadCitizens();
      return result.changed ? 'Posição corrigida.' : 'Nada mudou: o cidadão já estava nessa posição.';
    },
  );
}

// ---------------------------------------------------------------------------
// Contas e extratos
// ---------------------------------------------------------------------------

async function loadAccounts() {
  try {
    const data = await api(`/accounts?${formQuery($('#account-filter'))}`);
    $('#accounts-body').replaceChildren(
      ...data.items.map((a) =>
        el(
          'tr',
          {},
          el('td', {}, a.owner_name || a.code || `${a.owner_kind} ${short(a.owner_id)}`),
          el('td', {}, `${a.owner_kind} / ${a.type}`),
          el('td', {}, a.code || ''),
          el('td', { class: 'num' }, money(a.balance_cents)),
          el('td', { class: 'num' }, money(a.available_cents)),
          el('td', {}, el('button', { onclick: () => showStatement(a.id, a.owner_name || a.code || a.id) }, 'Extrato')),
        ),
      ),
    );
  } catch (error) {
    setStatus(error.message, true);
  }
}

$('#account-filter').addEventListener('submit', (event) => {
  event.preventDefault();
  loadAccounts();
});

async function showStatement(accountId, title) {
  try {
    const d = await api(`/accounts/${accountId}/statement?limit=100`);
    const panel = $('#statement');
    panel.replaceChildren(
      el('h2', {}, `Extrato: ${title}`),
      el('p', {}, `Saldo ${money(d.balance.balance_cents)} · disponível ${money(d.balance.available_cents)}`),
      el(
        'table',
        {},
        el('thead', {}, el('tr', {}, el('th', {}, 'Quando (virtual)'), el('th', {}, 'Descrição'), el('th', {}, 'Causa'), el('th', { class: 'num' }, 'Valor'), el('th', { class: 'num' }, 'Saldo após'))),
        el('tbody', {}, d.lines.map((l) =>
          el('tr', {},
            el('td', {}, when(l.virtual_time)),
            el('td', {}, l.description),
            el('td', {}, l.caused_by),
            el('td', { class: 'num' }, money(l.amount_cents)),
            el('td', { class: 'num' }, money(l.balance_after_cents))),
        )),
      ),
    );
    panel.hidden = false;
    // O extrato pode ser aberto a partir da ficha do cidadão: mostra a aba de contas.
    $('#tabs button[data-tab="accounts"]').click();
    panel.scrollIntoView({ behavior: 'smooth' });
  } catch (error) {
    setStatus(error.message, true);
  }
}

// ---------------------------------------------------------------------------
// Pedidos de dinheiro (money_requests)
// ---------------------------------------------------------------------------

async function refreshUncertainBadge(total) {
  const n = total ?? (await api('/money-requests?status=uncertain&limit=1')).uncertain_total;
  const badge = $('#uncertain-badge');
  badge.textContent = String(n);
  badge.hidden = n === 0;
}

async function loadMoney() {
  try {
    const data = await api(`/money-requests?${formQuery($('#money-filter'))}`);
    refreshUncertainBadge(data.uncertain_total);
    $('#money-body').replaceChildren(
      ...data.items.map((r) =>
        el(
          'tr',
          {},
          el('td', {}, when(r.created_at)),
          el('td', {}, r.kind),
          el('td', {}, r.citizenid),
          el('td', { class: 'num' }, money(r.amount_cents)),
          el('td', {}, r.reason),
          el('td', { class: r.status === 'uncertain' ? 'uncertain' : '' }, r.status, el('div', { class: 'muted' }, r.resolution_caused_by || '')),
          el('td', {}, r.bridge_status || '', el('div', { class: 'muted' }, r.failure_reason || '')),
          el('td', {}, r.status === 'uncertain'
            ? [
                el('button', { onclick: () => resolveMoney(r, 'confirmed') }, 'Moveu'),
                ' ',
                el('button', { onclick: () => resolveMoney(r, 'failed') }, 'Não moveu'),
              ]
            : ''),
        ),
      ),
    );
  } catch (error) {
    setStatus(error.message, true);
  }
}

$('#money-filter').addEventListener('submit', (event) => {
  event.preventDefault();
  loadMoney();
});

async function resolveMoney(row, resolution) {
  const detail = (await api(`/money-requests/${row.id}`)).request;
  const verb = resolution === 'confirmed'
    ? 'O dinheiro SE MOVEU no Qbox: lançar a liquidação no ledger.'
    : 'O dinheiro NÃO se moveu no Qbox: encerrar sem lançar e liberar a reserva.';
  openDialog(
    `Conciliar pedido ${short(row.id)}`,
    [
      el('p', {}, `${detail.kind} · ${money(detail.amount_cents)} · jogador ${detail.citizenid} · ${detail.reason}`),
      el('p', {}, 'Resposta da ponte:'),
      el('pre', {}, JSON.stringify({ status: detail.bridge_status, data: detail.bridge_data }, null, 2)),
      el('p', { class: 'uncertain' }, verb),
      el('p', { class: 'muted' }, 'Confira o banco do jogador no Qbox antes de confirmar.'),
      el('button', {
        type: 'button',
        onclick: async (event) => {
          const note = (window.prompt('Motivo para ver o citizenid e o motivo do pedido (vai para admin_actions):') || '').trim();
          if (!note) return;
          try {
            const shown = (await api(`/money-requests/${row.id}/reveal`, { method: 'POST', body: { operator: state.operator, note } })).request;
            event.target.replaceWith(el('p', {}, `jogador ${shown.citizenid} · ${shown.reason}`));
          } catch (error) {
            setStatus(error.message, true);
          }
        },
      }, 'Mostrar jogador e motivo (registra)'),
    ],
    async (note) => {
      const result = await api(`/money-requests/${row.id}/resolve`, {
        method: 'POST',
        body: { operator: state.operator, resolution, note },
      });
      loadMoney();
      return result.changed ? `Pedido ${short(row.id)} conciliado como ${resolution}.` : 'Nada mudou: já estava conciliado assim.';
    },
  );
}

// ---------------------------------------------------------------------------
// Eventos, tarefas e comandos (só leitura)
// ---------------------------------------------------------------------------

const json = (value) => (value === null || value === undefined ? '' : JSON.stringify(value));

const WORLD_VIEWS = {
  events: {
    head: ['#', 'Tipo', 'Ocorreu', 'Hora virtual', 'Causa', 'Payload'],
    query: (f) => ({ type: f.type }),
    row: (e) => [e.ingest_seq, e.type, when(e.occurred_at), when(e.virtual_time), e.caused_by || '', el('code', {}, json(e.payload))],
  },
  tasks: {
    head: ['Criada', 'Tipo', 'Status', 'Cidadão', 'Cadeia', 'Causa', 'Parâmetros'],
    query: (f) => ({ status: f.status }),
    row: (t) => [
      when(t.created_at),
      t.type,
      el('span', {}, t.status, el('div', { class: 'muted' }, t.failure_reason || '')),
      t.assignee_name,
      t.chain_id ? `${short(t.chain_id)}#${t.chain_seq ?? ''}` : '',
      t.caused_by,
      el('code', {}, json(t.params)),
    ],
  },
  commands: {
    head: ['#', 'Tipo', 'Status', 'Entregas', 'Emitido', 'Concluído', 'Causa', 'Payload / resultado'],
    query: (f) => ({ status: f.status, type: f.type }),
    row: (c) => [
      c.seq,
      c.type,
      c.status,
      c.delivery_count,
      when(c.issued_at),
      when(c.completed_at),
      c.caused_by,
      el('div', {}, el('code', {}, json(c.payload)), el('div', { class: 'muted' }, json(c.result)), c.reconciliation ? el('div', { class: 'uncertain' }, json(c.reconciliation)) : ''),
    ],
  },
};

async function loadWorld() {
  const form = $('#world-filter');
  const fields = Object.fromEntries(new FormData(form));
  const view = WORLD_VIEWS[fields.what] || WORLD_VIEWS.events;
  const filters = { limit: 100 };
  for (const [key, value] of Object.entries(view.query(fields))) if (value) filters[key] = String(value).trim();
  let request;
  if (fields.reveal === '1') {
    // Revelar vai por POST com a nota no corpo: a nota não aparece em URL nem em log de acesso.
    const note = (window.prompt('Motivo para revelar os campos mascarados (vai para admin_actions):') || '').trim();
    if (!note) return setStatus('Sem motivo, a listagem não é revelada.', true);
    request = api(`/${fields.what}/reveal`, { method: 'POST', body: { ...filters, operator: state.operator, note } });
  } else {
    request = api(`/${fields.what}?${new URLSearchParams(filters)}`);
  }
  try {
    const data = await request;
    $('#world-head').replaceChildren(el('tr', {}, ...view.head.map((h) => el('th', {}, h))));
    $('#world-body').replaceChildren(...data.items.map((item) => el('tr', {}, ...view.row(item).map((cell) => el('td', {}, cell)))));
  } catch (error) {
    setStatus(error.message, true);
  }
}

$('#world-filter').addEventListener('submit', (event) => {
  event.preventDefault();
  loadWorld();
});

// ---------------------------------------------------------------------------
// Economia (F4-01): seção economy de /v1/admin/metrics
// ---------------------------------------------------------------------------

function kvTable(rows) {
  return el('table', {}, el('tbody', {}, rows.map(([k, v]) => el('tr', {}, el('th', {}, k), el('td', { class: 'num' }, v)))));
}

async function loadEconomy() {
  const body = $('#economy-body');
  body.replaceChildren(el('p', { class: 'muted' }, 'carregando…'));
  let eco;
  try {
    eco = (await api('/metrics')).economy;
  } catch (error) {
    body.replaceChildren(el('p', { class: 'error' }, error.message));
    return;
  }
  const nodes = [];
  const w = eco.last_week;
  if (!w) {
    nodes.push(el('p', { class: 'muted' }, 'Nenhuma semana fechada ainda (LW_ECON_ENABLED=false, ou a primeira semana virtual inteira ainda não terminou).'));
  } else {
    nodes.push(el('h3', {}, `Semana ${w.period}`));
    nodes.push(
      kvTable([
        ['Domicílios que fecharam', w.units_closed],
        ['Congelados (rebaixados/extintos)', w.units_frozen],
        ['Pessoas', w.members],
        ['Salários pagos', money(w.income_cents.wages)],
        ['Renda mínima', `${w.min_income.units} domicílio(s), ${money(w.min_income.cents)}`],
        ['Consumo discricionário', money(w.discretionary_cents)],
        ['Saldo por domicílio p10 / p50 / p90', `${money(w.household_balance_cents.p10)} / ${money(w.household_balance_cents.p50)} / ${money(w.household_balance_cents.p90)}`],
      ]),
    );
    nodes.push(el('h3', {}, 'Fluxos da semana'));
    nodes.push(kvTable(Object.entries(w.world_flows_cents).map(([k, v]) => [k, money(v)])));
    if (w.cohort_demand_cents.length > 0) {
      nodes.push(el('h3', {}, 'Consumo das coortes (indicador)'));
      nodes.push(kvTable(w.cohort_demand_cents.map((c) => [`${c.region} · ${c.category}`, money(c.cents)])));
    }
  }
  nodes.push(el('h3', {}, 'Dívidas e despejos'));
  nodes.push(
    kvTable([
      ['Domicílios com dívida aberta', eco.households_in_debt],
      ...eco.debts_open.map((d) => [`  ${d.category}`, `${d.households} domicílio(s), ${money(d.open_cents)}`]),
      [`Despejos (últimas ${eco.window_weeks} semanas)`, eco.evictions_total],
      ['Semanas com despejo adiado (mesma janela)', eco.evictions_deferred_weeks],
    ]),
  );
  nodes.push(el('h3', {}, 'Conferências E1–E5 (últimas semanas)'));
  nodes.push(
    el(
      'table',
      {},
      el('thead', {}, el('tr', {}, el('th', {}, 'Semana'), el('th', {}, 'ok'), el('th', {}, 'emissão líquida por pessoa'), el('th', {}, 'na faixa'))),
      el(
        'tbody',
        {},
        eco.checks.map((c) =>
          el('tr', {}, el('td', {}, c.period), el('td', { class: c.ok ? '' : 'error' }, c.ok ? 'sim' : 'NÃO'), el('td', { class: 'num' }, c.net_per_capita_cents === null ? '' : money(c.net_per_capita_cents)), el('td', {}, c.in_band ? 'sim' : 'não')),
        ),
      ),
    ),
  );
  const alerts = Object.entries(eco.alerts_open);
  nodes.push(el('h3', {}, 'Alertas abertos da economia'));
  nodes.push(alerts.length === 0 ? el('p', { class: 'muted' }, 'nenhum') : kvTable(alerts));
  if (eco.treasury) {
    nodes.push(el('h3', {}, 'Tesouro do estado'));
    nodes.push(kvTable([['Última semana', eco.treasury.last_week], ['Saldo', money(eco.treasury.balance_cents)], ['E6', eco.treasury.e6_ok === null ? '—' : eco.treasury.e6_ok ? 'ok' : 'NÃO']]));
  }
  body.replaceChildren(...nodes);
}

$('#economy-refresh').addEventListener('submit', (event) => {
  event.preventDefault();
  loadEconomy();
});

// ---------------------------------------------------------------------------
// Início
// ---------------------------------------------------------------------------

$('#operator').value = state.operator;
if (state.token) {
  $('#token').value = state.token;
  $('#login').requestSubmit();
}
