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
    '<div class="gov-header-right"><span class="gov-pending" id="gov-pending" hidden>Aguardando o governo…</span>' +
    '<button class="gov-close" id="gov-close" title="Fechar (Esc)" aria-label="Fechar">✕</button></div></header>' +
    '<div class="gov-notice" id="gov-notice" hidden></div>' +
    '<div class="gov-content" id="gov-content"></div>' +
    '</main></div>' +
    '<div class="gov-modal-backdrop" id="gov-modal" hidden><div class="gov-modal" role="alertdialog" aria-modal="true">' +
    '<h2 id="gov-modal-title"></h2><div id="gov-modal-body"></div><div class="gov-modal-error" id="gov-modal-error" hidden></div>' +
    '<div class="gov-modal-actions"><button class="gov-btn gov-btn-ghost" id="gov-modal-cancel">Cancelar</button>' +
    '<button class="gov-btn gov-btn-primary" id="gov-modal-ok">Confirmar</button></div></div></div>' +
    '<div class="gov-toast" id="gov-toast" hidden></div>' +
    '</div>';
  if (!document.getElementById('gov-root')) document.body.insertAdjacentHTML('beforeend', SKELETON);

  var state = { vm: null, pending: false, pendingTimer: null, log: [], modal: null, forms: {} };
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
      return { label: inp.label, display: shown === '' ? '(vazio)' : shown };
    }))];
  }

  function confirmAction(a, form) {
    var values = {};
    (a.inputs || []).forEach(function (inp) { values[inp.name] = form[inp.name]; });
    // Serial do painel em que o jogador decidiu: se outro chegar antes do Confirmar, o cliente recusa.
    var serial = state.vm && state.vm.serial;
    var s = sharesSum(a, form);
    var warn = s && s.sum !== 10000 ? h('p', { class: 'gov-modal-error', text: 'Atenção: a soma das áreas não é 100,00%. O governo vai recusar o pedido.' }) : null;
    showModal(a.label, h('div', {}, [warn].concat(summaryOf(a, form))), function () {
      return post('action', { serial: serial, index: a.index, values: values });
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

  function renderOtherActions(vm, root) {
    var handled = { decree: vm.view === 'fiscal', propose: vm.view === 'bills', bill: true };
    var rest = vm.actions.filter(function (a) { return !handled[a.group]; });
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
    $('gov-sub').textContent = vm.title;

    var tabs = $('gov-tabs'); tabs.textContent = '';
    (vm.tabs || []).forEach(function (x) {
      tabs.appendChild(h('button', { class: 'gov-tab' + (x.active ? ' active' : ''), onclick: function () {
        if (x.active || !x.index) return;
        post('action', { serial: vm.serial, index: x.index }).then(function (res) { if (res && res.ok === false) toast(res.error || 'Não foi possível abrir.'); else setPending(true); });
      } }, [h('span', { class: 'gov-tab-dot' }), x.label]));
    });

    var n = $('gov-notice');
    if (vm.notice) { n.hidden = false; n.className = 'gov-notice ' + (vm.notice.ok ? 'ok' : 'bad'); n.textContent = vm.notice.text; } else n.hidden = true;

    var root = $('gov-content'); root.textContent = '';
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
    state.vm = vm;
    if (changedView) state.forms = {};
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
    if (changedView) $('gov-content').scrollTop = 0;
  }

  function close() {
    hideModal(); setPending(false);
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
    if (state.modal) hideModal(); else requestClose();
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
