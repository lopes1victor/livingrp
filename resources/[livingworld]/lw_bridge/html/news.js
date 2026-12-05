/*
 * Notícias (NUI; capacidade press_feed, ADR 0016 §2.6). Desenha o feed que o client/news.lua manda
 * (já saneado em modules/news/feed.lua) e devolve só "mais" (o id da última matéria) e "fechar".
 * Separado do painel do governo (app.js): raiz própria (#news-root) e mensagens próprias (lw_news:*).
 * Sem framework, sem CDN. Todo texto entra por textContent (nada de innerHTML com dado).
 */
(function () {
  'use strict';

  var SKELETON =
    '<div id="news-root" class="gov-hidden" aria-hidden="true">' +
    '<div class="news-window" role="dialog" aria-label="Notícias">' +
    '<header class="news-header"><div><h1>Notícias</h1><div class="news-sub">O que os jornais publicaram</div></div>' +
    '<button class="gov-close" id="news-close" title="Fechar (Esc)" aria-label="Fechar">✕</button></header>' +
    '<div class="news-error" id="news-error" hidden></div>' +
    '<div class="news-list" id="news-list"></div>' +
    '<footer class="news-footer"><button class="gov-btn gov-btn-ghost" id="news-more" hidden>Mais notícias</button>' +
    '<span class="news-empty" id="news-empty" hidden>Nenhuma notícia por enquanto.</span></footer>' +
    '</div></div>';
  if (!document.getElementById('news-root')) document.body.insertAdjacentHTML('beforeend', SKELETON);

  var $ = function (id) { return document.getElementById(id); };
  var state = { next: null, count: 0 };
  var TONE_LABEL = { favorable: 'a favor', neutral: '', critical: 'crítica' };

  function post(name, data) {
    if (typeof window.LW_NEWS_PREVIEW === 'function') return Promise.resolve(window.LW_NEWS_PREVIEW(name, data || {}));
    var res = typeof GetParentResourceName === 'function' ? GetParentResourceName() : 'lw_bridge';
    return fetch('https://' + res + '/' + name, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json; charset=UTF-8' },
      body: JSON.stringify(data || {}),
    }).then(function (r) { return r.json(); }).catch(function () { return { ok: false }; });
  }

  function el(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined && text !== null) e.textContent = String(text);
    return e;
  }

  function card(it) {
    var a = el('article', 'news-card news-tone-' + (TONE_LABEL[it.tone] !== undefined ? it.tone : 'neutral'));
    var meta = el('div', 'news-meta');
    meta.appendChild(el('span', 'news-outlet', it.outlet));
    meta.appendChild(el('span', 'news-section', it.section));
    if (it.region) meta.appendChild(el('span', 'news-region', it.region));
    meta.appendChild(el('span', 'news-when', it.when));
    if (TONE_LABEL[it.tone]) meta.appendChild(el('span', 'news-tone', TONE_LABEL[it.tone]));
    a.appendChild(meta);
    a.appendChild(el('h2', 'news-headline', it.headline));
    a.appendChild(el('p', 'news-body', it.body));
    return a;
  }

  function render(feed) {
    var list = $('news-list');
    if (!feed.append) { list.textContent = ''; state.count = 0; list.scrollTop = 0; }
    (feed.items || []).forEach(function (it) { list.appendChild(card(it)); state.count += 1; });
    state.next = typeof feed.next === 'string' ? feed.next : null;
    $('news-more').hidden = !state.next;
    $('news-more').disabled = false;
    $('news-empty').hidden = state.count > 0;
    $('news-error').hidden = true;
  }

  function open(feed) {
    render(feed);
    $('news-root').classList.remove('gov-hidden');
    $('news-root').setAttribute('aria-hidden', 'false');
  }

  function close() {
    $('news-root').classList.add('gov-hidden');
    $('news-root').setAttribute('aria-hidden', 'true');
  }

  function isOpen() { return !$('news-root').classList.contains('gov-hidden'); }

  function requestClose() { close(); post('news_close', {}); }

  $('news-close').addEventListener('click', requestClose);
  $('news-more').addEventListener('click', function () {
    if (!state.next) return;
    $('news-more').disabled = true;
    post('news_more', { before: state.next });
  });
  document.addEventListener('keyup', function (e) {
    if (e.key === 'Escape' && isOpen()) requestClose();
  });

  window.addEventListener('message', function (e) {
    var m = e.data || {};
    if (m.type === 'lw_news:open' && m.feed) {
      try { open(m.feed); } catch (err) { close(); post('news_close', {}); }
    } else if (m.type === 'lw_news:close') close();
    else if (m.type === 'lw_news:error' && typeof m.text === 'string') {
      $('news-error').textContent = m.text;
      $('news-error').hidden = false;
      $('news-more').disabled = false;
    }
  });

  window.LW_NEWS_UI = { open: open, close: close };
  (function ready(n) {
    post('news_ready', {}).then(function (res) {
      if ((!res || res.ok !== true) && n < 10) setTimeout(function () { ready(n + 1); }, 500);
    });
  })(1);
})();
