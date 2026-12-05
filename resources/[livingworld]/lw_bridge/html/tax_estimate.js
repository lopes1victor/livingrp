// Estimativa de arrecadação de um imposto com a alíquota proposta, para o painel do governo (app.js).
// É o mesmo cálculo do motor (engine/src/domain/government/billsView.ts, estimateRevenue), e o teste
// do motor (government-crisis.test.ts) confere os dois alíquota a alíquota.
//  - Sem `laffer` no item: linear, base da última semana fechada × alíquota.
//  - Com `laffer` (modo crise): a base sem resposta encolhe com o quadrado da alta sobre a alíquota de
//    referência, com piso (curva de Laffer), e só então entra a alíquota.
(function (root) {
  'use strict';
  /** trunc(base × bps / 10000), a regra do imposto. */
  function ofBps(base, bps) { return Math.trunc((base * bps) / 10000); }
  /** Fator da base (bps) com a alíquota `rateBps`: max(piso, 10000 − floor(curva × d² / 10000)). */
  function factorBps(rateBps, l) {
    var d = Math.max(0, rateBps - l.ref_bps);
    return Math.max(l.floor_bps, 10000 - Math.floor((l.curve * d * d) / 10000));
  }
  /** Arrecadação estimada (centavos) do item `taxes` com a alíquota `rateBps`; null sem base. */
  function estimate(it, rateBps) {
    if (!it || typeof it.base_cents !== 'number' || typeof rateBps !== 'number') return null;
    var l = it.laffer;
    if (!l || typeof l !== 'object') return ofBps(it.base_cents, rateBps);
    var base = ofBps(l.base_cents, factorBps(rateBps, l));
    base -= base % 100; // applyBps do motor: múltiplo de 100
    return ofBps(base, rateBps);
  }
  var api = { estimate: estimate, factorBps: factorBps };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.LwTaxEstimate = api;
})(this);
