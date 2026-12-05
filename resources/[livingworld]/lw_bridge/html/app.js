/*
 * Painel do governador (NUI). Desenha o modelo de tela montado por modules/gov/view.lua e devolve ao
 * client/gov.lua só { index, values } da opção escolhida: a ação e os params fixos saem sempre do
 * gov.panel guardado no cliente, e a validação continua no servidor e no motor.
 * Sem framework, sem CDN, sem build. Todo texto entra por textContent (nada de innerHTML com dado).
 */
(function () {
  'use strict';

  // Esqueleto fixo da tela (sem dado: o conteúdo entra depois, por textContent).
  var SKELETON =
    '<div id="gov-root" class="gov-hidden" aria-hidden="true">' +
    '<div class="gov-window" role="dialog" aria-label="Gabinete do Governador">' +
    '<aside class="gov-sidebar">' +
    '<div class="gov-brand"><div class="gov-seal" aria-hidden="true">SA</div>' +
    '<div><div class="gov-brand-title">Gabinete do Governador</div><div class="gov-brand-sub" id="gov-head"></div></div></div>' +
    '<nav class="gov-tabs" id="gov-tabs"></nav>' +
    '<div class="gov-sidebar-foot"><span class="gov-kbd">Esc</span> fechar</div>' +
    '</aside>' +
    '<main class="gov-main">' +
    '<header class="gov-header"><div><h1 id="gov-title"></h1><div class="gov-sub" id="gov-sub"></div></div>' +
    '<div class="gov-hbar" id="gov-hbar"></div>' +
    '<div class="gov-header-right"><span class="gov-pending" id="gov-pending" hidden>Aguardando o governo…</span>' +
    '<button class="gov-close" id="gov-close" title="Fechar (Esc)" aria-label="Fechar">✕</button></div></header>' +
    '<div class="gov-notice" id="gov-notice" hidden></div>' +
    '<div class="gov-content" id="gov-content"></div>' +
    '</main></div>' +
    '<div class="gov-sheet-backdrop" id="gov-sheet" hidden><div class="gov-sheet" role="dialog" aria-modal="true" id="gov-sheet-body"></div></div>' +
    '<div class="gov-modal-backdrop" id="gov-modal" hidden><div class="gov-modal" role="alertdialog" aria-modal="true">' +
    '<h2 id="gov-modal-title"></h2><div id="gov-modal-body"></div><div class="gov-modal-error" id="gov-modal-error" hidden></div>' +
    '<div class="gov-modal-actions"><button class="gov-btn gov-btn-ghost" id="gov-modal-cancel">Cancelar</button>' +
    '<button class="gov-btn gov-btn-primary" id="gov-modal-ok">Confirmar</button></div></div></div>' +
    '<div class="gov-toast" id="gov-toast" hidden></div>' +
    '</div>';
  if (!document.getElementById('gov-root')) document.body.insertAdjacentHTML('beforeend', SKELETON);

  var state = { vm: null, pending: false, pendingTimer: null, log: [], modal: null, forms: {},
    // Estado só da tela (nunca vai ao servidor): sub-página, filtros, edições ainda não enviadas.
    ui: {}, nextUi: null, taxEdits: {}, decreeEdits: {}, freezeEdits: {}, sheet: null };
  var $ = function (id) { return document.getElementById(id); };

  // ---------------------------------------------------------------------------------------------
  // Ponte com o Lua (ou com a prévia em docs/preview, que define window.LW_GOV_PREVIEW)
  // ---------------------------------------------------------------------------------------------

  function post(name, data) {
    if (typeof window.LW_GOV_PREVIEW === 'function') return Promise.resolve(window.LW_GOV_PREVIEW(name, data || {}));
    var res = typeof GetParentResourceName === 'function' ? GetParentResourceName() : 'lw_bridge';
    return fetch('https://' + res + '/' + name, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json; charset=UTF-8' },
      body: JSON.stringify(data || {}),
    }).then(function (r) { return r.json(); }).catch(function () { return { ok: false, error: 'Sem resposta do jogo.' }; });
  }

  // ---------------------------------------------------------------------------------------------
  // Formatação (inteiros, pt-BR)
  // ---------------------------------------------------------------------------------------------

  function groupDigits(s) { return s.replace(/\B(?=(\d{3})+(?!\d))/g, '.'); }
  /** Centavos inteiros -> "R$ 1.234,56". */
  function fmtCents(c) {
    var neg = c < 0; c = Math.abs(c);
    var reais = Math.floor(c / 100), cents = c % 100;
    return (neg ? '-' : '') + 'R$ ' + groupDigits(String(reais)) + ',' + (cents < 10 ? '0' : '') + cents;
  }
  /** Dólar inteiro (já truncado pelo motor) -> "R$ 1.234". */
  function fmtMoney(d) { return (d < 0 ? '-' : '') + 'R$ ' + groupDigits(String(Math.abs(d))); }
  /** bps -> "12,50%". */
  function fmtBps(b) {
    var neg = b < 0; b = Math.abs(b);
    return (neg ? '-' : '') + Math.floor(b / 100) + ',' + String(b % 100).padStart(2, '0') + '%';
  }
  function fmtSigned(n) { return n > 0 ? '+' + n : String(n); }
  function toInt(s) {
    if (typeof s === 'number') return Number.isInteger(s) ? s : null;
    if (typeof s !== 'string' || !/^\s*-?\d{1,13}\s*$/.test(s)) return null;
    return parseInt(s, 10);
  }

  // ---------------------------------------------------------------------------------------------
  // DOM
  // ---------------------------------------------------------------------------------------------

  function h(tag, attrs, children) {
    var el = document.createElement(tag);
    if (attrs) {
      for (var k in attrs) {
        var v = attrs[k];
        if (v === null || v === undefined || v === false) continue;
        if (k === 'class') el.className = v;
        else if (k === 'text') el.textContent = v;
        else if (k === 'style') el.setAttribute('style', v);
        else if (k.slice(0, 2) === 'on') el.addEventListener(k.slice(2), v);
        else el.setAttribute(k, v === true ? '' : v);
      }
    }
    (children || []).forEach(function (c) {
      if (c === null || c === undefined || c === false) return;
      el.appendChild(typeof c === 'string' ? document.createTextNode(c) : c);
    });
    return el;
  }
  function card(title, children, extra) {
    return h('section', { class: 'gov-card' + (extra ? ' ' + extra : '') }, [title ? h('h3', { text: title }) : null].concat(children));
  }
  function empty(text) { return h('div', { class: 'gov-empty', text: text }); }

  function toast(text) {
    var t = $('gov-toast');
    t.textContent = text; t.hidden = false;
    clearTimeout(toast.timer);
    toast.timer = setTimeout(function () { t.hidden = true; }, 1800);
  }

  function copyText(text) {
    var ok = false;
    try {
      var ta = h('textarea', { style: 'position:fixed;left:-9999px;top:0' });
      ta.value = text; document.body.appendChild(ta); ta.select();
      ok = document.execCommand('copy');
      document.body.removeChild(ta);
    } catch (e) { ok = false; }
    if (!ok && navigator.clipboard) { navigator.clipboard.writeText(text).catch(function () {}); ok = true; }
    toast(ok ? 'Número copiado: ' + text : 'Não foi possível copiar.');
  }

  // ---------------------------------------------------------------------------------------------
  // Blocos por layout (vindos do view.lua; `table` é a reserva de tudo)
  // ---------------------------------------------------------------------------------------------

  function rowsTable(rows) {
    return h('div', { class: 'gov-rows' }, rows.map(function (r) {
      return h('div', { class: 'gov-row' }, [h('span', { class: 'gov-row-label', text: r.label }), h('span', { class: 'gov-row-value', text: r.display })]);
    }));
  }

  function statsBlock(rows) {
    return h('div', {}, rows.map(function (r) {
      var neg = r.kind === 'money' && r.money < 0;
      return h('div', { class: 'gov-stat' }, [
        h('span', { class: 'gov-stat-label', text: r.label }),
        h('span', { class: 'gov-stat-value' + (neg ? ' neg' : ''), text: r.display }),
      ]);
    }));
  }

  function divergingRow(label, n) {
    var pct = Math.min(100, Math.abs(n)) / 2; // metade da trilha = 100 pontos
    var cls = n > 0 ? 'pos' : n < 0 ? 'neg' : '';
    return h('div', { class: 'gov-div' }, [
      h('span', { text: label }),
      h('div', { class: 'gov-div-track' }, [n !== 0 ? h('div', { class: 'gov-div-fill ' + cls, style: 'width:' + pct + '%' }) : null]),
      h('span', { class: 'gov-div-val ' + cls, text: fmtSigned(n) }),
    ]);
  }

  function approvalBlock(rows) {
    return h('div', {}, rows.map(function (r) { return divergingRow(r.label, r.num); }));
  }

  function barsBlock(rows) {
    // Fatias (somam 100%) e alíquotas na escala cheia de 0 a 100%; a barra nunca passa de 100%.
    var scale = 10000;
    return h('div', {}, rows.map(function (r) {
      if (r.kind === 'money') {
        return h('div', { class: 'gov-total' }, [h('span', { class: 'l', text: r.label }), h('span', { class: 'gov-big' + (r.money < 0 ? ' neg' : ''), text: r.display })]);
      }
      var w = Math.max(0, Math.min(100, (r.bps / scale) * 100));
      return h('div', { class: 'gov-bar' }, [
        h('div', { class: 'gov-bar-head' }, [
          h('span', { text: r.label }),
          h('span', {}, [h('span', { class: 'v', text: fmtBps(r.bps) }), r.money_display ? h('span', { class: 'm', text: r.money_display }) : null]),
        ]),
        h('div', { class: 'gov-bar-track' }, [h('div', { class: 'gov-bar-fill', style: 'width:' + w + '%' })]),
      ]);
    }));
  }

  /** Semanas fechadas (receita / despesa / saldo): barras lado a lado, da mais antiga à mais nova. */
  function historyBlock(rows) {
    var data = rows.slice().reverse();
    var max = 1;
    data.forEach(function (r) { max = Math.max(max, Math.abs(r.revenue), Math.abs(r.spend)); });
    var W = 640, H = 170, pad = 22, n = data.length, slot = (W - 10) / Math.max(n, 1), bw = Math.min(26, slot / 3);
    var ns = 'http://www.w3.org/2000/svg';
    var svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('viewBox', '0 0 ' + W + ' ' + (H + pad));
    svg.setAttribute('class', 'gov-chart');
    function rect(x, y, w, hh, fill) {
      var r = document.createElementNS(ns, 'rect');
      r.setAttribute('x', x); r.setAttribute('y', y); r.setAttribute('width', w); r.setAttribute('height', Math.max(1, hh));
      r.setAttribute('rx', 2); r.setAttribute('fill', fill); svg.appendChild(r);
    }
    function text(x, y, t) {
      var e = document.createElementNS(ns, 'text');
      e.setAttribute('x', x); e.setAttribute('y', y); e.setAttribute('fill', '#8d97a5'); e.setAttribute('font-size', '12'); e.setAttribute('text-anchor', 'middle');
      e.textContent = t; svg.appendChild(e);
    }
    data.forEach(function (r, i) {
      var cx = 5 + slot * i + slot / 2;
      var hr = (Math.abs(r.revenue) / max) * (H - 10), hs = (Math.abs(r.spend) / max) * (H - 10);
      rect(cx - bw - 2, H - hr, bw, hr, '#4fb286');
      rect(cx + 2, H - hs, bw, hs, '#c9a75d');
      text(cx, H + 16, r.label.replace(/^\d{4}-/, ''));
    });
    var last = rows[0];
    return h('div', {}, [
      svg,
      h('div', { class: 'gov-legend' }, [
        h('span', {}, [h('i', { style: 'background:#4fb286' }), 'Receita']),
        h('span', {}, [h('i', { style: 'background:#c9a75d' }), 'Despesa']),
        last ? h('span', { text: 'Saldo de ' + last.label + ': ' + fmtMoney(last.net) }) : null,
      ]),
    ]);
  }

  var PARTY_COLORS = ['#c9a75d', '#6c9bd2', '#4fb286', '#b07cc6', '#d8615a', '#8d97a5'];
  function seatsBlock(rows) {
    var parties = rows.filter(function (r) { return r.kind === 'count'; });
    var other = rows.filter(function (r) { return r.kind !== 'count'; });
    var total = parties.reduce(function (s, r) { return s + r.num; }, 0) || 1;
    return h('div', {}, [
      h('div', { class: 'gov-seats' }, parties.map(function (r, i) {
        return h('div', { style: 'width:' + (r.num / total) * 100 + '%;background:' + PARTY_COLORS[i % PARTY_COLORS.length], title: r.label + ': ' + r.num });
      })),
      h('div', { class: 'gov-rows' }, parties.map(function (r, i) {
        return h('div', { class: 'gov-row' }, [
          h('span', {}, [h('i', { class: 'gov-sw', style: 'background:' + PARTY_COLORS[i % PARTY_COLORS.length] }), r.label]),
          h('span', { class: 'gov-row-value', text: r.display }),
        ]);
      }).concat(other.map(function (r) {
        return h('div', { class: 'gov-row' }, [h('span', { class: 'gov-row-label', text: r.label }), h('span', { class: 'gov-row-value', text: r.display })]);
      }))),
    ]);
  }

  function phoneLine(r) {
    if (r.phone) {
      return h('div', { class: 'gov-phone' }, [
        h('span', { text: r.phone }),
        h('button', { class: 'gov-btn gov-btn-sm', onclick: function () { copyText(r.phone); } }, ['Copiar']),
      ]);
    }
    return h('div', { class: 'gov-phone none', text: 'Telefone não informado no painel' });
  }

  /** Cartões: `contacts` (nome no rótulo, telefone no valor) e `cards` (cargo no rótulo, nome no valor). */
  function personCards(sec) {
    var contacts = sec.layout === 'contacts';
    var role = contacts ? sec.title.replace(/\s*\(contato\)\s*$/i, '').replace(/s$/, '') : null;
    return h('div', { class: 'gov-grid cols-auto' }, sec.rows.map(function (r) {
      var isList = !contacts && / · /.test(r.display);
      var body = [
        h('div', { class: 'gov-role', text: contacts ? role : r.label }),
        isList ? h('div', { class: 'gov-chips' }, r.display.split(' · ').map(function (p) { return h('span', { class: 'gov-chip', text: p }); }))
          : h('div', { class: 'gov-name', text: r.name || r.display }),
        r.meta ? h('div', { class: 'gov-meta', text: r.meta }) : null,
      ];
      // Cargo com titular: mostra o telefone se o motor mandar; hoje só os deputados vêm com número.
      if (contacts || (!isList && r.display !== 'vago' && r.display !== '?')) body.push(phoneLine(r));
      return h('div', { class: 'gov-card gov-person' }, body);
    }));
  }

  function scoreBar(r) {
    var t = r.yes + r.no + r.abstain || 1;
    return h('div', {}, [
      h('div', { class: 'gov-score' }, [
        h('div', { class: 'y', style: 'width:' + (r.yes / t) * 100 + '%' }),
        h('div', { class: 'n', style: 'width:' + (r.no / t) * 100 + '%' }),
        h('div', { class: 'a', style: 'width:' + (r.abstain / t) * 100 + '%' }),
      ]),
      h('div', { class: 'gov-score-legend' }, [
        h('span', {}, [h('b', { text: String(r.yes) }), ' sim']),
        h('span', {}, [h('b', { text: String(r.no) }), ' não']),
        h('span', {}, [h('b', { text: String(r.abstain) }), ' abstenções']),
      ]),
    ]);
  }

  function chipFor(text) {
    var t = (text || '').toLowerCase();
    var cls = /sancionado|aprovado|a favor/.test(t) ? 'ok' : /rejeitado|vetado|contra/.test(t) ? 'bad' : /votação/.test(t) ? 'info' : '';
    return h('span', { class: 'gov-chip ' + cls, text: text });
  }

  function billCard(sec) {
    var title = sec.title.replace(/\s*\([^()]*\)\s*$/, '');
    var rows = [], groups = [], score = null;
    sec.rows.forEach(function (r) {
      if (/^Bancada /.test(r.label)) groups.push(r);
      else if (r.kind === 'score') score = r;
      else rows.push(r);
    });
    var actions = (sec.actions || []).map(function (i) { return actionByIndex(i); }).filter(Boolean);
    return h('section', { class: 'gov-card gov-bill' }, [
      h('div', { class: 'gov-bill-head' }, [h('div', { class: 'gov-bill-title', text: title }), sec.status ? chipFor(sec.status) : null]),
      rowsTable(rows),
      groups.length ? h('div', {}, [
        h('div', { class: 'gov-stat-label', text: 'Orientação das bancadas', style: 'margin-bottom:8px' }),
        h('div', { class: 'gov-chips' }, groups.map(function (g) { return chipFor(g.label.replace(/^Bancada /, '') + ': ' + g.display); })),
      ]) : null,
      score ? scoreBar(score) : null,
      actions.length ? h('div', { class: 'gov-bill-actions' }, actions.map(inlineAction)) : null,
    ]);
  }

  function votesCard(sec) {
    var score = null, votes = [];
    sec.rows.forEach(function (r) { if (r.kind === 'score') score = r; else votes.push(r); });
    return card(sec.title, [
      score ? scoreBar(score) : null,
      votes.length ? h('details', { class: 'gov-details' }, [
        h('summary', { text: 'Ver o voto de cada deputado (' + votes.length + ')' }),
        h('div', { class: 'gov-votes' }, votes.map(function (r) {
          return h('div', { class: 'gov-row' }, [h('span', { class: 'gov-row-label', text: r.label }), chipFor(r.display)]);
        })),
      ]) : null,
    ]);
  }

  function sectionBlock(sec) {
    switch (sec.layout) {
      case 'approval': return card(sec.title, [approvalBlock(sec.rows)]);
      case 'bars': return card(sec.title, [barsBlock(sec.rows)]);
      case 'history': return card(sec.title, [historyBlock(sec.rows)]);
      case 'seats': return card(sec.title, [seatsBlock(sec.rows)]);
      case 'stats': return card(sec.title, [statsBlock(sec.rows)]);
      case 'bill': return billCard(sec);
      case 'votes': return votesCard(sec);
      case 'contacts':
      case 'cards':
        return h('div', { class: 'gov-stack' }, [h('h3', { class: 'gov-stat-label', text: sec.title, style: 'margin:6px 0 0;text-transform:uppercase;letter-spacing:.7px;font-size:13px' }), personCards(sec)]);
      default: return card(sec.title, [rowsTable(sec.rows)]);
    }
  }

  // ---------------------------------------------------------------------------------------------
  // Ações: formulários, confirmação e envio
  // ---------------------------------------------------------------------------------------------

  function actionByIndex(i) {
    var list = (state.vm && state.vm.actions) || [];
    for (var k = 0; k < list.length; k++) if (list[k].index === i) return list[k];
    return null;
  }

  /** Estado do formulário por opção (sobrevive à troca de aba dentro da mesma visão). */
  function formOf(a) {
    var key = a.index + ':' + a.label;
    if (!state.forms[key]) {
      var f = {};
      (a.inputs || []).forEach(function (inp) { f[inp.name] = inp.default !== undefined && inp.default !== null ? String(inp.default) : ''; });
      state.forms[key] = f;
    }
    return state.forms[key];
  }

  function hintFor(inp, raw) {
    var n = toInt(raw);
    if (inp.type !== 'number') return '';
    if (n === null) return raw === '' ? '' : 'Digite um número inteiro.';
    var parts = [];
    if (inp.unit === 'bps') parts.push('= ' + fmtBps(n));
    if (inp.unit === 'cents') parts.push('= ' + fmtCents(n));
    if (inp.default !== undefined && inp.default !== null && inp.unit === 'bps' && n !== inp.default) {
      var d = n - inp.default;
      parts.push('(' + (d > 0 ? '+' : '') + fmtBps(d).replace('%', ' p.p.') + ' sobre o atual)');
    }
    if ((inp.min !== undefined && inp.min !== null && n < inp.min) || (inp.max !== undefined && inp.max !== null && n > inp.max)) {
      parts.push('fora da faixa ' + (inp.min !== undefined && inp.min !== null ? inp.min : '…') + ' a ' + (inp.max !== undefined && inp.max !== null ? inp.max : '…'));
    }
    return parts.join(' ');
  }

  function fieldFor(a, inp, form, onChange) {
    if (inp.unit === 'choice' && inp.choices) {
      var seg = h('div', { class: 'gov-seg' });
      inp.choices.forEach(function (c) {
        var b = h('button', { class: String(c.value) === form[inp.name] ? 'on' : '', text: c.label, onclick: function () {
          form[inp.name] = String(c.value);
          Array.prototype.forEach.call(seg.children, function (x) { x.className = ''; });
          b.className = 'on'; onChange();
        } });
        seg.appendChild(b);
      });
      return h('div', { class: 'gov-field' }, [h('label', { text: inp.label.replace(/\s*\([^()]*\)\s*$/, '') }), seg]);
    }
    var hint = h('div', { class: 'hint' });
    var input = h('input', {
      type: inp.type === 'number' ? 'text' : 'text',
      inputmode: inp.type === 'number' ? 'numeric' : null,
      maxlength: inp.type === 'text' ? '100' : '14',
      value: form[inp.name],
      oninput: function (e) { form[inp.name] = e.target.value; hint.textContent = hintFor(inp, e.target.value); onChange(); },
    });
    hint.textContent = hintFor(inp, form[inp.name]);
    return h('div', { class: 'gov-field' }, [h('label', { text: inp.label }), input, hint]);
  }

  /** Soma das entradas em bps (decreto e fatias: precisam fechar 100,00%; o motor confere). */
  function sharesSum(a, form) {
    // Contingenciamento: cada área tem o seu % congelado; não há soma a fechar.
    if (a.action === 'budget.freeze') return null;
    var bps = (a.inputs || []).filter(function (i) { return i.unit === 'bps'; });
    if (bps.length < 2) return null;
    var s = 0;
    for (var k = 0; k < bps.length; k++) {
      var n = toInt(form[bps[k].name]);
      if (n === null) return { sum: null };
      s += n;
    }
    return { sum: s };
  }

  function actionForm(a, opts) {
    opts = opts || {};
    var form = formOf(a);
    var sumBox = h('div', { class: 'gov-sum' });
    function refresh() {
      var s = sharesSum(a, form);
      if (!s) { sumBox.hidden = true; return; }
      sumBox.hidden = false;
      sumBox.className = 'gov-sum ' + (s.sum === 10000 ? 'ok' : 'bad');
      sumBox.textContent = '';
      sumBox.appendChild(h('span', { text: 'Soma das áreas' }));
      sumBox.appendChild(h('b', { text: s.sum === null ? '—' : fmtBps(s.sum) + (s.sum === 10000 ? '' : ' (precisa ser 100,00%)') }));
    }
    var fields = (a.inputs || []).map(function (inp) { return fieldFor(a, inp, form, refresh); });
    refresh();
    var textFields = fields.filter(function (_, i) { return a.inputs[i].type === 'text'; });
    var numFields = fields.filter(function (_, i) { return a.inputs[i].type !== 'text'; });
    return h('div', { class: 'gov-form' }, [
      opts.description ? h('div', { class: 'gov-meta', text: opts.description }) : null,
    ].concat(textFields, [
      numFields.length > 1 ? h('div', { class: 'gov-form-grid' }, numFields) : numFields[0] || null,
      sumBox,
      h('div', { class: 'gov-form-foot' }, [
        h('button', { class: 'gov-btn gov-btn-primary', onclick: function () { confirmAction(a, form); } }, [opts.submit || 'Revisar e confirmar']),
      ]),
    ]));
  }

  /** Botão de ação no cartão (sancionar, vetar) ou mini-formulário (posição do governo). */
  function inlineAction(a) {
    if (a.inputs && a.inputs.length === 1 && a.inputs[0].unit === 'choice') {
      var form = formOf(a);
      return h('div', { style: 'display:flex;gap:10px;align-items:center;flex-wrap:wrap' }, [
        fieldFor(a, a.inputs[0], form, function () {}),
        h('button', { class: 'gov-btn gov-btn-sm', style: 'align-self:flex-end', onclick: function () { confirmAction(a, form); } }, ['Registrar posição']),
      ]);
    }
    if (a.inputs && a.inputs.length > 0) {
      return h('button', { class: 'gov-btn gov-btn-sm', onclick: function () { openFormModal(a); } }, [a.label]);
    }
    var cls = a.danger ? 'gov-btn-danger' : a.action === 'bill.sanction' ? 'gov-btn-ok' : '';
    return h('button', { class: 'gov-btn ' + cls, onclick: function () { confirmAction(a, {}); } }, [a.label]);
  }

  function openFormModal(a) {
    showModal(a.label, actionForm(a, { submit: 'Revisar e confirmar' }), null);
  }

  function summaryOf(a, form) {
    if (!a.inputs || a.inputs.length === 0) return [h('p', { text: 'Esta ação será enviada ao governo e não pode ser desfeita por aqui.' })];
    return [rowsTable(a.inputs.map(function (inp) {
      var raw = form[inp.name], n = toInt(raw), shown = raw;
      if (inp.unit === 'choice' && inp.choices) inp.choices.forEach(function (c) { if (String(c.value) === raw) shown = c.label; });
      else if (inp.unit === 'bps' && n !== null) shown = fmtBps(n);
      else if (inp.unit === 'cents' && n !== null) shown = fmtCents(n);
      // O valor já aparece em % ou $: a dica de unidade do rótulo ("(centésimos de %; ...)") sai.
      var label = (inp.unit === 'bps' || inp.unit === 'cents') ? String(inp.label || '').replace(/\s*\((?:centésimos de %|centavos)[^()]*\)\s*$/, '') : inp.label;
      return { label: label || inp.label, display: shown === '' ? '(vazio)' : shown };
    }))];
  }

  function confirmAction(a, form, opts) {
    opts = opts || {};
    var values = {};
    (a.inputs || []).forEach(function (inp) { values[inp.name] = form[inp.name]; });
    // Serial do painel em que o jogador decidiu: se outro chegar antes do Confirmar, o cliente recusa.
    var serial = state.vm && state.vm.serial;
    var s = sharesSum(a, form);
    var warn = s && s.sum !== 10000 ? h('p', { class: 'gov-modal-error', text: 'Atenção: a soma das áreas não é 100,00%. O governo vai recusar o pedido.' }) : null;
    var why = null;
    try { why = state.vm && state.vm.dash ? explain(a, form) : null; } catch (e) { why = null; }
    showModal(a.label, h('div', {}, [warn, why].concat(summaryOf(a, form))), function () {
      return post('action', { serial: serial, index: a.index, values: values }).then(function (res) {
        if (!(res && res.ok === false) && opts.onSent) opts.onSent();
        return res;
      });
    }, a.danger);
  }

  function showModal(title, body, onConfirm, danger) {
    state.modal = { onConfirm: onConfirm };
    $('gov-modal-title').textContent = title;
    var b = $('gov-modal-body'); b.textContent = ''; b.appendChild(body);
    $('gov-modal-error').hidden = true;
    var ok = $('gov-modal-ok');
    ok.hidden = !onConfirm;
    ok.className = 'gov-btn ' + (danger ? 'gov-btn-danger' : 'gov-btn-primary');
    $('gov-modal-cancel').textContent = onConfirm ? 'Cancelar' : 'Fechar';
    $('gov-modal').hidden = false;
  }
  function hideModal() { state.modal = null; $('gov-modal').hidden = true; }

  $('gov-modal-ok').addEventListener('click', function () {
    if (!state.modal || !state.modal.onConfirm) return;
    var btn = $('gov-modal-ok'); btn.disabled = true;
    Promise.resolve(state.modal.onConfirm()).then(function (res) {
      btn.disabled = false;
      if (res && res.ok === false) {
        var e = $('gov-modal-error'); e.textContent = res.error || 'Não foi possível enviar.'; e.hidden = false;
        return;
      }
      hideModal(); setPending(true);
    });
  });
  $('gov-modal-cancel').addEventListener('click', hideModal);

  function setPending(on) {
    state.pending = on;
    $('gov-pending').hidden = !on;
    clearTimeout(state.pendingTimer);
    if (on) state.pendingTimer = setTimeout(function () { setPending(false); }, 15000);
  }

  // ---------------------------------------------------------------------------------------------
  // Visões
  // ---------------------------------------------------------------------------------------------

  function actionsOf(group) { return ((state.vm && state.vm.actions) || []).filter(function (a) { return a.group === group; }); }

  function activityCard() {
    var items = state.log.slice(0, 6);
    return card('Atividade recente', [items.length ? h('div', { class: 'gov-log' }, items.map(function (it) {
      return h('div', { class: 'gov-log-item' }, [h('time', { text: it.time }), h('span', { class: 'gov-dot ' + (it.ok ? 'ok' : 'bad') }), h('span', { text: it.text })]);
    })) : empty('Nenhuma ação do governo nesta sessão.')]);
  }

  function renderSummary(vm, root) {
    var secs = vm.sections.slice();
    var approval = null;
    for (var i = 0; i < secs.length; i++) if (secs[i].layout === 'approval') { approval = secs.splice(i, 1)[0]; break; }
    var top = [];
    if (approval) {
      var first = approval.rows[0];
      top.push(card(approval.title, [
        h('div', { class: 'gov-hero' }, [
          h('span', { class: 'gov-hero-num ' + (first.num > 0 ? 'pos' : first.num < 0 ? 'neg' : ''), text: fmtSigned(first.num) }),
          h('span', { class: 'gov-hero-unit', text: 'pontos · ' + first.label.toLowerCase() }),
        ]),
        h('div', { class: 'gov-hero-cap', text: 'Escala de -100 a +100.' }),
        h('div', { style: 'margin-top:14px' }, [approvalBlock(approval.rows.slice(1))]),
      ], 'gov-span-2'));
    } else {
      // Pesquisa ainda sem resultado: a seção vem como texto e vai como está.
      var j = secs.findIndex(function (s) { return /^Aprova/.test(s.title); });
      if (j >= 0) top.push(h('div', { class: 'gov-span-2' }, [sectionBlock(secs.splice(j, 1)[0])]));
    }
    var rest = secs.map(sectionBlock);
    root.appendChild(h('div', { class: 'gov-grid cols-3' }, top.concat(rest.slice(0, top.length ? 1 : 3))));
    root.appendChild(h('div', { class: 'gov-grid cols-2', style: 'margin-top:16px' }, rest.slice(top.length ? 1 : 3).concat([activityCard()])));
  }

  function renderFiscal(vm, root) {
    var blocks = vm.sections.map(function (s) {
      var b = sectionBlock(s);
      if (s.layout === 'history') b.classList.add('gov-span-2');
      return b;
    });
    root.appendChild(h('div', { class: 'gov-grid cols-2', style: 'align-items:start' }, blocks));
    actionsOf('decree').forEach(function (a) {
      var m = a.label.match(/^(.*?)\s*\((.*)\)\s*$/);
      root.appendChild(h('div', { style: 'margin-top:16px' }, [card(m ? m[1] : a.label, [actionForm(a, { description: m ? 'Limite: ' + m[2] + '. O total do gasto não muda; as fatias precisam somar 100,00%.' : null, submit: 'Revisar decreto' })])]));
    });
  }

  var proposeChoice = null;
  function renderBills(vm, root) {
    var bills = vm.sections.filter(function (s) { return s.layout === 'bill'; });
    var others = vm.sections.filter(function (s) { return s.layout !== 'bill'; });
    var col = h('div', { class: 'gov-stack' }, bills.map(sectionBlock).concat(others.map(sectionBlock)));
    var proposals = actionsOf('propose');
    if (!proposals.length) { root.appendChild(col); return; }
    if (!proposeChoice || !proposals.some(function (p) { return p.label === proposeChoice; })) proposeChoice = proposals[0].label;
    var current = proposals.filter(function (p) { return p.label === proposeChoice; })[0];
    var kinds = h('div', { class: 'gov-kinds' }, proposals.map(function (p) {
      return h('button', { class: p.label === proposeChoice ? 'on' : '', text: p.label.replace(/^Propor:\s*/, ''), onclick: function () { proposeChoice = p.label; render(); } });
    }));
    var formCard = card('Propor projeto de lei', [
      h('div', { class: 'gov-stat-label', text: 'O que o projeto muda', style: 'margin-bottom:8px' }), kinds,
      h('div', { style: 'margin-top:16px' }, [actionForm(current, { submit: 'Revisar e enviar à assembleia' })]),
    ]);
    root.appendChild(h('div', { class: 'gov-grid', style: 'grid-template-columns:1.35fr 1fr;align-items:start' }, [col, formCard]));
  }

  function renderGeneric(vm, root) {
    root.appendChild(h('div', { class: 'gov-stack' }, vm.sections.map(sectionBlock)));
  }

  // ---------------------------------------------------------------------------------------------
  // Gabinete v2: painéis a partir de vm.dash (números estruturados do motor, campo opcional `data`).
  // Sem vm.dash (motor antigo ou data descartado pela ponte) a tela cai nos renderizadores acima.
  // Aqui só há escala de gráfico, diferenças entre números do motor e estimativas rotuladas como
  // tal (base real da última semana × alíquota escolhida). Nenhum número inventado.
  // ---------------------------------------------------------------------------------------------

  /** Lua -> JSON: tabela vazia vira {} e lista pode vir como objeto de índices. */
  function arr(x) {
    if (Array.isArray(x)) return x;
    if (!x || typeof x !== 'object') return [];
    return Object.keys(x).filter(function (k) { return /^\d+$/.test(k); })
      .sort(function (a, b) { return a - b; }).map(function (k) { return x[k]; });
  }
  function isNum(n) { return typeof n === 'number' && isFinite(n); }
  /** Busca em mapa fixo só por chave própria (dado como 'constructor' não pega o Object.prototype). */
  function own(map, key) { return typeof key === 'string' && Object.prototype.hasOwnProperty.call(map, key) ? map[key] : undefined; }
  // Classes só de conjuntos fixos: valor vindo do motor nunca vira nome de classe direto.
  var TONE_CLASS = { ok: 'ok', bad: 'bad', info: 'info', warn: 'warn' };
  var CAT_CLASS = { tax: 'tax', spending: 'spending', budget: 'budget' };
  function toneClass(t) { return own(TONE_CLASS, t) || ''; }
  /** Centavos -> "$ 1.234" (dólares truncados, como o texto do motor). */
  function fmtUsd(c) {
    var d = Math.trunc(c / 100);
    return (d < 0 ? '-' : '') + '$ ' + groupDigits(String(Math.abs(d)));
  }
  function fmtUnit(v, unit) {
    if (!isNum(v)) return '—';
    if (unit === 'cents') return fmtUsd(v);
    if (unit === 'bps') return fmtBps(v);
    if (unit === 'points') return fmtSigned(v);
    return groupDigits(String(v));
  }
  function fmtDelta(d, unit) {
    if (unit === 'bps') return (d > 0 ? '+' : d < 0 ? '-' : '') + fmtBps(Math.abs(d)).replace('%', ' p.p.');
    if (unit === 'cents') return (d > 0 ? '+' : '') + fmtUsd(d);
    return fmtSigned(d);
  }
  /** Tom de uma variação: bom/ruim só quando o motor diz para que lado é bom. */
  function toneOf(d, good) {
    if (!d || !good) return '';
    return (d > 0) === (good === 'up') ? 'ok' : 'bad';
  }
  /** base × bps / 10000, truncado (mesma regra do motor). Só para estimativas rotuladas. */
  function ofBps(base, bps) { return Math.trunc((base * bps) / 10000); }
  /** Congelado de uma área (a conta do motor: floor em dólar, nunca acima do gasto da área). */
  function frozenEst(base, bps) { return Math.min(base, Math.floor((base * bps) / 1000000) * 100); }
  /** Custo real do contingenciamento no modo do servidor (a pesquisa semanal só roda no modo crise). */
  function freezeCostText(b) {
    var base = 'o secretário da área reclama e a imprensa pode cobrar; congelar a Segurança tira viaturas da rua e encolhe a escolta.';
    return b && b.freeze_opinion
      ? 'Custo: a aprovação cai a cada semana congelada, mais nas faixas de renda que dependem da área; ' + base
      : 'Custo: ' + base + ' Sem a pesquisa semanal (fora do modo crise), a aprovação não muda.';
  }
  /** Estado de partida do contingenciamento de uma área: o do último decreto (pendente ou em vigor). */
  function freezeStart(it) { return isNum(it.freeze_next_bps) ? it.freeze_next_bps : isNum(it.frozen_bps) ? it.frozen_bps : 0; }
  /**
   * Arrecadação estimada de um imposto com a alíquota `bps` (html/tax_estimate.js, o mesmo cálculo
   * do motor). Com a crise ligada, o item traz `laffer` e a estimativa segue a curva da base; sem o
   * tax_estimate.js, item com curva fica sem número (nunca a conta linear).
   */
  function taxEstimate(it, bps) {
    if (window.LwTaxEstimate) return window.LwTaxEstimate.estimate(it, bps);
    if (!it || it.laffer || !isNum(it.base_cents)) return null;
    return ofBps(it.base_cents, bps);
  }
  function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }
  /** "9", "9,5", "9.25", "9,5%" -> bps; null se não for número. */
  function parsePct(s) {
    var m = String(s).match(/^\s*(\d{1,3})(?:[.,](\d{1,2}))?\s*%?\s*$/);
    if (!m) return null;
    return parseInt(m[1], 10) * 100 + (m[2] ? parseInt((m[2] + '0').slice(0, 2), 10) : 0);
  }
  function pctBox(bps) { return fmtBps(bps).replace('%', ''); }

  var PARTY = { renova: '#c9a75d', popular: '#d8615a', mercado: '#6c9bd2' };
  var SERIES_COLORS = ['#4fb286', '#c9a75d', '#6c9bd2', '#b07cc6', '#d8615a', '#8d97a5'];
  var AREA_COLORS = { security: '#6c9bd2', health: '#4fb286', education: '#c9a75d', infrastructure: '#b07cc6' };
  function partyColor(key, i) { return own(PARTY, key) || PARTY_COLORS[(i || 0) % PARTY_COLORS.length]; }
  function initials(name) {
    var p = String(name || '?').replace(/^Bancada\s+/, '').split(/\s+/).filter(function (w) { return w.length > 2 || /^[A-Z]/.test(w); });
    return ((p[0] || '?').charAt(0) + (p.length > 1 ? p[p.length - 1].charAt(0) : '')).toUpperCase();
  }

  var SVGNS = 'http://www.w3.org/2000/svg';
  function s(tag, attrs, children) {
    var el = document.createElementNS(SVGNS, tag);
    for (var k in attrs || {}) if (attrs[k] !== null && attrs[k] !== undefined) el.setAttribute(k, attrs[k]);
    (children || []).forEach(function (c) { if (c) el.appendChild(c); });
    return el;
  }
  function sText(x, y, text, cls, anchor) {
    var t = s('text', { x: x, y: y, class: cls || 'gov-svg-label', 'text-anchor': anchor || 'middle' });
    t.textContent = text; return t;
  }

  // Dica flutuante (gráficos e botões desabilitados): qualquer elemento com data-tip.
  var tipEl = h('div', { class: 'gov-tip', hidden: true });
  $('gov-root').appendChild(tipEl);
  $('gov-root').addEventListener('mousemove', function (e) {
    var t = e.target && e.target.closest ? e.target.closest('[data-tip]') : null;
    if (!t) { tipEl.hidden = true; return; }
    tipEl.textContent = t.getAttribute('data-tip');
    tipEl.hidden = false;
    var x = Math.min(window.innerWidth - tipEl.offsetWidth - 8, e.clientX + 14);
    var y = e.clientY + 18 + tipEl.offsetHeight > window.innerHeight ? e.clientY - tipEl.offsetHeight - 10 : e.clientY + 18;
    tipEl.style.left = x + 'px'; tipEl.style.top = y + 'px';
  });
  $('gov-root').addEventListener('mouseleave', function () { tipEl.hidden = true; });

  /** Linha pequena com os pontos da semana (nunca inventa ponto). Cada ponto tem dica. */
  function sparkline(points, opts) {
    opts = opts || {};
    var pts = arr(points).filter(function (p) { return p && isNum(p.v); });
    var W = opts.w || 120, H = opts.h || 30, pad = 3;
    var svg = s('svg', { viewBox: '0 0 ' + W + ' ' + H, class: 'gov-spark', preserveAspectRatio: 'none' });
    if (!pts.length) return svg;
    var min = Infinity, max = -Infinity;
    pts.forEach(function (p) { min = Math.min(min, p.v); max = Math.max(max, p.v); });
    if (opts.zero) { min = Math.min(min, 0); max = Math.max(max, 0); }
    var span = max - min || 1;
    function X(i) { return pts.length === 1 ? W - pad : pad + (i / (pts.length - 1)) * (W - 2 * pad); }
    function Y(v) { return max === min ? H / 2 : H - pad - ((v - min) / span) * (H - 2 * pad); }
    if (opts.zero && min < 0 && max > 0) svg.appendChild(s('line', { x1: 0, x2: W, y1: Y(0), y2: Y(0), class: 'gov-spark-zero' }));
    if (pts.length > 1) svg.appendChild(s('polyline', { points: pts.map(function (p, i) { return X(i) + ',' + Y(p.v); }).join(' '), class: 'gov-spark-line ' + (opts.tone || '') }));
    var last = pts[pts.length - 1];
    svg.appendChild(s('circle', { cx: X(pts.length - 1), cy: Y(last.v), r: 2.6, class: 'gov-spark-dot ' + (opts.tone || '') }));
    // Zonas de dica por ponto (largura total dividida).
    pts.forEach(function (p, i) {
      var w = W / pts.length;
      svg.appendChild(s('rect', { x: i * w, y: 0, width: w, height: H, fill: 'transparent', 'data-tip': p.x + ': ' + fmtUnit(p.v, opts.unit) }));
    });
    return svg;
  }

  function kpiTile(k) {
    var hasPrev = isNum(k.value) && isNum(k.prev);
    var d = hasPrev ? k.value - k.prev : 0;
    var tone = toneOf(d, k.good);
    var neg = isNum(k.value) && k.value < 0 && (k.unit === 'cents' || k.unit === 'points');
    var trend = arr(k.trend);
    return h('div', { class: 'gov-kpi' }, [
      h('div', { class: 'gov-kpi-label', text: k.label }),
      h('div', { class: 'gov-kpi-value' + (neg ? ' neg' : ''), text: fmtUnit(k.value, k.unit) }),
      h('div', { class: 'gov-kpi-foot' }, [
        hasPrev ? h('span', { class: 'gov-delta ' + tone, text: (d === 0 ? 'igual' : fmtDelta(d, k.unit)) + ' vs. semana anterior' }) : null,
      ]),
      trend.length > 1 ? sparkline(trend, { unit: k.unit, zero: k.unit === 'cents' && k.key !== 'spend', tone: tone }) : null,
      k.note ? h('div', { class: 'gov-kpi-note', text: k.note }) : null,
    ]);
  }

  function kpisBlock(b) {
    return h('div', { class: 'gov-dash-block' }, [
      b.title ? h('div', { class: 'gov-dash-title', text: b.title }) : null,
      h('div', { class: 'gov-kpis' }, arr(b.items).map(kpiTile)),
    ]);
  }

  function legend(items) {
    return h('div', { class: 'gov-legend' }, items.map(function (it) {
      return h('span', {}, [h('i', { style: 'background:' + it.color }), it.label]);
    }));
  }

  /** Séries por semana: barras agrupadas ou linhas; escala inclui o zero; dica em cada barra/ponto. */
  function seriesChart(b, opts) {
    opts = opts || {};
    var lines = arr(b.lines).map(function (l, i) { return { label: l.label, color: SERIES_COLORS[i % SERIES_COLORS.length], points: arr(l.points) }; });
    var xs = [];
    lines.forEach(function (l) { l.points.forEach(function (p) { if (xs.indexOf(p.x) < 0) xs.push(p.x); }); });
    if (!xs.length) return empty('Sem semanas fechadas ainda.');
    var min = 0, max = 0;
    lines.forEach(function (l) { l.points.forEach(function (p) { if (isNum(p.v)) { min = Math.min(min, p.v); max = Math.max(max, p.v); } }); });
    if (max === min) max = min + 1;
    var W = 640, H = opts.h || 200, L = 66, R = 8, T = 10, B = 24, iw = W - L - R, ih = H - T - B;
    function Y(v) { return T + ih - ((v - min) / (max - min)) * ih; }
    var svg = s('svg', { viewBox: '0 0 ' + W + ' ' + H, class: 'gov-chart2' });
    [max, (max + min) / 2, min].forEach(function (v) {
      svg.appendChild(s('line', { x1: L, x2: W - R, y1: Y(v), y2: Y(v), class: 'gov-grid-line' }));
      svg.appendChild(sText(L - 6, Y(v) + 4, fmtUnit(Math.round(v), b.unit), 'gov-svg-label', 'end'));
    });
    if (min < 0) svg.appendChild(s('line', { x1: L, x2: W - R, y1: Y(0), y2: Y(0), class: 'gov-zero-line' }));
    var slot = iw / xs.length;
    xs.forEach(function (x, i) { svg.appendChild(sText(L + slot * i + slot / 2, H - 6, x)); });
    function tipOf(l, p) { return l.label + ' · ' + p.x + ': ' + fmtUnit(p.v, b.unit); }
    if (b.style === 'bars') {
      var bw = Math.min(22, (slot - 8) / Math.max(lines.length, 1));
      lines.forEach(function (l, li) {
        l.points.forEach(function (p) {
          if (!isNum(p.v)) return;
          var i = xs.indexOf(p.x);
          var x0 = L + slot * i + slot / 2 - (bw * lines.length) / 2 + bw * li;
          var y0 = Math.min(Y(p.v), Y(0)), hh = Math.max(1, Math.abs(Y(p.v) - Y(0)));
          var fill = opts.signColors ? (p.v < 0 ? '#d8615a' : '#4fb286') : l.color;
          svg.appendChild(s('rect', { x: x0 + 1, y: y0, width: bw - 2, height: hh, rx: 2, fill: fill, class: 'gov-bar-hover', 'data-tip': tipOf(l, p) }));
        });
      });
    } else {
      lines.forEach(function (l) {
        var pts = l.points.filter(function (p) { return isNum(p.v); });
        var coords = pts.map(function (p) { return (L + slot * xs.indexOf(p.x) + slot / 2) + ',' + Y(p.v); });
        if (pts.length > 1) svg.appendChild(s('polyline', { points: coords.join(' '), fill: 'none', stroke: l.color, 'stroke-width': 2.2 }));
        pts.forEach(function (p) {
          var cx = L + slot * xs.indexOf(p.x) + slot / 2;
          svg.appendChild(s('circle', { cx: cx, cy: Y(p.v), r: 3.4, fill: p.v < 0 ? '#d8615a' : l.color }));
          svg.appendChild(s('rect', { x: cx - slot / 2, y: T, width: slot, height: ih, fill: 'transparent', 'data-tip': tipOf(l, p) }));
        });
      });
    }
    return h('div', {}, [svg, lines.length > 1 ? legend(lines) : null]);
  }

  function seriesBlock(b, opts) {
    return card(b.title, [seriesChart(b, opts), b.note ? h('div', { class: 'gov-note', text: b.note }) : null]);
  }

  /** Rosca das fatias (bps somam 10000). Passar o mouse numa fatia mostra o % dela no centro. */
  function donut(items, center, sub) {
    var R = 70, r = 46, C = 90;
    var svg = s('svg', { viewBox: '0 0 180 180', class: 'gov-donut' });
    var a0 = -Math.PI / 2;
    var total = items.reduce(function (t, it) { return t + Math.max(0, it.bps); }, 0) || 1;
    var num = sText(C, C + 2, center, 'gov-donut-num');
    var cap = sText(C, C + 20, sub || '', 'gov-svg-label');
    function show(it) { num.textContent = it ? fmtBps(it.bps) : center; cap.textContent = it ? it.label : (sub || ''); }
    items.forEach(function (it) {
      var frac = Math.max(0, it.bps) / total;
      if (frac <= 0) return;
      var a1 = a0 + frac * Math.PI * 2;
      var el;
      if (frac >= 0.9999) {
        el = s('circle', { cx: C, cy: C, r: (R + r) / 2, fill: 'none', stroke: it.color, 'stroke-width': R - r });
      } else {
        var big = a1 - a0 > Math.PI ? 1 : 0;
        var p = function (rad, a) { return (C + rad * Math.cos(a)).toFixed(2) + ' ' + (C + rad * Math.sin(a)).toFixed(2); };
        var d = 'M ' + p(R, a0) + ' A ' + R + ' ' + R + ' 0 ' + big + ' 1 ' + p(R, a1) + ' L ' + p(r, a1) + ' A ' + r + ' ' + r + ' 0 ' + big + ' 0 ' + p(r, a0) + ' Z';
        el = s('path', { d: d, fill: it.color, stroke: '#141920', 'stroke-width': 1.5, class: 'gov-slice' });
      }
      el.addEventListener('mouseenter', function () { show(it); });
      el.addEventListener('mouseleave', function () { show(null); });
      svg.appendChild(el);
      a0 = a1;
    });
    svg.appendChild(num); svg.appendChild(cap);
    return svg;
  }

  function shareBar(bps, color) {
    var w = clamp(bps / 100, 0, 100);
    return h('div', { class: 'gov-mini-track' }, [h('div', { class: 'gov-mini-fill', style: 'width:' + w + '%' + (color ? ';background:' + color : '') })]);
  }

  /** Faixa min–max da lei, com a marca do valor atual (tick) e do novo (ponto). */
  function rangeBar(min, max, value, now) {
    var span = Math.max(1, max - min);
    var pos = function (v) { return clamp(((v - min) / span) * 100, 0, 100); };
    return h('div', { class: 'gov-range', 'data-tip': 'Faixa da lei: ' + fmtBps(min) + ' a ' + fmtBps(max) }, [
      h('div', { class: 'gov-range-fill', style: 'width:' + pos(value) + '%' }),
      isNum(now) ? h('div', { class: 'gov-range-now', style: 'left:' + pos(now) + '%' }) : null,
    ]);
  }

  var BILL_TONE = { voting: 'info', passed: 'warn', enacted: 'ok', rejected: 'bad', vetoed: 'bad' };
  var VOTE_LABEL = { yes: 'sim', no: 'não', abstain: 'abstenção' };
  var LINE_LABEL = { favor: 'orienta a favor', contra: 'orienta contra', neutra: 'sem orientação' };

  function partyDot(key, i) { return h('i', { class: 'gov-pdot', style: 'background:' + partyColor(key, i) }); }
  function avatar(name, color, small) {
    return h('span', { class: 'gov-avatar' + (small ? ' sm' : ''), style: 'border-color:' + (color || 'var(--line)') + ';color:' + (color || 'var(--muted)'), text: initials(name) });
  }
  /** Rosto simples pelo sinal da aprovação (sem imagem). */
  function moodIcon(v) {
    var tone = v > 5 ? 'ok' : v < -5 ? 'bad' : 'mid';
    var mouth = tone === 'ok' ? 'M7 13 Q10 16 13 13' : tone === 'bad' ? 'M7 15 Q10 12 13 15' : 'M7 14 L13 14';
    return s('svg', { viewBox: '0 0 20 20', class: 'gov-mood ' + tone }, [
      s('circle', { cx: 10, cy: 10, r: 8.5, fill: 'none', 'stroke-width': 1.6 }),
      s('circle', { cx: 7.3, cy: 8, r: 1.1, class: 'eye' }), s('circle', { cx: 12.7, cy: 8, r: 1.1, class: 'eye' }),
      s('path', { d: mouth, fill: 'none', 'stroke-width': 1.6, 'stroke-linecap': 'round' }),
    ]);
  }
  /** Ícone de categoria do projeto (sem foto): %, $ ou pizza. */
  function catIcon(cat) {
    var g = cat === 'tax' ? '%' : cat === 'spending' ? '$' : cat === 'budget' ? '◔' : '§';
    return h('span', { class: 'gov-cat ' + (own(CAT_CLASS, cat) || ''), text: g });
  }

  function yna(r, cls) {
    var t = (r.yes || 0) + (r.no || 0) + (r.abstain || 0) || 1;
    return h('div', { class: 'gov-score ' + (cls || ''), 'data-tip': r.yes + ' sim · ' + r.no + ' não · ' + r.abstain + ' abstenções' }, [
      h('div', { class: 'y', style: 'width:' + (r.yes / t) * 100 + '%' }),
      h('div', { class: 'n', style: 'width:' + (r.no / t) * 100 + '%' }),
      h('div', { class: 'a', style: 'width:' + (r.abstain / t) * 100 + '%' }),
    ]);
  }
  function partyVoteRows(parties, withLine) {
    return h('div', { class: 'gov-pvotes' }, arr(parties).map(function (p, i) {
      return h('div', { class: 'gov-pvote' }, [
        h('span', { class: 'gov-pvote-name' }, [partyDot(p.key, i), p.name + (isNum(p.seats) ? ' (' + p.seats + ')' : '')]),
        withLine && p.line ? h('span', { class: 'gov-chip ' + (p.line === 'favor' ? 'ok' : p.line === 'contra' ? 'bad' : ''), text: own(LINE_LABEL, p.line) || p.line }) : h('span'),
        yna(p, 'thin'),
        h('span', { class: 'gov-pvote-num', text: p.yes + ' · ' + p.no + ' · ' + p.abstain }),
      ]);
    }));
  }
  function totalsLine(r) {
    return h('div', { class: 'gov-score-legend' }, [
      h('span', {}, [h('b', { text: String(r.yes) }), ' sim']),
      h('span', {}, [h('b', { text: String(r.no) }), ' não']),
      h('span', {}, [h('b', { text: String(r.abstain) }), ' abstenções']),
    ]);
  }
  function voteList(list) {
    return h('div', { class: 'gov-votes' }, arr(list).map(function (v) {
      return h('div', { class: 'gov-row' }, [
        h('span', {}, [partyDot(v.party_key), v.name]),
        h('span', { class: 'gov-chip ' + (v.vote === 'yes' ? 'ok' : v.vote === 'no' ? 'bad' : ''), text: own(VOTE_LABEL, v.vote) || v.vote }),
      ]);
    }));
  }

  /** Hemiciclo: cadeiras em arcos, partidos da esquerda para a direita na ordem do motor. */
  function hemicycle(items, total) {
    var n = total || items.reduce(function (t, p) { return t + p.seats; }, 0);
    var W = 300, H = 160, cx = W / 2, cy = H - 8;
    var svg = s('svg', { viewBox: '0 0 ' + W + ' ' + H, class: 'gov-hemi' });
    if (!n) return svg;
    var rows = Math.max(2, Math.min(8, Math.round(Math.sqrt(n / 4))));
    var r0 = 80, r1 = 140, radii = [], sum = 0;
    for (var k = 0; k < rows; k++) { radii.push(r0 + (k / (rows - 1)) * (r1 - r0)); sum += radii[k]; }
    var seats = [], left = n;
    radii.forEach(function (r, k) {
      var c = k === rows - 1 ? left : Math.round((n * r) / sum);
      c = Math.max(1, Math.min(left, c)); left -= c;
      for (var j = 0; j < c; j++) {
        var a = Math.PI - (c === 1 ? Math.PI / 2 : (j / (c - 1)) * Math.PI);
        seats.push({ a: a, x: cx + r * Math.cos(a), y: cy - r * Math.sin(a) });
      }
    });
    seats.sort(function (p, q) { return q.a - p.a; });
    var perInner = Math.max(1, Math.round((n * r0) / sum) - 1);
    var dot = Math.min(11, (Math.PI * r0) / perInner / 2.4, (r1 - r0) / (rows - 1) / 2.4);
    var i = 0;
    items.forEach(function (p, pi) {
      for (var j = 0; j < p.seats && i < seats.length; j++, i++) {
        svg.appendChild(s('circle', { cx: seats[i].x.toFixed(1), cy: seats[i].y.toFixed(1), r: dot.toFixed(1), fill: partyColor(p.key, pi), 'data-tip': p.name + ': ' + p.seats + ' cadeiras' }));
      }
    });
    for (; i < seats.length; i++) svg.appendChild(s('circle', { cx: seats[i].x.toFixed(1), cy: seats[i].y.toFixed(1), r: dot.toFixed(1), fill: '#262e3a', 'data-tip': 'vaga' }));
    svg.appendChild(sText(cx, cy - 6, String(n), 'gov-donut-num'));
    return svg;
  }

  function seatsBlockV2(b, wide) {
    var items = arr(b.items);
    var total = b.total || 0;
    return card(b.title, [h('div', { class: wide ? 'gov-seats-wide' : '' }, [
      hemicycle(items, total),
      h('div', { class: 'gov-rows' }, items.map(function (p, i) {
        return h('div', { class: 'gov-row' }, [h('span', {}, [partyDot(p.key, i), p.name]), h('span', { class: 'gov-row-value', text: p.seats + ' cadeiras' })]);
      }).concat([
        total ? h('div', { class: 'gov-row' }, [h('span', { class: 'gov-row-label', text: 'Maioria simples' }), h('span', { class: 'gov-row-value', text: (Math.floor(total / 2) + 1) + ' de ' + total })]) : null,
        b.president ? h('div', { class: 'gov-row' }, [h('span', { class: 'gov-row-label', text: 'Presidente' }), h('span', { class: 'gov-row-value', text: b.president })]) : null,
      ])),
    ])]);
  }

  function heatColor(v) {
    var a = Math.min(1, Math.abs(v) / 50) * 0.55 + 0.08;
    return v >= 0 ? 'rgba(79,178,134,' + a.toFixed(2) + ')' : 'rgba(216,97,90,' + a.toFixed(2) + ')';
  }
  function sliceRows(list) {
    return h('div', {}, arr(list).map(function (r) {
      var row = divergingRow(r.label, r.v);
      row.classList.add('gov-div-spark');
      row.appendChild(arr(r.trend).length > 1 ? sparkline(r.trend, { unit: 'points', w: 70, h: 20 }) : h('span'));
      return row;
    }));
  }
  function fmtMilli(v) { return (v < 0 ? '-' : v > 0 ? '+' : '') + (Math.abs(v) / 1000).toFixed(1).replace('.', ','); }

  function approvalBlockV2(b, wide) {
    var regions = arr(b.regions), groups = arr(b.groups), cells = arr(b.cells), drivers = arr(b.drivers);
    var parts = [h('div', { class: 'gov-approval-hero' }, [
      h('div', {}, [
        h('div', { class: 'gov-hero' }, [
          h('span', { class: 'gov-hero-num ' + (b.overall > 0 ? 'pos' : b.overall < 0 ? 'neg' : ''), text: isNum(b.overall) ? fmtSigned(b.overall) : '—' }),
          h('span', { class: 'gov-hero-unit', text: 'pontos' + (b.week ? ' · ' + b.week : '') }),
        ]),
        h('div', { class: 'gov-hero-cap', text: 'Aprovação geral, de -100 a +100.' }),
      ]),
      arr(b.trend).length > 1 ? sparkline(b.trend, { unit: 'points', w: 200, h: 54, zero: true }) : null,
    ])];
    parts.push(h('div', { class: wide ? 'gov-grid cols-2' : 'gov-stack', style: 'margin-top:12px' }, [
      regions.length ? h('div', {}, [h('div', { class: 'gov-sublabel', text: 'Por região' }), sliceRows(regions)]) : null,
      groups.length ? h('div', {}, [h('div', { class: 'gov-sublabel', text: 'Por renda' }), sliceRows(groups)]) : null,
    ]));
    if (cells.length && regions.length && groups.length) {
      var grid = h('div', { class: 'gov-heat', style: 'grid-template-columns:140px repeat(' + groups.length + ',1fr)' }, [h('span')].concat(groups.map(function (g) { return h('span', { class: 'gov-heat-h', text: g.label }); })));
      regions.forEach(function (r) {
        grid.appendChild(h('span', { class: 'gov-heat-r', text: r.label }));
        groups.forEach(function (g) {
          var c = cells.filter(function (x) { return x.region === r.key && x.group === g.key; })[0];
          grid.appendChild(c ? h('span', { class: 'gov-heat-c', style: 'background:' + heatColor(c.v), text: fmtSigned(c.v), 'data-tip': r.label + ' · ' + g.label + ': ' + fmtSigned(c.v) }) : h('span', { class: 'gov-heat-c', text: '—' }));
        });
      });
      parts.push(h('div', { style: 'margin-top:16px' }, [h('div', { class: 'gov-sublabel', text: 'Região × renda' }), grid]));
    }
    if (drivers.length) {
      var dmax = drivers.reduce(function (m, d) { return Math.max(m, Math.abs(d.v)); }, 1);
      parts.push(h('div', { style: 'margin-top:16px' }, [
        h('div', { class: 'gov-sublabel', text: 'O que pesa na aprovação (pontos)' }),
        h('div', {}, drivers.map(function (d) {
          var pct = (Math.abs(d.v) / dmax) * 50, cls = d.v > 0 ? 'pos' : d.v < 0 ? 'neg' : '';
          return h('div', { class: 'gov-div' }, [
            h('span', { text: d.label }),
            h('div', { class: 'gov-div-track' }, [d.v !== 0 ? h('div', { class: 'gov-div-fill ' + cls, style: 'width:' + pct + '%' }) : null]),
            h('span', { class: 'gov-div-val ' + cls, text: fmtMilli(d.v) }),
          ]);
        })),
      ]));
    }
    if (b.note) parts.push(h('div', { class: 'gov-note', text: b.note }));
    return card(b.title, parts);
  }

  var PORTFOLIO_LABEL = { security: 'Segurança', health: 'Saúde', education: 'Educação', infrastructure: 'Infraestrutura' };
  function personCard(p, i) {
    var digits = p.phone_digits;
    return h('div', { class: 'gov-card gov-person' }, [
      h('div', { class: 'gov-person-head' }, [
        avatar(p.name, partyColor(p.party_key, i)),
        h('div', {}, [h('div', { class: 'gov-role', text: p.role }), h('div', { class: 'gov-name', text: p.name })]),
      ]),
      p.party ? h('div', { class: 'gov-meta' }, [partyDot(p.party_key, i), p.party + (p.region ? ' · ' + p.region : '')]) : p.region ? h('div', { class: 'gov-meta', text: p.region }) : null,
      p.portfolio || isNum(p.budget_cents) ? h('div', { class: 'gov-chips' }, [
        p.portfolio ? h('span', { class: 'gov-chip', text: 'Pasta: ' + (own(PORTFOLIO_LABEL, p.portfolio) || p.portfolio) }) : null,
        isNum(p.budget_cents) ? h('span', { class: 'gov-chip', text: fmtUsd(p.budget_cents) + '/semana' }) : null,
      ]) : null,
      p.note ? h('div', { class: 'gov-meta', text: p.note }) : null,
      p.phone ? h('div', { class: 'gov-phone' }, [
        h('span', { text: p.phone }),
        digits ? h('button', { class: 'gov-btn gov-btn-sm', onclick: function () { copyText(digits); } }, ['Copiar']) : null,
      ]) : null,
    ]);
  }
  function peopleBlock(b) {
    var items = arr(b.items);
    return h('div', { class: 'gov-stack' }, [
      h('div', { class: 'gov-dash-title', text: b.title + ' (' + items.length + ')' }),
      items.length ? h('div', { class: 'gov-grid cols-auto gov-people-grid' }, items.map(personCard)) : empty('Ninguém no cargo.'),
    ]);
  }
  function feedBlock(b) {
    var items = arr(b.items);
    return card(b.title, [items.length ? h('div', { class: 'gov-log' }, items.map(function (it) {
      return h('div', { class: 'gov-log-item' }, [h('time', { text: it.date }), h('span', { class: 'gov-dot ' + toneClass(it.tone) }), h('span', { text: it.text })]);
    })) : empty('Nada registrado ainda.')]);
  }
  function factsBlock(b) {
    return card(b.title, [rowsTable(arr(b.items).map(function (f) { return { label: f.label, display: f.value }; }))]);
  }

  function blockOf(vm, kind, title) {
    return arr(vm.dash && vm.dash.blocks).filter(function (b) { return b && b.kind === kind && (!title || b.title === title); })[0] || null;
  }
  function headOf(vm) { return (vm.dash && vm.dash.head) || {}; }

  // ---------------------------------------------------------------------------------------------
  // Barra do topo (toda visão v2) e indicadores da Fazenda
  // ---------------------------------------------------------------------------------------------

  function headBar(vm) {
    var hd = headOf(vm), chips = [];
    if (hd.governor) {
      chips.push(h('div', { class: 'gov-hchip' }, [
        avatar(hd.governor.name, partyColor(hd.governor.party_key), true),
        h('div', {}, [
          h('div', { class: 'gov-hchip-name', text: hd.governor.name }),
          h('div', { class: 'gov-hchip-sub' }, isNum(hd.approval)
            ? [moodIcon(hd.approval), 'Aprovação ' + fmtSigned(hd.approval) + (hd.approval_week ? ' · ' + hd.approval_week.replace(/^\d{4}-/, '') : '')]
            : ['Governador' + (hd.governor.party ? ' · ' + hd.governor.party : '')]),
        ]),
      ]));
    }
    if (hd.opposition) {
      chips.push(h('div', { class: 'gov-hchip', 'data-tip': 'Maior bancada fora do partido do governador (não há pesquisa por partido)' }, [
        avatar(hd.opposition.name, partyColor(hd.opposition.key), true),
        h('div', {}, [
          h('div', { class: 'gov-hchip-name', text: hd.opposition.name }),
          h('div', { class: 'gov-hchip-sub', text: 'Oposição · ' + hd.opposition.seats + ' de ' + hd.opposition.total + ' cadeiras' }),
        ]),
      ]));
    }
    if (isNum(hd.balance_cents)) {
      var d = isNum(hd.balance_prev_cents) ? hd.balance_cents - hd.balance_prev_cents : null;
      chips.push(h('div', { class: 'gov-hstat' }, [
        h('div', { class: 'gov-hstat-label', text: hd.balance_cents < 0 ? 'Tesouro (dívida)' : 'Tesouro' }),
        h('div', { class: 'gov-hstat-value' + (hd.balance_cents < 0 ? ' neg' : ''), text: fmtUsd(hd.balance_cents) }),
        d !== null ? h('div', { class: 'gov-delta ' + toneOf(d, 'up'), text: (d === 0 ? 'igual' : fmtDelta(d, 'cents')) + ' na semana' }) : null,
      ]));
    }
    if (hd.election) {
      chips.push(h('div', { class: 'gov-hstat' }, [
        h('div', { class: 'gov-hstat-label', text: 'Próxima eleição' }),
        h('div', { class: 'gov-hstat-value', text: hd.election }),
        isNum(hd.days_to_election) ? h('div', { class: 'gov-delta', text: 'em ' + hd.days_to_election + (hd.days_to_election === 1 ? ' dia' : ' dias') }) : null,
      ]));
    }
    return chips;
  }

  /** Barra horizontal com marcador central: variação de -15% a +15%. */
  function gauge(label, valueText, bps, opts) {
    opts = opts || {};
    var pos = isNum(bps) ? 50 + clamp(bps / 1500, -1, 1) * 50 : null;
    return h('div', { class: 'gov-gauge' }, [
      h('div', { class: 'gov-gauge-head' }, [h('span', { text: label }), h('b', { class: opts.neg ? 'neg' : '', text: valueText })]),
      h('div', { class: 'gov-gauge-track', 'data-tip': opts.tip || '' }, [
        h('i', { class: 'mid' }),
        pos !== null ? h('i', { class: 'mark ' + (opts.tone || ''), style: 'left:' + pos + '%' }) : null,
      ]),
      h('div', { class: 'gov-gauge-scale' }, [h('span', { text: '-15%' }), h('span', { class: 'gov-delta ' + (opts.tone || ''), text: opts.caption || '' }), h('span', { text: '+15%' })]),
    ]);
  }
  function fazendaGauges(vm) {
    var hd = headOf(vm), out = [];
    if (isNum(hd.revenue_cents)) {
      var rb = isNum(hd.revenue_prev_cents) && hd.revenue_prev_cents !== 0 ? Math.trunc(((hd.revenue_cents - hd.revenue_prev_cents) * 10000) / Math.abs(hd.revenue_prev_cents)) : null;
      out.push(gauge('Receita do estado (semana)', fmtUsd(hd.revenue_cents), rb, {
        tone: toneOf(rb, 'up'), caption: rb === null ? '' : (rb > 0 ? '+' : '') + fmtBps(rb) + ' vs anterior',
        tip: 'Variação da receita sobre a semana anterior',
      }));
    }
    if (isNum(hd.result_cents)) {
      var d = isNum(hd.result_prev_cents) ? hd.result_cents - hd.result_prev_cents : null;
      var base = isNum(hd.revenue_prev_cents) && hd.revenue_prev_cents ? hd.revenue_prev_cents : null;
      var db = d !== null && base ? Math.trunc((d * 10000) / base) : null;
      out.push(gauge(hd.result_cents < 0 ? 'Déficit da semana' : 'Superávit da semana', fmtUsd(hd.result_cents), db, {
        neg: hd.result_cents < 0, tone: toneOf(d, 'up'),
        caption: d === null ? '' : (d > 0 ? '▲ ' : d < 0 ? '▼ ' : '') + fmtDelta(d, 'cents') + ' vs anterior',
        tip: 'Variação do resultado, em % da receita da semana anterior',
      }));
    }
    return out.length ? h('div', { class: 'gov-gauges' }, out) : null;
  }

  function governorCard(vm, roleText) {
    var hd = headOf(vm);
    if (!hd.governor) return null;
    return h('div', { class: 'gov-card gov-person gov-resp' }, [
      h('div', { class: 'gov-person-head' }, [
        avatar(hd.governor.name, partyColor(hd.governor.party_key)),
        h('div', {}, [h('div', { class: 'gov-role', text: roleText }), h('div', { class: 'gov-name', text: hd.governor.name })]),
      ]),
      hd.governor.party ? h('div', { class: 'gov-meta' }, [partyDot(hd.governor.party_key), hd.governor.party]) : null,
      isNum(hd.approval) ? h('div', { class: 'gov-resp-approval' }, [moodIcon(hd.approval), h('b', { text: fmtSigned(hd.approval) }), h('span', { class: 'gov-meta', text: ' aprovação do governo (' + (hd.approval_week || 'pesquisa') + ')' })]) : null,
    ]);
  }

  /** Abas internas de um cartão (estado guardado em state.ui[key]). */
  function innerTabs(key, tabs, def) {
    var cur = state.ui[key] || def;
    if (!tabs.some(function (t) { return t.key === cur; })) cur = tabs[0].key;
    var bar = h('div', { class: 'gov-itabs' }, tabs.map(function (t) {
      return h('button', { class: t.key === cur ? 'on' : '', text: t.label, onclick: function () { state.ui[key] = t.key; render(); } });
    }));
    var body = tabs.filter(function (t) { return t.key === cur; })[0].build();
    return h('div', { class: 'gov-card gov-tabcard' }, [bar, h('div', { class: 'gov-tabbody' }, [body])]);
  }

  // ---------------------------------------------------------------------------------------------
  // Explicação das ações (todo diálogo de confirmação): o que acontece, quem decide, se volta atrás
  // ---------------------------------------------------------------------------------------------

  var TAX_NAME = { income: 'imposto de renda', consumption: 'imposto de consumo' };
  function explain(a, values) {
    var vm = state.vm, hd = headOf(vm), what = [], who = '', back = '';
    var days = isNum(hd.vote_days) ? hd.vote_days : null, sdays = isNum(hd.sanction_days) ? hd.sanction_days : null;
    var lawPath = 'A Assembleia vota' + (days !== null ? ' em até ' + days + (days === 1 ? ' dia' : ' dias') : '') +
      '; se aprovar, você sanciona ou veta' + (sdays !== null ? ' em até ' + sdays + (sdays === 1 ? ' dia' : ' dias') : '') + '. Vale na semana seguinte à sanção.';
    var n = function (k) { return toInt(values[k]); };
    if (a.action === 'bill.propose' && a.kind === 'set_tax_rate') {
      var taxes = blockOf(vm, 'taxes'), it = taxes && arr(taxes.items).filter(function (x) { return x.key === a.tax; })[0];
      var nb = n('rate_bps'), from = it ? (isNum(it.next_rate_bps) ? it.next_rate_bps : it.rate_bps) : null;
      what.push('O ' + (own(TAX_NAME, a.tax) || 'imposto') + (from !== null ? ' passa de ' + fmtBps(from) : ' vai') + ' para ' + (nb !== null ? fmtBps(nb) : '?') + ' se a Assembleia aprovar.');
      if (it && isNum(it.base_cents) && nb !== null && isNum(it.revenue_cents)) {
        var est = taxEstimate(it, nb);
        if (est !== null) what.push('Arrecadação estimada: ' + fmtUsd(est) + ' por semana (' + fmtDelta(est - it.revenue_cents, 'cents') + ' sobre ' + (taxes.week || 'a última semana') + '). ' +
          (it.laffer ? 'Estimativa com a base da última semana fechada e a resposta da economia: acima de ' + fmtBps(it.laffer.ref_bps) + ', a base encolhe.' : 'Estimativa com a base da última semana fechada.'));
      }
      who = lawPath; back = 'Pode ser mudado depois por outra lei. Enquanto estiver em votação, o projeto não pode ser retirado por aqui.';
    } else if (a.action === 'bill.propose' && a.kind === 'set_spending_total') {
      var b = blockOf(vm, 'budget'), w = n('weekly_cents');
      what.push('O gasto semanal do estado ' + (b ? 'passa de ' + fmtUsd(b.total_cents) + ' ' : 'vai ') + 'para ' + (w !== null ? fmtUsd(w) : '?') + ', mantendo a fatia de cada área.');
      if (b && w !== null) what.push('Despesa: ' + fmtDelta(w - b.total_cents, 'cents') + ' por semana.');
      who = lawPath; back = 'Pode ser mudado depois por outra lei.';
    } else if (a.action === 'bill.propose' && a.kind === 'set_budget_shares') {
      what.push('Redistribui o gasto entre as áreas sem mudar o total: ' + sharesText(a, values) + '.');
      who = lawPath; back = 'Pode ser mudado depois por outra lei ou, dentro do limite, por decreto.';
    } else if (a.action === 'budget.decree') {
      var bd = blockOf(vm, 'budget');
      what.push('Remaneja o gasto entre as áreas, sem mudar o total: ' + sharesText(a, values) + '.');
      who = 'Efeito direto, sem votação: vale a partir de ' + ((bd && bd.decree_target) || 'a semana seguinte') + '.';
      back = 'Só um decreto por semana. Um novo decreto na semana seguinte pode desfazer, sempre dentro do limite' + (isNum(hd.decree_shift_bps) ? ' de ' + fmtBps(hd.decree_shift_bps) + ' por área' : '') + ' a partir da última lei.';
    } else if (a.action === 'budget.freeze') {
      var bf = blockOf(vm, 'budget'), parts = [], total = 0, before = 0;
      arr(bf && bf.items).forEach(function (it) {
        var v = n(it.key);
        if (v === null) return;
        var base = isNum(it.freeze_base_cents) ? it.freeze_base_cents : it.cents;
        total += frozenEst(base, v);
        before += frozenEst(base, freezeStart(it));
        if (v > 0) parts.push(it.label + ' ' + fmtBps(v));
      });
      what.push(parts.length ? 'Congela parte do gasto: ' + parts.join(', ') + '. Esse dinheiro não vai para outra área: fica no caixa do estado.' : 'Libera todo o gasto contingenciado: as áreas voltam a receber o que a lei manda.');
      if (bf) what.push('No caixa: ' + fmtUsd(total) + ' por semana deixam de ser gastos (' + fmtDelta(total - before, 'cents') + ' sobre o decreto em vigor).');
      if (parts.length) what.push(freezeCostText(bf));
      if (bf && bf.freeze_opinion) what.push('A folha de pagamento não é contingenciada: o corte sai só das contas de fornecedor da área.');
      who = 'Efeito direto, sem votação: vale a partir de ' + ((bf && bf.freeze_target) || 'a semana seguinte') + '.';
      back = 'Só um contingenciamento por semana. Um novo decreto pode descongelar tudo ou em parte' +
        (bf && bf.freeze_opinion ? '; metade da aprovação perdida volta aos poucos depois disso.' : '.');
    } else if (a.action === 'bill.sanction') {
      what.push('O projeto ' + a.bill + ' vira lei e vale na semana seguinte.');
      who = 'Decisão sua, final.'; back = 'Não pode ser desfeito: depois de sancionado, só outra lei muda.';
    } else if (a.action === 'bill.veto') {
      what.push('O projeto ' + a.bill + ' é vetado e arquivado; a lei atual continua.');
      who = 'Decisão sua, final.'; back = 'Não pode ser desfeito.';
    } else if (a.action === 'bill.position') {
      var pv = n('position');
      what.push('O governo passa a ' + (pv === 1 ? 'pedir voto a favor' : pv === -1 ? 'pedir voto contra' : 'não orientar o voto') + ' no projeto ' + a.bill + '. A posição do governo entra no cálculo do voto de cada deputado.');
      who = 'A Assembleia decide na votação.'; back = 'Pode mudar a posição de novo enquanto o projeto estiver em votação.';
    } else {
      return null;
    }
    return h('div', { class: 'gov-explain' }, [
      h('div', { class: 'gov-explain-row' }, [h('b', { text: 'O que acontece' })].concat(what.map(function (t) { return h('p', { text: t }); }))),
      who ? h('div', { class: 'gov-explain-row' }, [h('b', { text: 'Quem decide' }), h('p', { text: who })]) : null,
      back ? h('div', { class: 'gov-explain-row ' + (/Não pode/.test(back) ? 'final' : '') }, [h('b', { text: 'Dá para voltar atrás?' }), h('p', { text: back })]) : null,
    ]);
  }
  function sharesText(a, values) {
    var b = blockOf(state.vm, 'budget'), parts = [];
    (a.inputs || []).forEach(function (inp) {
      if (inp.unit !== 'bps') return;
      var v = toInt(values[inp.name]);
      var it = b && arr(b.items).filter(function (x) { return x.key === inp.name; })[0];
      var label = it ? it.label : inp.label.replace(/\s*\(.*$/, '');
      if (v === null) return;
      if (it && it.share_bps === v) return;
      parts.push(label + ' ' + (it ? fmtBps(it.share_bps) + ' → ' : '') + fmtBps(v));
    });
    return parts.length ? parts.join(', ') : 'mesmas fatias de hoje';
  }

  // ---------------------------------------------------------------------------------------------
  // Fazenda: Impostos (visão revenue)
  // ---------------------------------------------------------------------------------------------

  var TAX_STEP = 50; // 0,50 p.p. por clique

  function taxEditor(vm, b, ctx) {
    var items = arr(b.items);
    var edits = state.taxEdits;
    var rows = [], totalNow = 0, totalEst = 0, haveAll = true, changed = [];
    items.forEach(function (it) {
      var a = isNum(it.propose) ? actionByIndex(it.propose) : null;
      if (a) ctx.handled[a.index] = true;
      var inp = a && (a.inputs || []).filter(function (x) { return x.name === 'rate_bps'; })[0];
      var min = isNum(it.min_bps) ? it.min_bps : inp && isNum(inp.min) ? inp.min : 0;
      var max = isNum(it.max_bps) ? it.max_bps : inp && isNum(inp.max) ? inp.max : 10000;
      var lawRate = isNum(it.next_rate_bps) ? it.next_rate_bps : it.rate_bps;
      var val = isNum(edits[it.key]) ? edits[it.key] : lawRate;
      var isChanged = val !== lawRate;
      if (isChanged) changed.push({ it: it, a: a, val: val });
      var est = taxEstimate(it, val);
      if (isNum(it.revenue_cents)) totalNow += it.revenue_cents; else haveAll = false;
      totalEst += isChanged ? (est !== null ? est : (it.revenue_cents || 0)) : (it.revenue_cents || 0);
      function set(v) { v = clamp(v, min, max); if (v === lawRate) delete edits[it.key]; else edits[it.key] = v; render(); }
      var box = h('input', { class: 'gov-rate-input', value: pctBox(val), inputmode: 'decimal', maxlength: '6', disabled: !a,
        onchange: function (e) { var p = parsePct(e.target.value); if (p === null) { e.target.value = pctBox(val); toast('Digite a alíquota, por exemplo 9,50'); } else set(p); } });
      rows.push(h('div', { class: 'gov-tax-row' + (isChanged ? ' changed' : '') }, [
        h('div', { class: 'gov-tax-name' }, [
          h('div', { class: 'gov-strong', text: it.label }),
          h('div', { class: 'gov-meta', text: (it.base_label || 'base') + (isNum(it.base_cents) ? ': ' + fmtUsd(it.base_cents) + '/semana' : '') }),
          isNum(it.next_rate_bps) && it.next_rate_bps !== it.rate_bps ? h('div', { class: 'gov-meta info', text: 'Em vigor ' + fmtBps(it.rate_bps) + '; ' + fmtBps(it.next_rate_bps) + ' a partir de ' + (it.next_from || 'breve') }) : null,
        ]),
        h('div', { class: 'gov-tax-ctl' }, [
          h('div', { class: 'gov-stepper' }, [
            h('button', { class: 'gov-step', text: '−', disabled: !a || val <= min, 'data-tip': '-0,50 p.p.', onclick: function () { set(val - TAX_STEP); } }),
            h('label', { class: 'gov-rate-box' }, [box, h('span', { text: '%' })]),
            h('button', { class: 'gov-step', text: '+', disabled: !a || val >= max, 'data-tip': '+0,50 p.p.', onclick: function () { set(val + TAX_STEP); } }),
          ]),
          rangeBar(min, max, val, lawRate),
          isChanged ? h('div', { class: 'gov-meta', text: 'Lei: ' + fmtBps(lawRate) + ' → proposta ' + fmtBps(val) }) : null,
        ]),
        h('div', { class: 'gov-tax-money' }, isChanged && est !== null ? [
          h('div', { class: 'gov-strong', text: fmtUsd(est) }),
          h('div', { class: 'gov-delta ' + toneOf(est - (it.revenue_cents || 0), 'up'), text: fmtDelta(est - (it.revenue_cents || 0), 'cents') + ' · estimativa' }),
          h('div', { class: 'gov-meta', text: 'hoje ' + fmtUnit(it.revenue_cents, 'cents') }),
        ] : [
          h('div', { class: 'gov-strong', text: fmtUnit(it.revenue_cents, 'cents') }),
          h('div', { class: 'gov-meta', text: isNum(it.share_bps) ? fmtBps(it.share_bps) + ' da receita' : (b.week || '') }),
        ]),
      ]));
    });
    var dTotal = totalEst - totalNow;
    var first = changed[0];
    var confirmBtn = h('button', { class: 'gov-btn gov-btn-primary', disabled: !first || !first.a, onclick: function () {
      if (!first || !first.a) return;
      var form = formOf(first.a);
      form.rate_bps = String(first.val);
      confirmAction(first.a, form, { onSent: function () { delete state.taxEdits[first.it.key]; } });
    } }, [changed.length > 1 ? 'Propor lei: ' + first.it.label : 'Propor projeto de lei']);
    return h('div', { class: 'gov-tax-editor' }, [
      h('div', { class: 'gov-tax-head' }, [h('span', { text: 'Imposto' }), h('span', { text: 'Alíquota' }), h('span', { text: 'Receita da semana' + (b.week ? ' (' + b.week + ')' : '') })]),
      h('div', {}, rows),
      h('div', { class: 'gov-tax-foot' }, [
        h('div', {}, [h('span', { class: 'gov-meta', text: 'Total hoje ' }), h('b', { text: haveAll ? fmtUsd(totalNow) : '—' })]),
        changed.length ? h('div', {}, [h('span', { class: 'gov-meta', text: 'Total estimado ' }), h('b', { text: fmtUsd(totalEst) }), h('span', { class: 'gov-delta ' + toneOf(dTotal, 'up'), text: ' ' + fmtDelta(dTotal, 'cents') })]) : null,
      ]),
      changed.length ? h('div', { class: 'gov-note' }, [
        items.some(function (x) { return x.laffer; })
          ? 'Estimativa com a crise: a base da última semana fechada encolhe quando o imposto passa da alíquota de referência, e imposto alto demais arrecada menos. Não prevê a reação da opinião. '
          : 'Estimativa = base real da última semana fechada × alíquota nova; não prevê a reação da economia nem da opinião. ',
        changed.length > 1 ? 'A lei muda um imposto por projeto: este envia o do ' + first.it.label.toLowerCase() + '; o outro fica aqui para você confirmar depois.' : '',
      ]) : h('div', { class: 'gov-note', text: b.note || 'Use − e + ou digite a alíquota para ver a estimativa.' }),
      h('div', { class: 'gov-form-foot' }, [
        h('button', { class: 'gov-btn gov-btn-ghost', disabled: !changed.length, onclick: function () { state.taxEdits = {}; render(); } }, ['Cancelar']),
        h('span', { 'data-tip': 'Alíquota só muda por lei: não existe decreto de imposto.' }, [h('button', { class: 'gov-btn', disabled: true }, ['Decreto'])]),
        confirmBtn,
      ]),
    ]);
  }

  function taxLawTable(b) {
    var head = h('div', { class: 'gov-tr gov-th' }, ['Imposto', 'Em vigor', 'Arrecadou', 'Média 4 sem.', 'Participação', 'Tendência'].map(function (t) { return h('span', { text: t }); }));
    var rows = arr(b.items).map(function (it) {
      var rate = h('span', { class: 'gov-rate' }, [h('b', { text: fmtBps(it.rate_bps) })]);
      if (isNum(it.next_rate_bps) && it.next_rate_bps !== it.rate_bps) rate.appendChild(h('span', { class: 'gov-chip info', text: '→ ' + fmtBps(it.next_rate_bps) + (it.next_from ? ' em ' + it.next_from : '') }));
      return h('div', { class: 'gov-tr' }, [
        h('span', {}, [h('div', { class: 'gov-strong', text: it.label }), h('div', { class: 'gov-meta', text: (it.base_label || '') + (isNum(it.base_cents) ? ' ' + fmtUsd(it.base_cents) : '') })]),
        rate,
        h('span', { class: 'gov-strong', text: fmtUnit(it.revenue_cents, 'cents') }),
        h('span', { text: isNum(it.avg4_cents) ? fmtUsd(it.avg4_cents) : '—', 'data-tip': isNum(it.avg4_cents) ? 'Média das últimas 4 semanas fechadas' : 'Ainda não há 4 semanas fechadas' }),
        h('span', {}, [h('div', { text: isNum(it.share_bps) ? fmtBps(it.share_bps) : '—' }), isNum(it.share_bps) ? shareBar(it.share_bps) : null]),
        h('span', {}, [sparkline(it.trend, { unit: 'cents', w: 110, h: 26 })]),
      ]);
    });
    return h('div', {}, [h('div', { class: 'gov-table gov-table-taxes' }, [head].concat(rows)), b.note ? h('div', { class: 'gov-note', text: b.note }) : null]);
  }

  function budgetSide(vm, b) {
    if (!b) return null;
    var items = arr(b.items);
    var colors = items.map(function (it, i) { return own(AREA_COLORS, it.key) || SERIES_COLORS[i % SERIES_COLORS.length]; });
    return card('Orçamento por área', [
      h('div', { class: 'gov-donut-wrap' }, [donut(items.map(function (it, i) { return { bps: it.share_bps, color: colors[i], label: it.label }; }), fmtUsd(b.total_cents), 'por semana')]),
      h('div', { class: 'gov-compare' }, [
        h('div', {}, [h('div', { class: 'gov-meta', text: b.cur_label || 'Lei' }), h('b', { text: fmtUsd(b.total_cents) })]),
        isNum(b.prev_total_cents) ? h('div', {}, [h('div', { class: 'gov-meta', text: b.prev_label || 'Semana anterior' }), h('b', { text: fmtUsd(b.prev_total_cents) })]) : null,
      ]),
      isNum(b.frozen_total_cents) && b.frozen_total_cents > 0 ? h('div', { class: 'gov-compare gov-freeze-sum' }, [
        h('div', {}, [h('div', { class: 'gov-meta', text: 'Contingenciado' }), h('b', { class: 'bad', text: '−' + fmtUsd(b.frozen_total_cents) })]),
        h('div', {}, [h('div', { class: 'gov-meta', text: 'Gasto efetivo' }), h('b', { text: fmtUsd(items.every(function (it) { return isNum(it.effective_cents); }) ? items.reduce(function (t, it) { return t + it.effective_cents; }, 0) : b.total_cents - b.frozen_total_cents) })]),
      ]) : null,
      h('div', { class: 'gov-legend gov-legend-col' }, items.map(function (it, i) {
        return h('span', {}, [h('i', { style: 'background:' + colors[i] }), it.label + ' ' + fmtBps(it.share_bps)]);
      })),
    ]);
  }

  function renderRevenue(vm, root, ctx) {
    var taxes = blockOf(vm, 'taxes'), budget = blockOf(vm, 'budget'), kpis = blockOf(vm, 'kpis');
    var result = blockOf(vm, 'series', 'Resultado por semana (receita menos despesa)');
    var byTax = blockOf(vm, 'series', 'Arrecadação por imposto'), regions = blockOf(vm, 'facts');
    var left = h('div', { class: 'gov-stack' }, [
      budgetSide(vm, budget),
      governorCard(vm, 'Governador · responde pela Fazenda'),
      result ? seriesBlock(result, { h: 150, signColors: true }) : null,
    ]);
    var right = h('div', { class: 'gov-stack' }, [
      taxes ? innerTabs('revenue', [
        { key: 'receita', label: 'Receita', build: function () { return taxEditor(vm, taxes, ctx); } },
        { key: 'lei', label: 'Legislação', build: function () { return h('div', { class: 'gov-stack' }, [taxLawTable(taxes), kpis ? kpisBlock(kpis) : null, byTax ? seriesChart(byTax) : null]); } },
        { key: 'criacao', label: 'Criação', build: function () {
          return h('div', { class: 'gov-empty-state' }, [
            h('b', { text: 'Criar um imposto novo ainda não existe no mundo.' }),
            h('p', { text: 'Hoje o estado tem dois impostos (renda e consumo), e só a alíquota deles muda, por lei. Impostos novos dependem de simulação nova no motor (fase 2).' }),
          ]);
        } },
      ], 'receita') : card('Impostos', [empty('Parâmetros fiscais ainda não definidos.')]),
      regions ? factsBlock(regions) : null,
    ]);
    root.appendChild(fazendaGauges(vm) || h('span'));
    root.appendChild(h('div', { class: 'gov-fazenda' }, [left, right]));
  }

  // ---------------------------------------------------------------------------------------------
  // Fazenda: Orçamento (visão fiscal), pastas e Tesouro
  // ---------------------------------------------------------------------------------------------

  var SHARE_STEP = 50;     // 0,50 p.p. por clique
  var SEGMENT_BPS = 500;   // cada segmento da barra = 5% do gasto total

  function decreeEditor(vm, b, ctx) {
    var a = isNum(b.decree) ? actionByIndex(b.decree) : null;
    if (a) ctx.handled[a.index] = true;
    var hd = headOf(vm), shift = isNum(hd.decree_shift_bps) ? hd.decree_shift_bps : null;
    var items = arr(b.items), edits = state.decreeEdits, sum = 0, changed = false, moved = [], vals = {};
    var blocked = !a ? 'Só o governador em exercício decreta.' : b.decree_used ? 'Já existe um decreto para ' + (b.decree_target || 'a próxima semana') + ' (um por semana).' : null;
    var rows = items.map(function (it, i) {
      var color = own(AREA_COLORS, it.key) || SERIES_COLORS[i % SERIES_COLORS.length];
      var base = isNum(it.law_bps) ? it.law_bps : it.share_bps;
      var lo = shift !== null ? Math.max(0, base - shift) : 0, hi = shift !== null ? Math.min(10000, base + shift) : 10000;
      // Ponto de partida dentro da mesma faixa que o motor confere (|fatia − lei| ≤ limite): com lei
      // nova pendente, a fatia em vigor pode estar fora dela e o decreto seria recusado.
      var start = clamp(it.share_bps, lo, hi);
      if (start !== it.share_bps) moved.push(it.label);
      var val = isNum(edits[it.key]) ? clamp(edits[it.key], lo, hi) : start;
      vals[it.key] = val;
      sum += val;
      if (val !== it.share_bps) changed = true;
      function set(v) { v = clamp(v, lo, hi); if (v === start) delete edits[it.key]; else edits[it.key] = v; render(); }
      var segs = [];
      for (var k = 1; k <= 10; k++) {
        (function (k) {
          var fill = clamp((val - (k - 1) * SEGMENT_BPS) / SEGMENT_BPS, 0, 1);
          var target = clamp(k * SEGMENT_BPS, lo, hi);
          segs.push(h('button', { class: 'gov-seg-cell', disabled: !!blocked, 'data-tip': 'Ir para ' + fmtBps(target), onclick: function () { set(target); } }, [
            h('i', { style: 'width:' + fill * 100 + '%;background:' + color }),
          ]));
        })(k);
      }
      var money = ofBps(b.total_cents, val);
      return h('div', { class: 'gov-dec-row' + (val !== it.share_bps ? ' changed' : '') }, [
        h('button', { class: 'gov-dec-name', onclick: function () { state.ui.fiscal = 'pasta:' + it.key; render(); }, 'data-tip': 'Abrir a pasta' }, [
          h('i', { class: 'gov-sw', style: 'background:' + color }),
          h('span', {}, [h('div', { class: 'gov-strong', text: it.label }), h('div', { class: 'gov-meta', text: it.holder || 'sem secretário' })]),
        ]),
        h('div', { class: 'gov-segs' }, segs),
        h('div', { class: 'gov-stepper' }, [
          h('button', { class: 'gov-step', text: '−', disabled: !!blocked || val <= lo, onclick: function () { set(val - SHARE_STEP); } }),
          h('span', { class: 'gov-dec-val', text: fmtBps(val) }),
          h('button', { class: 'gov-step', text: '+', disabled: !!blocked || val >= hi, onclick: function () { set(val + SHARE_STEP); } }),
        ]),
        h('div', { class: 'gov-dec-money' }, [
          h('div', { class: 'gov-strong', text: fmtUsd(money) + '/sem.' }),
          h('div', { class: 'gov-meta', text: shift !== null ? 'faixa ' + fmtBps(lo) + '–' + fmtBps(hi) : 'faixa não informada' }),
        ]),
      ]);
    });
    var diff = 10000 - sum;
    var sumText = diff === 0 ? 'Soma 100,00%' : diff > 0 ? 'Faltam ' + fmtBps(diff) : 'Sobram ' + fmtBps(-diff);
    var ok = !blocked && changed && diff === 0;
    return h('div', { class: 'gov-stack' }, [
      h('div', { class: 'gov-meta', text: 'Decreto: remaneja as fatias (o total não muda), até ' + (shift !== null ? fmtBps(shift) : '?') + ' por área a partir da última lei; vale de ' + (b.decree_target || 'a próxima semana') + '. Cada segmento = 5% do gasto.' }),
      h('div', {}, rows),
      h('div', { class: 'gov-tax-foot' }, [
        h('div', { class: 'gov-sum ' + (diff === 0 ? 'ok' : 'bad') }, [h('span', { text: 'Fatias' }), h('b', { text: sumText })]),
        h('div', {}, [h('span', { class: 'gov-meta', text: 'Total semanal ' }), h('b', { text: fmtUsd(b.total_cents) })]),
      ]),
      blocked ? h('div', { class: 'gov-note', text: blocked }) : null,
      !blocked && moved.length ? h('div', { class: 'gov-note', text: 'Fora da faixa do decreto (a última lei mudou as fatias): ' + moved.join(', ') + '. O editor já partiu do valor mais próximo dentro da faixa; ajuste as outras áreas para somar 100,00%.' }) : null,
      h('div', { class: 'gov-form-foot' }, [
        h('button', { class: 'gov-btn gov-btn-ghost', disabled: !Object.keys(edits).length, onclick: function () { state.decreeEdits = {}; render(); } }, ['Cancelar']),
        h('span', { 'data-tip': ok ? '' : blocked || (diff !== 0 ? 'As fatias precisam somar 100,00%.' : 'Mude ao menos uma área.') }, [
          h('button', { class: 'gov-btn gov-btn-primary', disabled: !ok, onclick: function () {
            var form = formOf(a);
            items.forEach(function (it) { form[it.key] = String(vals[it.key]); });
            confirmAction(a, form, { onSent: function () { state.decreeEdits = {}; } });
          } }, ['Confirmar decreto']),
        ]),
      ]),
    ]);
  }

  var FREEZE_STEP = 100;   // 1 p.p. por clique

  /**
   * Contingenciamento (budget.freeze): por área, o gasto da lei, quanto fica congelado e o que sobra,
   * com o efeito no caixa da semana do decreto. O motor confere o limite e a regra de um por semana.
   */
  function freezeEditor(vm, b, ctx) {
    var a = isNum(b.freeze) ? actionByIndex(b.freeze) : null;
    if (a) ctx.handled[a.index] = true;
    var max = isNum(b.freeze_max_bps) && b.freeze_max_bps > 0 ? b.freeze_max_bps : 0;
    if (!max) return h('div', { class: 'gov-note', text: 'Contingenciamento desligado neste servidor.' });
    var items = arr(b.items), edits = state.freezeEdits, changed = false, vals = {};
    var totalNew = 0, totalStart = 0, totalBase = 0;
    var blocked = !a ? 'Só o governador em exercício contingencia o gasto.' : b.freeze_used ? 'Já existe um contingenciamento para ' + (b.freeze_target || 'a próxima semana') + ' (um decreto por semana).' : null;
    // Sempre 10 segmentos (como o decreto de fatias), cada um de max/10: a barra ocupa a coluna toda.
    var segN = 10, segStep = max / segN;
    var rows = items.map(function (it, i) {
      var color = own(AREA_COLORS, it.key) || SERIES_COLORS[i % SERIES_COLORS.length];
      var base = isNum(it.freeze_base_cents) ? it.freeze_base_cents : it.cents;
      var start = clamp(freezeStart(it), 0, max);
      var val = isNum(edits[it.key]) ? clamp(edits[it.key], 0, max) : start;
      vals[it.key] = val;
      if (val !== start) changed = true;
      var frozen = frozenEst(base, val);
      totalNew += frozen; totalStart += frozenEst(base, start); totalBase += base;
      function set(v) { v = clamp(v, 0, max); if (v === start) delete edits[it.key]; else edits[it.key] = v; render(); }
      var segs = [];
      for (var k = 1; k <= segN; k++) {
        (function (k) {
          var fill = clamp((val - (k - 1) * segStep) / segStep, 0, 1);
          var target = Math.round(k * segStep);
          segs.push(h('button', { class: 'gov-seg-cell', disabled: !!blocked, 'data-tip': 'Congelar ' + fmtBps(target), onclick: function () { set(val === target ? 0 : target); } }, [
            h('i', { style: 'width:' + fill * 100 + '%;background:' + color }),
          ]));
        })(k);
      }
      var now = isNum(it.frozen_bps) ? fmtBps(it.frozen_bps) + ' hoje' : 'nada congelado hoje';
      return h('div', { class: 'gov-dec-row gov-frz-row' + (val !== start ? ' changed' : '') }, [
        h('div', { class: 'gov-dec-name' }, [
          h('i', { class: 'gov-sw', style: 'background:' + color }),
          h('span', {}, [h('div', { class: 'gov-strong', text: it.label }), h('div', { class: 'gov-meta', text: 'Lei ' + fmtUsd(base) + '/sem. · ' + now })]),
        ]),
        h('div', { class: 'gov-segs' }, segs),
        h('div', { class: 'gov-stepper' }, [
          h('button', { class: 'gov-step', text: '−', disabled: !!blocked || val <= 0, onclick: function () { set(val - FREEZE_STEP); } }),
          h('span', { class: 'gov-dec-val', text: fmtBps(val) }),
          h('button', { class: 'gov-step', text: '+', disabled: !!blocked || val >= max, onclick: function () { set(val + FREEZE_STEP); } }),
        ]),
        h('div', { class: 'gov-dec-money' }, [
          h('div', { class: 'gov-strong' + (frozen > 0 ? ' bad' : ''), text: frozen > 0 ? '−' + fmtUsd(frozen) : 'sem corte' }),
          h('div', { class: 'gov-meta', text: 'efetivo ' + fmtUsd(base - frozen) }),
        ]),
      ]);
    });
    var ok = !blocked && changed;
    var delta = totalNew - totalStart;
    var anyNow = items.some(function (it) { return freezeStart(it) > 0; });
    return h('div', { class: 'gov-stack' }, [
      h('div', { class: 'gov-meta', text: 'Decreto de contingenciamento: congela até ' + fmtBps(max) + ' do gasto de cada área. O dinheiro fica no caixa (não vai para outra área); vale de ' + (b.freeze_target || 'a próxima semana') + '. Cada segmento = ' + fmtBps(Math.round(segStep)) + (b.freeze_opinion ? '; a folha não é contingenciada (o corte sai das contas de fornecedor).' : '.') }),
      h('div', {}, rows),
      h('div', { class: 'gov-tax-foot' }, [
        h('div', {}, [h('span', { class: 'gov-meta', text: 'Fica no caixa ' }), h('b', { text: fmtUsd(totalNew) + '/sem.' }), changed ? h('span', { class: 'gov-delta ' + toneOf(delta, 'up'), text: ' ' + fmtDelta(delta, 'cents') }) : null]),
        h('div', {}, [h('span', { class: 'gov-meta', text: 'Gasto efetivo ' }), h('b', { text: fmtUsd(totalBase - totalNew) }), h('span', { class: 'gov-meta', text: ' de ' + fmtUsd(totalBase) })]),
      ]),
      blocked ? h('div', { class: 'gov-note', text: blocked }) : h('div', { class: 'gov-note', text: (isNum(b.frozen_total_cents) && b.frozen_total_cents > 0
        ? 'Hoje ' + fmtUsd(b.frozen_total_cents) + ' por semana estão congelados. ' : 'Cortar não é de graça. ') + freezeCostText(b) }),
      h('div', { class: 'gov-form-foot' }, [
        h('button', { class: 'gov-btn gov-btn-ghost', disabled: !Object.keys(edits).length, onclick: function () { state.freezeEdits = {}; render(); } }, ['Cancelar']),
        h('button', { class: 'gov-btn', disabled: !!blocked || !anyNow, onclick: function () {
          items.forEach(function (it) { if (freezeStart(it) > 0) edits[it.key] = 0; else delete edits[it.key]; });
          render();
        } }, ['Descongelar tudo']),
        h('span', { 'data-tip': ok ? '' : blocked || 'Mude ao menos uma área.' }, [
          h('button', { class: 'gov-btn gov-btn-primary', disabled: !ok, onclick: function () {
            var form = formOf(a);
            items.forEach(function (it) { form[it.key] = String(vals[it.key]); });
            confirmAction(a, form, { onSent: function () { state.freezeEdits = {}; } });
          } }, ['Confirmar decreto']),
        ]),
      ]),
    ]);
  }

  function budgetLawTable(b, ctx) {
    var items = arr(b.items);
    var colors = items.map(function (it, i) { return own(AREA_COLORS, it.key) || SERIES_COLORS[i % SERIES_COLORS.length]; });
    var hasPrev = items.some(function (it) { return isNum(it.prev_cents); });
    var head = h('div', { class: 'gov-tr gov-th' }, ['Área', 'Secretário(a)', 'Fatia', b.cur_label || 'Lei', hasPrev ? (b.prev_label || 'Semana anterior') : '', hasPrev ? 'Diferença' : ''].map(function (t) { return h('span', { text: t }); }));
    var rows = items.map(function (it, i) {
      var d = isNum(it.prev_cents) ? it.cents - it.prev_cents : null;
      return h('div', { class: 'gov-tr' }, [
        h('span', { class: 'gov-strong' }, [h('i', { class: 'gov-sw', style: 'background:' + colors[i] }), it.label]),
        h('span', { class: it.holder ? '' : 'gov-meta', text: it.holder || 'vago' }),
        h('span', {}, [h('div', { text: fmtBps(it.share_bps) }), shareBar(it.share_bps, colors[i])]),
        h('span', {}, [h('div', { class: 'gov-strong', text: fmtUsd(it.cents) }), isNum(it.frozen_cents) && it.frozen_cents > 0 ? h('span', { class: 'gov-chip bad', text: '−' + fmtUsd(it.frozen_cents) + ' congelado' }) : null]),
        h('span', { text: isNum(it.prev_cents) ? fmtUsd(it.prev_cents) : '' }),
        h('span', { class: 'gov-delta', text: d === null ? '' : d === 0 ? 'igual' : fmtDelta(d, 'cents') }),
      ]);
    });
    var foot = h('div', { class: 'gov-tr gov-tfoot' }, [
      h('span', { text: 'Total' }), h('span'), h('span', { text: '100,00%' }), h('span', { class: 'gov-strong', text: fmtUsd(b.total_cents) }),
      h('span', { text: isNum(b.prev_total_cents) ? fmtUsd(b.prev_total_cents) : '' }), h('span'),
    ]);
    var buttons = [b.propose_shares, b.propose_total].map(function (i, k) {
      var a = isNum(i) ? actionByIndex(i) : null;
      if (!a) return null;
      ctx.handled[a.index] = true;
      return h('button', { class: 'gov-btn gov-btn-sm', onclick: function () { openFormModal(a); } }, [k === 0 ? 'Propor lei: novas fatias' : 'Propor lei: novo gasto total']);
    }).filter(Boolean);
    return h('div', {}, [
      h('div', { class: 'gov-table gov-table-budget' }, [head].concat(rows, [foot])),
      b.note ? h('div', { class: 'gov-note', text: b.note }) : null,
      buttons.length ? h('div', { class: 'gov-bill-actions' }, buttons.concat([h('span', { class: 'gov-meta', text: 'Mudar o total ou fatias além do limite do decreto exige lei (vai à Assembleia).' })])) : null,
    ]);
  }

  function pastaPage(vm, b, key) {
    var items = arr(b.items), i = -1;
    items.forEach(function (x, k) { if (x.key === key) i = k; });
    var it = items[i];
    if (!it) { state.ui.fiscal = null; return h('span'); }
    var color = own(AREA_COLORS, it.key) || SERIES_COLORS[i % SERIES_COLORS.length];
    var trend = arr(it.trend), lastV = trend.length ? trend[trend.length - 1] : null, back4 = trend.length >= 5 ? trend[trend.length - 5] : trend.length > 1 ? trend[0] : null;
    var stats = [
      ['Orçamento semanal', fmtUsd(it.cents) + ' (' + (b.cur_label || 'lei') + ')', isNum(it.prev_cents) ? fmtUsd(it.prev_cents) + ' (' + (b.prev_label || 'antes') + ')' : '—'],
      ['Fatia do total', fmtBps(it.share_bps), isNum(it.law_bps) && it.law_bps !== it.share_bps ? fmtBps(it.law_bps) + ' (lei)' : '—'],
    ];
    if (isNum(it.frozen_cents) || isNum(it.freeze_next_bps)) {
      stats.push(['Contingenciado', isNum(it.frozen_cents) ? fmtUsd(it.frozen_cents) + ' (' + fmtBps(it.frozen_bps || 0) + ')' : 'nada', isNum(it.freeze_next_bps) ? fmtBps(it.freeze_next_bps) + ' a partir de ' + (b.freeze_next_from || 'a próxima semana') : '—']);
    }
    if (lastV && back4) stats.push(['Gasto lançado', fmtUsd(lastV.v) + ' (' + lastV.x + ')', fmtUsd(back4.v) + ' (' + back4.x + ')']);
    if (isNum(it.driver)) stats.push(['Peso na aprovação (pesquisa)', fmtMilli(it.driver) + ' pts', '—']);
    return h('div', { class: 'gov-stack' }, [
      h('div', { class: 'gov-pasta-head' }, [
        h('button', { class: 'gov-btn gov-btn-sm gov-btn-ghost', onclick: function () { state.ui.fiscal = null; render(); } }, ['← Orçamento']),
        h('span', { class: 'gov-pasta-title' }, [h('i', { class: 'gov-sw', style: 'background:' + color }), 'Pasta: ' + it.label]),
      ]),
      h('div', { class: 'gov-grid', style: 'grid-template-columns:320px 1fr;align-items:start' }, [
        h('div', { class: 'gov-stack' }, [
          card('Orçamento da pasta', [
            h('div', { class: 'gov-compare' }, [
              h('div', {}, [h('div', { class: 'gov-meta', text: b.cur_label || 'Lei' }), h('b', { text: fmtUsd(it.cents) })]),
              isNum(it.prev_cents) ? h('div', {}, [h('div', { class: 'gov-meta', text: b.prev_label || 'Semana anterior' }), h('b', { text: fmtUsd(it.prev_cents) })]) : null,
            ]),
            h('div', { class: 'gov-donut-wrap' }, [donut([{ bps: it.share_bps, color: color, label: it.label }, { bps: 10000 - it.share_bps, color: '#262e3a', label: 'Outras áreas' }], fmtBps(it.share_bps), 'do orçamento')]),
          ]),
          h('div', { class: 'gov-card gov-person' }, [
            h('div', { class: 'gov-person-head' }, [avatar(it.holder || '?', color), h('div', {}, [h('div', { class: 'gov-role', text: 'Secretaria de ' + it.label }), h('div', { class: 'gov-name', text: it.holder || 'Cargo vago' })])]),
            h('div', { class: 'gov-meta', text: 'Contato e partido na aba Pessoas.' }),
          ]),
        ]),
        h('div', { class: 'gov-stack' }, [
          card('Estatísticas', [
            h('div', { class: 'gov-table gov-table-stats' }, [h('div', { class: 'gov-tr gov-th' }, [h('span', { text: 'Indicador' }), h('span', { text: 'Agora' }), h('span', { text: 'Antes' })])].concat(stats.map(function (r) {
              return h('div', { class: 'gov-tr' }, [h('span', { text: r[0] }), h('span', { class: 'gov-strong', text: r[1] }), h('span', { class: 'gov-meta', text: r[2] })]);
            }))),
            h('div', { class: 'gov-note', text: 'Indicadores próprios da pasta (atendimentos, crimes, obras) ainda não existem no mundo.' }),
          ]),
          trend.length > 1 ? seriesBlock({ title: 'Gasto lançado por semana', unit: 'cents', style: 'bars', lines: [{ key: it.key, label: it.label, points: trend }] }, { h: 160 }) : null,
        ]),
      ]),
    ]);
  }

  function treasuryPage(vm) {
    var kpis = blockOf(vm, 'kpis'), bal = blockOf(vm, 'series', 'Saldo do tesouro no fim da semana'), rs = blockOf(vm, 'series', 'Receita e despesa por semana');
    return h('div', { class: 'gov-stack' }, [
      kpis ? kpisBlock(kpis) : null,
      h('div', { class: 'gov-grid cols-2', style: 'align-items:start' }, [bal ? seriesBlock(bal) : null, rs ? seriesBlock(rs) : null]),
      h('div', { class: 'gov-note', text: 'Saldo negativo é dívida pública. Juros, títulos e nota de crédito ainda não existem no mundo.' }),
    ]);
  }

  function renderFiscal2(vm, root, ctx) {
    var b = blockOf(vm, 'budget');
    var sub = state.ui.fiscal || '';
    root.appendChild(fazendaGauges(vm) || h('span'));
    if (sub === 'treasury') { root.appendChild(treasuryPage(vm)); markBudgetActions(b, ctx); return; }
    if (b && sub.indexOf('pasta:') === 0) { root.appendChild(pastaPage(vm, b, sub.slice(6))); markBudgetActions(b, ctx); return; }
    if (!b) { root.appendChild(treasuryPage(vm)); return; }
    var rs = blockOf(vm, 'series', 'Receita e despesa por semana');
    root.appendChild(h('div', { class: 'gov-fazenda' }, [
      h('div', { class: 'gov-stack' }, [budgetSide(vm, b), governorCard(vm, 'Governador · decreta o orçamento')]),
      h('div', { class: 'gov-stack' }, [
        innerTabs('fiscal_tab', [
          { key: 'dir', label: 'Diretrizes (decreto)', build: function () { return decreeEditor(vm, b, ctx); } },
          isNum(b.freeze_max_bps) && b.freeze_max_bps > 0 ? { key: 'cont', label: 'Contingenciar', build: function () { return freezeEditor(vm, b, ctx); } } : null,
          { key: 'lei', label: 'Legislação', build: function () { return budgetLawTable(b, ctx); } },
        ].filter(Boolean), 'dir'),
        rs ? seriesBlock(rs, { h: 170 }) : null,
      ]),
    ]));
    markBudgetActions(b, ctx);
  }
  /** As ações do orçamento têm lugar nesta visão mesmo quando a sub-página não mostra o botão. */
  function markBudgetActions(b, ctx) {
    if (!b) return;
    [b.decree, b.freeze, b.propose_total, b.propose_shares].forEach(function (i) { if (isNum(i)) ctx.handled[i] = true; });
  }

  // ---------------------------------------------------------------------------------------------
  // Projetos de lei: lista em linhas + ficha do projeto
  // ---------------------------------------------------------------------------------------------

  var STATUS_RANK = { voting: 0, passed: 1, enacted: 2, rejected: 3, vetoed: 4 };
  var FILTERS = [
    { key: 'all', label: 'Todos', test: function () { return true; } },
    { key: 'voting', label: 'Em votação', test: function (b) { return b.status === 'voting'; } },
    { key: 'passed', label: 'Aprovados', test: function (b) { return b.status === 'passed' || b.status === 'enacted'; } },
    { key: 'rejected', label: 'Rejeitados', test: function (b) { return b.status === 'rejected' || b.status === 'vetoed'; } },
    { key: 'mine', label: 'Meus', test: function (b) { return b.mine === true; } },
  ];
  function rankOf(st) { var r = own(STATUS_RANK, st); return isNum(r) ? r : 9; }
  function statusIcon(st) { return st === 'enacted' || st === 'passed' ? '✓' : st === 'rejected' || st === 'vetoed' ? '✕' : '◷'; }
  function statusChip(it) { return h('span', { class: 'gov-chip ' + (own(BILL_TONE, it.status) || '') }, [h('span', { class: 'gov-chip-ic', text: statusIcon(it.status) }), it.status_label || it.status]); }
  /** Um ponto por bancada, na cor da orientação (verde a favor, vermelho contra, cinza sem). */
  function linesDots(lines) {
    return h('div', { class: 'gov-ldots' }, arr(lines).map(function (p) {
      return h('i', { class: p.line === 'favor' ? 'ok' : p.line === 'contra' ? 'bad' : '', 'data-tip': p.name + ': ' + (own(LINE_LABEL, p.line) || '') });
    }));
  }
  function shortDate(d) { return d ? d.replace(/\/\d{4}$/, '') : ''; }

  function billRow(it) {
    var author = it.author || {};
    var votes = it.result || it.forecast;
    var dates = [h('div', {}, [h('span', { class: 'gov-meta', text: 'Proposto ' }), shortDate(it.proposed)])];
    if (it.voted) dates.push(h('div', {}, [h('span', { class: 'gov-meta', text: 'Votado ' }), shortDate(it.voted)]));
    else if (it.status === 'voting') dates.push(h('div', {}, [h('span', { class: 'gov-meta', text: 'Votação até ' }), shortDate(it.vote_by)]));
    if (it.status === 'passed' && it.sanction_by) dates.push(h('div', { class: 'warn' }, [h('span', { class: 'gov-meta', text: 'Sanção até ' }), shortDate(it.sanction_by)]));
    return h('button', { class: 'gov-bill-row', onclick: function () { openBill(it.number); } }, [
      h('span', { class: 'gov-bill-theme' }, [catIcon(it.category), h('span', { class: 'gov-bill-sum' }, [
        h('div', { class: 'gov-meta', text: (it.theme || 'Projeto') + ' · nº ' + it.number }),
        h('div', { class: 'gov-strong', text: it.title }),
        h('div', { class: 'gov-meta', text: it.summary || (arr(it.effects)[0] || '') }),
      ])]),
      h('span', { class: 'gov-bill-author' }, [partyDot(author.party_key), h('span', {}, [h('div', { text: author.name || '?' }), h('div', { class: 'gov-meta', text: author.party || author.role || '' })])]),
      h('span', {}, [statusChip(it), it.mine ? h('span', { class: 'gov-chip mine', text: 'meu' }) : null]),
      h('span', { class: 'gov-bill-dates' }, dates),
      h('span', { class: 'gov-bill-votes' }, votes ? [yna(votes, 'thin'), h('div', { class: 'gov-meta', text: (it.result ? 'resultado ' : 'previsão ') + votes.yes + '–' + votes.no + '–' + votes.abstain })]
        : arr(it.lines).length ? [linesDots(it.lines), h('div', { class: 'gov-meta', text: 'orientação das bancadas' })] : [h('span', { class: 'gov-meta', text: '—' })]),
    ]);
  }

  function billsList(vm, b) {
    var items = arr(b.items).slice().sort(function (x, y) {
      return rankOf(x.status) - rankOf(y.status) || y.number - x.number;
    });
    var f = state.ui.billFilter || 'all';
    var filters = FILTERS.filter(function (x) { return x.key !== 'mine' || items.some(function (i) { return i.mine; }); });
    if (!filters.some(function (x) { return x.key === f; })) f = 'all';
    var test = filters.filter(function (x) { return x.key === f; })[0].test;
    var shown = items.filter(test);
    return h('div', { class: 'gov-card gov-bills-card' }, [
      h('div', { class: 'gov-bills-top' }, [
        h('h3', { text: b.title }),
        h('div', { class: 'gov-filters' }, filters.map(function (x) {
          var n = items.filter(x.test).length;
          return h('button', { class: x.key === f ? 'on' : '', onclick: function () { state.ui.billFilter = x.key; render(); } }, [x.label + ' ', h('span', { class: 'n', text: String(n) })]);
        })),
      ]),
      h('div', { class: 'gov-bill-row gov-bill-headrow' }, ['Projeto', 'Autor', 'Status', 'Datas', 'Votos'].map(function (t) { return h('span', { text: t }); })),
      shown.length ? h('div', {}, shown.map(billRow)) : empty('Nenhum projeto neste filtro.'),
    ]);
  }

  function billByNumber(n) {
    var b = blockOf(state.vm, 'bills');
    return b ? arr(b.items).filter(function (x) { return x.number === n; })[0] : null;
  }
  function openBill(n) { state.sheet = n; renderSheet(); }
  $('gov-sheet').addEventListener('click', function (e) { if (e.target === $('gov-sheet')) closeSheet(); });
  function closeSheet() { state.sheet = null; $('gov-sheet').hidden = true; }

  function proposalBox(p) {
    var unit = p.unit === 'bps' ? 'bps' : 'cents';
    return h('div', { class: 'gov-proposal' }, [
      h('div', { class: 'gov-meta', text: p.label }),
      h('div', { class: 'gov-proposal-val', text: fmtUnit(p.value, unit) }),
      isNum(p.from) ? h('div', { class: 'gov-meta', text: 'hoje ' + fmtUnit(p.from, unit) + ' · ' + fmtDelta(p.value - p.from, unit) }) : null,
      isNum(p.min) && isNum(p.max) ? rangeBar(p.min, p.max, p.value, p.from) : null,
      isNum(p.min) && isNum(p.max) ? h('div', { class: 'gov-range-scale' }, [h('span', { text: fmtUnit(p.min, unit) }), h('span', { text: fmtUnit(p.max, unit) })]) : null,
    ]);
  }

  var POSITIONS = [{ v: 1, label: 'Votar a favor' }, { v: -1, label: 'Votar contra' }, { v: 0, label: 'Sem orientação de voto' }];

  function renderSheet() {
    var it = state.sheet !== null && state.sheet !== undefined ? billByNumber(state.sheet) : null;
    var root = $('gov-sheet');
    if (!it) { closeSheet(); return; }
    var body = $('gov-sheet-body'); body.textContent = '';
    var author = it.author || {};
    var actions = arr(it.actions).map(actionByIndex).filter(Boolean);
    var posA = actions.filter(function (a) { return a.action === 'bill.position'; })[0];
    var others = actions.filter(function (a) { return a !== posA; });
    var fc = it.forecast, res = it.result;
    var chosen = { v: isNum(it.gov_position) ? it.gov_position : 0 };

    body.appendChild(h('div', { class: 'gov-sheet-head' }, [
      catIcon(it.category),
      h('div', { style: 'flex:1;min-width:0' }, [
        h('div', { class: 'gov-meta', text: (it.theme || 'Projeto de lei') + ' · projeto nº ' + it.number }),
        h('h2', { text: it.title }),
        h('div', { class: 'gov-chips' }, [statusChip(it), it.mine ? h('span', { class: 'gov-chip mine', text: 'proposto pelo seu governo' }) : null,
          isNum(it.gov_position) ? h('span', { class: 'gov-chip', text: 'Governo: ' + (it.gov_position > 0 ? 'a favor' : it.gov_position < 0 ? 'contra' : 'sem orientação') }) : null]),
      ]),
      h('button', { class: 'gov-close', text: '✕', title: 'Fechar', onclick: closeSheet }),
    ]));
    var main = [
      h('div', { class: 'gov-sublabel', text: 'Objetivo' }),
      h('div', { class: 'gov-objective' }, arr(it.objective).length ? arr(it.objective).map(function (t) { return h('p', { text: t }); }) : arr(it.effects).map(function (t) { return h('p', { text: t }); })),
    ];
    var side = [];
    if (it.proposal) side.push(proposalBox(it.proposal));
    side.push(h('div', { class: 'gov-sheet-author' }, [
      h('div', { class: 'gov-sublabel', text: 'Autor' }),
      h('div', { class: 'gov-person-head' }, [avatar(author.name, partyColor(author.party_key), true), h('div', {}, [h('div', { class: 'gov-strong', text: author.name || '?' }), h('div', { class: 'gov-meta', text: [author.role, author.party].filter(Boolean).join(' · ') })])]),
    ]));
    body.appendChild(h('div', { class: 'gov-sheet-grid' }, [h('div', {}, main), h('div', { class: 'gov-stack' }, side)]));
    var two = [];
    if (arr(it.areas).length) two.push(h('div', {}, [h('div', { class: 'gov-sublabel', text: 'Áreas afetadas' }), h('div', { class: 'gov-chips' }, arr(it.areas).map(function (a) { return h('span', { class: 'gov-chip', text: a }); }))]));
    if (arr(it.expected).length) two.push(h('div', {}, [h('div', { class: 'gov-sublabel', text: 'Efeitos esperados' }), h('ul', { class: 'gov-effects' }, arr(it.expected).map(function (e) { return h('li', { text: e }); }))]));
    if (two.length) body.appendChild(h('div', { class: 'gov-grid cols-2', style: 'margin-top:14px' }, two));
    var ev = arr(it.events);
    if (ev.length) {
      body.appendChild(h('div', { style: 'margin-top:14px' }, [
        h('div', { class: 'gov-sublabel', text: 'Linha do tempo' }),
        h('div', { class: 'gov-timeline' }, ev.map(function (e) { return h('div', { class: 'gov-tl-item ' + toneClass(e.tone) }, [h('i'), h('time', { text: e.date }), h('span', { text: e.text })]); }).concat(
          it.status === 'voting' ? [h('div', { class: 'gov-tl-item next' }, [h('i'), h('time', { text: it.vote_by }), h('span', { text: 'Prazo da votação' })])] :
          it.status === 'passed' && it.sanction_by ? [h('div', { class: 'gov-tl-item next' }, [h('i'), h('time', { text: it.sanction_by }), h('span', { text: 'Prazo para sancionar ou vetar' })])] : [])),
      ]));
    }
    if (!fc && arr(it.lines).length) {
      // Quem só lê: a orientação de cada bancada é pública; a previsão de voto é só do governador.
      body.appendChild(h('div', { class: 'gov-forecast', style: 'margin-top:14px' }, [
        h('div', { class: 'gov-sublabel', text: 'Orientação das bancadas' }),
        h('div', { class: 'gov-pvotes' }, arr(it.lines).map(function (p, i) {
          return h('div', { class: 'gov-pvote gov-pline' }, [
            h('span', { class: 'gov-pvote-name' }, [partyDot(p.key, i), p.name + (isNum(p.seats) ? ' (' + p.seats + ')' : '')]),
            h('span', { class: 'gov-chip ' + (p.line === 'favor' ? 'ok' : p.line === 'contra' ? 'bad' : ''), text: own(LINE_LABEL, p.line) || '' }),
          ]);
        })),
      ]));
    }
    if (fc) {
      var nDep = arr(fc.deputies).length, totDep = (fc.yes || 0) + (fc.no || 0) + (fc.abstain || 0);
      body.appendChild(h('div', { class: 'gov-forecast', style: 'margin-top:14px' }, [
        h('div', { class: 'gov-sublabel', text: 'Previsão da votação (só para o governador)' }),
        yna(fc), totalsLine(fc), partyVoteRows(fc.parties, true),
        nDep ? h('details', { class: 'gov-details' }, [h('summary', { text: 'Previsão por deputado (' + nDep + (nDep < totDep ? ' de ' + totDep + ', lista resumida' : '') + ')' }), voteList(fc.deputies)]) : null,
        fc.basis ? h('div', { class: 'gov-note', text: fc.basis }) : null,
      ]));
    }
    if (res) {
      body.appendChild(h('div', { class: 'gov-forecast', style: 'margin-top:14px' }, [
        h('div', { class: 'gov-sublabel', text: 'Resultado da votação' + (it.voted ? ' (' + it.voted + ')' : '') }),
        yna(res), totalsLine(res), partyVoteRows(res.parties, false),
        arr(it.votes).length ? h('details', { class: 'gov-details' }, [h('summary', { text: 'Voto de cada deputado (' + arr(it.votes).length + ((res.yes + res.no + res.abstain) > arr(it.votes).length ? ' de ' + (res.yes + res.no + res.abstain) + ', lista resumida' : '') + ')' }), voteList(it.votes)]) : null,
      ]));
    }
    // Ações: posição do governo (três escolhas) e sancionar/vetar; todas pedem confirmação explicada.
    var foot = [];
    if (posA) {
      var radios = h('div', { class: 'gov-radios' }, POSITIONS.map(function (p) {
        var lab = h('label', { class: 'gov-radio' + (chosen.v === p.v ? ' on' : '') }, [h('input', { type: 'radio', name: 'gov-pos', checked: chosen.v === p.v, onchange: function () {
          chosen.v = p.v;
          Array.prototype.forEach.call(radios.children, function (c) { c.classList.remove('on'); });
          lab.classList.add('on');
        } }), p.label]);
        return lab;
      }));
      foot.push(h('div', { class: 'gov-sheet-pos' }, [h('div', { class: 'gov-sublabel', text: 'Posição do governo' }), radios]));
    }
    foot.push(h('div', { class: 'gov-form-foot' }, [
      h('button', { class: 'gov-btn gov-btn-ghost', onclick: closeSheet }, [posA ? 'Cancelar' : 'Fechar']),
    ].concat(others.map(function (a) {
      var cls = a.danger ? 'gov-btn-danger' : a.action === 'bill.sanction' ? 'gov-btn-ok' : '';
      return h('button', { class: 'gov-btn ' + cls, onclick: function () { if (a.inputs && a.inputs.length) openFormModal(a); else confirmAction(a, {}); } }, [a.label]);
    }), posA ? [h('button', { class: 'gov-btn gov-btn-primary', onclick: function () { confirmAction(posA, { position: String(chosen.v) }); } }, ['Confirmar posição'])] : [])));
    body.appendChild(h('div', { class: 'gov-sheet-foot' }, foot));
    root.hidden = false;
  }

  function proposeCard(proposals) {
    if (!proposeChoice || !proposals.some(function (p) { return p.label === proposeChoice; })) proposeChoice = proposals[0].label;
    var current = proposals.filter(function (p) { return p.label === proposeChoice; })[0];
    var kinds = h('div', { class: 'gov-kinds' }, proposals.map(function (p) {
      return h('button', { class: p.label === proposeChoice ? 'on' : '', text: p.label.replace(/^Propor:\s*/, ''), onclick: function () { proposeChoice = p.label; render(); } });
    }));
    return card('Propor projeto de lei', [
      h('div', { class: 'gov-stat-label', text: 'O que o projeto muda', style: 'margin-bottom:8px' }), kinds,
      h('div', { style: 'margin-top:16px' }, [actionForm(current, { submit: 'Revisar e enviar à assembleia' })]),
    ]);
  }

  function renderBills2(vm, root, ctx) {
    var b = blockOf(vm, 'bills'), seats = blockOf(vm, 'seats');
    if (b) arr(b.items).forEach(function (it) { arr(it.actions).forEach(function (i) { ctx.handled[i] = true; }); });
    var side = [];
    var proposals = actionsOf('propose');
    if (proposals.length) {
      proposals.forEach(function (a) { ctx.handled[a.index] = true; });
      side.push(proposeCard(proposals));
    }
    // Sozinha (leitura, sem formulário), a assembleia ocupa a largura toda em duas colunas.
    if (seats) side.push(seatsBlockV2(seats, !side.length));
    // Lista na largura toda (linhas legíveis); propor e a assembleia logo abaixo, lado a lado.
    root.appendChild(h('div', { class: 'gov-stack' }, [
      b ? billsList(vm, b) : card('Projetos de lei', [empty('Sem projetos.')]),
      side.length > 1 ? h('div', { class: 'gov-grid', style: 'grid-template-columns:minmax(0,1.4fr) minmax(0,1fr);align-items:stretch' }, side) : side[0] || null,
    ]));
  }

  // ---------------------------------------------------------------------------------------------
  // Visões gerais (Resumo, Opinião, Pessoas) e o despacho
  // ---------------------------------------------------------------------------------------------

  function dashBlock(b, ctx) {
    switch (b.kind) {
      case 'kpis': return kpisBlock(b);
      case 'series': return seriesBlock(b);
      case 'taxes': return card(b.title, [taxLawTable(b)]);
      case 'budget': return card(b.title, [budgetLawTable(b, ctx)]);
      case 'bills': return billsList(state.vm, b);
      case 'approval': return approvalBlockV2(b, ctx.view !== 'summary');
      case 'people': return peopleBlock(b);
      case 'seats': return seatsBlockV2(b, ctx.view === 'people');
      case 'feed': return feedBlock(b);
      case 'facts': return factsBlock(b);
      default: return null; // tipo novo de um motor mais novo: ignora sem quebrar a tela
    }
  }

  /** Blocos largos ocupam a linha; os estreitos (gráfico, fatos, feed, assembleia) vão dois a dois. */
  function renderGenericDash(vm, root, ctx) {
    var narrowKinds = { series: true, facts: true, feed: true, seats: true };
    if (ctx.view === 'summary') narrowKinds.approval = true;
    var out = h('div', { class: 'gov-stack' }), pair = null;
    arr(vm.dash.blocks).forEach(function (b) {
      if (!b || typeof b !== 'object') return;
      var el = dashBlock(b, ctx);
      if (!el) return;
      if (b.kind === 'seats' && ctx.view === 'people') {
        // Pessoas: a Assembleia ocupa a linha toda, como em Projetos (hemiciclo ao lado da lista).
        pair = null; out.appendChild(el);
      } else if (narrowKinds[b.kind]) {
        if (!pair) { pair = h('div', { class: 'gov-grid cols-2', style: 'align-items:start' }); out.appendChild(pair); }
        pair.appendChild(el);
        if (pair.children.length === 2) pair = null;
      } else {
        pair = null; out.appendChild(el);
      }
    });
    if (ctx.view === 'summary') {
      if (!pair) { pair = h('div', { class: 'gov-grid cols-2', style: 'align-items:start' }); out.appendChild(pair); }
      pair.appendChild(activityCard());
    }
    root.appendChild(out);
  }

  /**
   * Indicadores do Resumo: os que têm série semanal viram cartões com mini-gráfico, em linhas cheias;
   * os sem série (um número só) vão numa faixa compacta, sem espaço vazio de gráfico.
   */
  function summaryKpis(b) {
    var items = arr(b.items);
    var withTrend = items.filter(function (k) { return arr(k.trend).length > 1; });
    var flat = items.filter(function (k) { return arr(k.trend).length <= 1; });
    var n = withTrend.length, cols = n <= 5 ? n : Math.ceil(n / Math.ceil(n / 5));
    return h('div', { class: 'gov-dash-block' }, [
      b.title ? h('div', { class: 'gov-dash-title', text: b.title }) : null,
      flat.length ? h('div', { class: 'gov-kstrip' }, flat.map(function (k) {
        return h('div', { class: 'gov-kstrip-item' }, [
          h('span', { class: 'gov-kpi-label', text: k.label }),
          h('b', { class: isNum(k.value) && k.value < 0 && k.unit !== 'bps' ? 'neg' : '', text: fmtUnit(k.value, k.unit) }),
          k.note ? h('span', { class: 'gov-meta', text: k.note }) : null,
        ]);
      })) : null,
      n ? h('div', { class: 'gov-kpis', style: 'grid-template-columns:repeat(' + cols + ',minmax(0,1fr))' }, withTrend.map(kpiTile)) : null,
    ]);
  }

  /**
   * Duas colunas no Resumo: aprovação + agenda à esquerda, gráfico (+ acontecimentos) à direita. O gráfico
   * absorve a diferença de altura entre as colunas, entre 150 e 420 px. Se ainda faltar altura (feed
   * curto), os atalhos entram embaixo do feed; se sobrar (feed longo), o feed desce para a linha inteira.
   * Mede com as colunas na altura natural (sem esticar).
   */
  var CHART_MIN = 150, CHART_MAX = 420;
  function fitSummary(grid, chart) {
    var colA = grid.querySelector('.gov-sumcol.span-2'), colB = grid.querySelector('.gov-sumcol.span-3');
    var cardEl = colB && colB.firstElementChild;
    var svg = cardEl && cardEl.querySelector('svg.gov-chart2');
    if (!colA || !svg) return;
    var feedEl = colB.querySelector('.gov-sumfeed'), quickEl = grid.querySelector('.gov-sumquick');
    function need() {
      grid.classList.add('is-measuring');
      var d = colA.getBoundingClientRect().height - colB.getBoundingClientRect().height;
      var cur = svg.getBoundingClientRect().height;
      grid.classList.remove('is-measuring');
      return cur + d;
    }
    var px = need();
    if (px < CHART_MIN && feedEl) {
      feedEl.classList.remove('span-3'); feedEl.classList.add('span-all');
      grid.insertBefore(feedEl, colB.nextSibling);
      px = need();
    }
    if (px > CHART_MAX && quickEl && quickEl.parentNode === grid) {
      quickEl.classList.remove('span-all'); colB.appendChild(quickEl);
      px = need();
    }
    px = clamp(px, CHART_MIN, CHART_MAX);
    var sb = svg.getBoundingClientRect();
    if (sb.height <= 0 || Math.abs(px - sb.height) < 2) return;
    var fresh = seriesBlock(chart, { h: Math.round(svg.viewBox.baseVal.height * px / sb.height) });
    fresh.className = cardEl.className;
    colB.replaceChild(fresh, cardEl);
  }

  /** Gráfico sozinho ao lado da agenda (sem aprovação): mesma altura dos dois cartões. */
  function fitPair(cardEl, other, chart) {
    var svg = cardEl.querySelector('svg.gov-chart2'), grid = cardEl.parentNode;
    if (!svg || !grid) return;
    grid.classList.add('is-measuring');
    var px = svg.getBoundingClientRect().height + other.getBoundingClientRect().height - cardEl.getBoundingClientRect().height;
    var sb = svg.getBoundingClientRect();
    grid.classList.remove('is-measuring');
    px = clamp(px, CHART_MIN, CHART_MAX);
    if (sb.height <= 0 || Math.abs(px - sb.height) < 2) return;
    var fresh = seriesBlock(chart, { h: Math.round(svg.viewBox.baseVal.height * px / sb.height) });
    fresh.className = cardEl.className;
    grid.replaceChild(fresh, cardEl);
  }

  /** Acontecimentos do motor e as ações desta sessão num feed só (sessão primeiro: é o mais novo). */
  function mergedFeed(feed) {
    var rows = state.log.slice(0, 4).map(function (it) {
      return h('div', { class: 'gov-log-item' }, [h('time', { text: it.time }), h('span', { class: 'gov-dot ' + (it.ok ? 'ok' : 'bad') }), h('span', { text: it.text })]);
    }).concat(arr(feed && feed.items).map(function (it) {
      return h('div', { class: 'gov-log-item' }, [h('time', { text: it.date }), h('span', { class: 'gov-dot ' + toneClass(it.tone) }), h('span', { text: it.text })]);
    }));
    if (!rows.length) return null;
    return card((feed && feed.title) || 'Acontecimentos', [h('div', { class: 'gov-log' }, rows.slice(0, 10))]);
  }

  /** Abre outra visão (mesmo caminho das abas do menu); sub é a sub-página da Fazenda. */
  function goView(vm, key, sub) {
    var t = (vm.tabs || []).filter(function (x) { return x.key === key; })[0];
    if (!t) return;
    if (t.active) { if (key === 'fiscal') { state.ui.fiscal = sub || null; render(); } return; }
    state.nextUi = key === 'fiscal' ? { fiscal: sub || null } : null;
    post('action', { serial: vm.serial, index: t.index }).then(function (res) { if (res && res.ok === false) toast(res.error || 'Não foi possível abrir.'); else setPending(true); });
  }

  var QUICK = [
    { key: 'revenue', label: 'Ajustar impostos', hint: 'Alíquotas e estimativa de receita' },
    { key: 'fiscal', label: 'Remanejar orçamento', hint: 'Decreto por área' },
    { key: 'bills', label: 'Projetos de lei', hint: 'Votações, sanção e veto' },
    { key: 'fiscal', sub: 'treasury', label: 'Tesouro', hint: 'Saldo e semanas fechadas' },
    { key: 'poll', label: 'Pesquisa', hint: 'Aprovação por região e renda' },
    { key: 'people', label: 'Gabinete', hint: 'Secretários e contatos' },
  ];
  function quickCard(vm) {
    var have = {};
    (vm.tabs || []).forEach(function (t) { have[t.key] = true; });
    var items = QUICK.filter(function (q) { return have[q.key]; });
    if (!items.length) return null;
    return card('Atalhos', [h('div', { class: 'gov-quick' }, items.map(function (q) {
      return h('button', { class: 'gov-quick-btn', onclick: function () { goView(vm, q.key, q.sub); } }, [
        h('span', { class: 'gov-strong', text: q.label }), h('span', { class: 'gov-meta', text: q.hint }),
      ]);
    }))]);
  }

  /** Agenda: só datas que o motor mandou (eleição, prazos da lei, semana fiscal). */
  function agendaCard(vm, facts) {
    var hd = headOf(vm), rows = [];
    arr(facts && facts.items).forEach(function (f) {
      if (/eleição/i.test(f.label)) return; // a eleição já vai em destaque
      rows.push({ label: f.label, display: f.value });
    });
    if (isNum(hd.vote_days)) rows.push({ label: 'Prazo de votação na Assembleia', display: hd.vote_days + (hd.vote_days === 1 ? ' dia' : ' dias') });
    if (isNum(hd.sanction_days)) rows.push({ label: 'Prazo para sancionar ou vetar', display: hd.sanction_days + (hd.sanction_days === 1 ? ' dia' : ' dias') });
    if (!hd.election && !rows.length) return null;
    return card('Agenda do mandato', [
      hd.election ? h('div', { class: 'gov-countdown' }, [
        h('div', { class: 'gov-countdown-num', text: isNum(hd.days_to_election) ? String(hd.days_to_election) : '—' }),
        h('div', {}, [h('div', { class: 'gov-strong', text: isNum(hd.days_to_election) ? (hd.days_to_election === 1 ? 'dia até a eleição' : 'dias até a eleição') : 'Próxima eleição' }), h('div', { class: 'gov-meta', text: 'Eleição em ' + hd.election })]),
      ]) : null,
      rows.length ? rowsTable(rows) : null,
    ]);
  }

  /**
   * Resumo denso: indicadores numa faixa; aprovação na coluna da esquerda (duas linhas); gráfico,
   * agenda e atalhos à direita; acontecimentos e a atividade da sessão embaixo. Bloco que não
   * tem lugar aqui (motor mais novo) vai no fim, para nada se perder.
   */
  function renderSummary2(vm, root, ctx) {
    var blocks = arr(vm.dash.blocks).filter(function (b) { return b && typeof b === 'object'; });
    var used = [];
    function take(kind, title) {
      var b = blocks.filter(function (x) { return x.kind === kind && used.indexOf(x) < 0 && (!title || x.title === title); })[0] || null;
      if (b) used.push(b);
      return b;
    }
    var kpis = take('kpis'), appr = take('approval'), chart = take('series'), feed = take('feed'), facts = take('facts');
    if (kpis) root.appendChild(summaryKpis(kpis));
    // Grade montada pelos cartões presentes: cada linha soma 5 colunas (2 + 3); cartão sozinho ocupa a linha
    // toda (sem buraco quando falta um). Os pares foram escolhidos por altura parecida.
    var grid = h('div', { class: 'gov-sumgrid' });
    function row(a, b) {
      if (a && b) { a.classList.add('span-2'); b.classList.add('span-3'); grid.appendChild(a); grid.appendChild(b); }
      else if (a || b) { var x = a || b; x.classList.add('span-all'); grid.appendChild(x); }
    }
    var apprEl = appr ? approvalBlockV2(appr, true) : null, chartEl = chart ? seriesBlock(chart, { h: 190 }) : null;
    // Sem semanas fechadas o bloco do gráfico vem só com a mensagem: vira uma faixa curta, sem coluna.
    var hasSvg = !!(chartEl && chartEl.querySelector('svg.gov-chart2'));
    var events = mergedFeed(feed), agenda = agendaCard(vm, facts), quick = quickCard(vm);
    if (events) events.classList.add('gov-sumfeed');
    if (quick) quick.classList.add('gov-sumquick');
    if (apprEl && hasSvg) {
      grid.appendChild(h('div', { class: 'gov-sumcol span-2' }, [apprEl, agenda]));
      grid.appendChild(h('div', { class: 'gov-sumcol span-3' }, [chartEl, events]));
    } else {
      // Sem as duas colunas: o par de cima divide a linha (o menor estica pelas linhas da tabela); o feed
      // vai na linha inteira, na altura natural, para nunca sobrar vão ao lado de um cartão alto.
      var top = apprEl || (hasSvg ? chartEl : null);
      row(top, top ? agenda : null);
      if (!top) row(agenda, null);
      if (chartEl && !hasSvg) { chartEl.classList.add('gov-sumempty'); row(chartEl, null); }
      row(events, null);
    }
    row(quick, null);
    root.appendChild(grid);
    if (apprEl && hasSvg) fitSummary(grid, chart);
    else if (!apprEl && hasSvg && agenda) fitPair(chartEl, agenda, chart);
    var rest = blocks.filter(function (b) { return used.indexOf(b) < 0; }).map(function (b) { return dashBlock(b, ctx); }).filter(Boolean);
    if (rest.length) root.appendChild(h('div', { class: 'gov-grid cols-2', style: 'align-items:start;margin-top:16px' }, rest));
  }

  function renderDash(vm, root) {
    var ctx = { view: vm.dash.view || vm.view, handled: {} };
    if (ctx.view === 'revenue') renderRevenue(vm, root, ctx);
    else if (ctx.view === 'fiscal') renderFiscal2(vm, root, ctx);
    else if (ctx.view === 'bills') renderBills2(vm, root, ctx);
    else if (ctx.view === 'summary') renderSummary2(vm, root, ctx);
    else renderGenericDash(vm, root, ctx);
    return ctx.handled;
  }

  /** Navegação v2: áreas com sub-itens (Fazenda: Impostos, Orçamento, Tesouro). */
  var NAV = [
    { group: 'Governo', items: [{ key: 'summary', label: 'Resumo' }] },
    { group: 'Fazenda', items: [{ key: 'revenue', label: 'Impostos' }, { key: 'fiscal', label: 'Orçamento', sub: null }, { key: 'fiscal', label: 'Tesouro', sub: 'treasury' }] },
    { group: 'Legislativo', items: [{ key: 'bills', label: 'Projetos de lei' }] },
    { group: 'Sociedade', items: [{ key: 'poll', label: 'Opinião' }, { key: 'people', label: 'Pessoas' }] },
  ];
  function renderNav(vm, tabsEl) {
    var tabs = {}, known = {};
    (vm.tabs || []).forEach(function (t) { tabs[t.key] = t; });
    NAV.forEach(function (g) {
      var present = g.items.filter(function (it) { return tabs[it.key]; });
      if (!present.length) return;
      tabsEl.appendChild(h('div', { class: 'gov-nav-group', text: g.group }));
      present.forEach(function (it) {
        known[it.key] = true;
        var t = tabs[it.key];
        var sub = it.sub === undefined ? undefined : it.sub;
        var curSub = it.key === 'fiscal' ? (state.ui.fiscal === 'treasury' ? 'treasury' : null) : undefined;
        var active = t.active && (sub === undefined || sub === curSub);
        tabsEl.appendChild(h('button', { class: 'gov-tab' + (active ? ' active' : '') + (g.items.length > 1 ? ' sub' : ''), onclick: function () {
          if (t.active) {
            if (it.key === 'fiscal') { state.ui.fiscal = sub || null; render(); }
            return;
          }
          state.nextUi = it.key === 'fiscal' ? { fiscal: sub || null } : null;
          post('action', { serial: vm.serial, index: t.index }).then(function (res) { if (res && res.ok === false) toast(res.error || 'Não foi possível abrir.'); else setPending(true); });
        } }, [h('span', { class: 'gov-tab-dot' }), it.label]));
      });
    });
    // Visão nova que esta tela ainda não conhece: aparece no fim, sem se perder.
    (vm.tabs || []).filter(function (t) { return !known[t.key]; }).forEach(function (t) {
      tabsEl.appendChild(h('button', { class: 'gov-tab' + (t.active ? ' active' : ''), onclick: function () {
        if (t.active || !t.index) return;
        post('action', { serial: vm.serial, index: t.index }).then(function (res) { if (res && res.ok === false) toast(res.error || 'Não foi possível abrir.'); else setPending(true); });
      } }, [h('span', { class: 'gov-tab-dot' }), t.label]));
    });
  }

  function renderOtherActions(vm, root, shown) {
    var rest;
    if (shown) {
      // Painel v2: tudo o que não ganhou lugar no seu número aparece aqui (nenhuma ação se perde).
      rest = arr(vm.actions).filter(function (a) { return !shown[a.index]; });
      if (!rest.length) return;
      root.appendChild(h('div', { style: 'margin-top:16px' }, [card('Outras ações', [h('div', { class: 'gov-chips', style: 'gap:10px' }, rest.map(function (a) {
        if (a.inputs && a.inputs.length) return h('button', { class: 'gov-btn', onclick: function () { openFormModal(a); } }, [a.label]);
        return inlineAction(a);
      }))])]));
      return;
    }
    var handled = { decree: vm.view === 'fiscal', propose: vm.view === 'bills', bill: true };
    rest = vm.actions.filter(function (a) { return !handled[a.group]; });
    // Ações de projeto sem cartão na tela (o projeto saiu da lista) também não se perdem.
    var shownBills = {};
    vm.sections.forEach(function (s) { if (s.layout === 'bill') (s.actions || []).forEach(function (i) { shownBills[i] = true; }); });
    rest = rest.concat(vm.actions.filter(function (a) { return a.group === 'bill' && !shownBills[a.index]; }));
    if (!rest.length) return;
    root.appendChild(h('div', { style: 'margin-top:16px' }, [card('Ações', [h('div', { class: 'gov-chips', style: 'gap:10px' }, rest.map(function (a) {
      if (a.inputs && a.inputs.length) return h('button', { class: 'gov-btn', onclick: function () { openFormModal(a); } }, [a.label]);
      return inlineAction(a);
    }))])]));
  }

  function render() {
    var vm = state.vm;
    if (!vm) return;
    $('gov-head').textContent = vm.head || 'Governo';
    var t = $('gov-title'); t.textContent = '';
    var tab = (vm.tabs || []).filter(function (x) { return x.active; })[0];
    t.appendChild(document.createTextNode(tab ? tab.label : vm.view_title || vm.title));
    if (vm.readonly) t.appendChild(h('span', { class: 'gov-badge warn', text: 'Somente leitura' }));
    $('gov-sub').textContent = vm.title + (vm.dash && vm.dash.head && vm.dash.head.week ? ' · semana ' + vm.dash.head.week : '');

    var hbar = $('gov-hbar'); hbar.textContent = '';
    var tabs = $('gov-tabs'); tabs.textContent = '';
    if (vm.dash && arr(vm.dash.blocks).length) {
      try {
        renderNav(vm, tabs);
        headBar(vm).forEach(function (c) { hbar.appendChild(c); });
        if (vm.view === 'fiscal' && state.ui.fiscal === 'treasury') { t.textContent = ''; t.appendChild(document.createTextNode('Tesouro')); }
      } catch (err) { tabs.textContent = ''; hbar.textContent = ''; if (window.console) console.error('gov nav', err); }
    }
    if (!tabs.children.length) (vm.tabs || []).forEach(function (x) {
      tabs.appendChild(h('button', { class: 'gov-tab' + (x.active ? ' active' : ''), onclick: function () {
        if (x.active || !x.index) return;
        post('action', { serial: vm.serial, index: x.index }).then(function (res) { if (res && res.ok === false) toast(res.error || 'Não foi possível abrir.'); else setPending(true); });
      } }, [h('span', { class: 'gov-tab-dot' }), x.label]));
    });

    var n = $('gov-notice');
    if (vm.notice) { n.hidden = false; n.className = 'gov-notice ' + (vm.notice.ok ? 'ok' : 'bad'); n.textContent = vm.notice.text; } else n.hidden = true;

    var root = $('gov-content'), keep = root.scrollTop; root.textContent = '';
    if (vm.dash && arr(vm.dash.blocks).length) {
      // Painel v2. Se algum bloco quebrar, cai no texto (sections) em vez de fechar a tela.
      try {
        renderOtherActions(vm, root, renderDash(vm, root));
        root.scrollTop = keep; // clicar em − / + ou num filtro não pula a tela para o topo
        return;
      } catch (err) {
        root.textContent = '';
        if (window.console) console.error('gov dash', err);
      }
    }
    if (vm.view === 'summary') renderSummary(vm, root);
    else if (vm.view === 'fiscal') renderFiscal(vm, root);
    else if (vm.view === 'bills') renderBills(vm, root);
    else renderGeneric(vm, root);
    renderOtherActions(vm, root);
  }

  function open(vm) {
    var changedView = !state.vm || state.vm.title !== vm.title;
    // Painel novo: um diálogo aberto apontava para o painel anterior. Fecha e pede para conferir.
    if (state.modal && state.vm) { hideModal(); toast('O painel foi atualizado. Confira e confirme de novo.'); }
    var prevView = state.vm && state.vm.view;
    state.vm = vm;
    if (changedView) state.forms = {};
    if (prevView !== vm.view) {
      // Visão nova: edições locais da visão anterior não valem mais; sub-página pedida pelo menu.
      state.taxEdits = {}; state.decreeEdits = {}; state.freezeEdits = {}; state.sheet = null;
      state.ui.fiscal = state.nextUi && vm.view === 'fiscal' ? state.nextUi.fiscal : null;
      $('gov-sheet').hidden = true;
    }
    state.nextUi = null;
    // O aviso de leitura (not_governor) vem em toda visão: não é atividade.
    if (vm.notice && vm.notice.text && vm.notice.code !== 'not_governor') {
      var d = new Date();
      state.log.unshift({ time: String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0'), text: vm.notice.text, ok: vm.notice.ok });
      if (state.log.length > 20) state.log.pop();
    }
    setPending(false);
    $('gov-root').classList.remove('gov-hidden');
    $('gov-root').setAttribute('aria-hidden', 'false');
    try {
      render();
    } catch (err) {
      // Nada de tela quebrada com o foco preso: fecha e o cliente cai no menu do ox_lib.
      close();
      post('fail', { error: String((err && err.message) || err).slice(0, 200) });
      return;
    }
    if (state.sheet !== null && state.sheet !== undefined) { try { renderSheet(); } catch (e) { closeSheet(); } }
    if (changedView) $('gov-content').scrollTop = 0;
  }

  // O Resumo ajusta o gráfico à altura das colunas no render; se a janela muda de tamanho, refaz.
  var resizeTimer = null;
  window.addEventListener('resize', function () {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(function () {
      var vm = state.vm;
      if (!vm || !vm.dash || $('gov-root').classList.contains('gov-hidden')) return;
      if ((vm.dash.view || vm.view) === 'summary') render();
    }, 150);
  });

  function close() {
    hideModal(); setPending(false);
    state.sheet = null; $('gov-sheet').hidden = true;
    $('gov-root').classList.add('gov-hidden');
    $('gov-root').setAttribute('aria-hidden', 'true');
  }

  window.addEventListener('message', function (e) {
    var m = e.data || {};
    if (m.type === 'lw_gov:open' && m.vm) open(m.vm);
    else if (m.type === 'lw_gov:close') close();
    else if (m.type === 'lw_gov:notice' && typeof m.text === 'string') { setPending(false); toast(m.text); }
  });

  function requestClose() { close(); post('close', {}); }
  $('gov-close').addEventListener('click', requestClose);
  // Esc no keyup: soltar o foco no keydown deixaria o keyup chegar ao jogo (menu de pausa).
  document.addEventListener('keyup', function (e) {
    if (e.key !== 'Escape') return;
    // Fecha sempre (mesmo com a tela escondida): o Lua solta o foco e nunca fica cursor preso.
    if (state.modal) hideModal(); else if (!$('gov-sheet').hidden) closeSheet(); else requestClose();
  });

  // Para a prévia e testes manuais.
  window.LW_GOV_UI = { open: open, close: close, fmtCents: fmtCents, fmtBps: fmtBps };
  // Avisa o Lua que carregou; repete até o callback responder (ele pode ainda não existir).
  (function ready(n) {
    post('ready', {}).then(function (res) {
      if ((!res || res.ok !== true) && n < 10) setTimeout(function () { ready(n + 1); }, 500);
    });
  })(1);
})();
