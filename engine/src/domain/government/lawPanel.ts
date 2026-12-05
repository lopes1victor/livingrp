import { LAW_AREAS, LAW_CATALOG, policyValueText, type PolicyParamSpec } from './lawCatalog.js';
import { MUNICIPALITIES } from './options.js';
import type { PanelOption, PanelSection } from './panel.js';
import type { PolicySnapshot } from './policy.js';

/**
 * "Propor lei por área" na visão Projetos (ADR 0014 §4.6), só com a Leva 1 ligada. Uma opção por
 * parâmetro do catálogo, com a área no rótulo, a faixa como limite da entrada numérica e o vigente
 * como padrão; a seção "Leis por área" mostra a faixa, o vigente e o valor do seed. O catálogo vive
 * no motor: a ponte só desenha o que vem aqui. Só leitura.
 *
 * Região: entrada numérica (0 = estado, 1 = Los Santos, 2 = Sandy Shores, 3 = Paleto Bay), traduzida
 * para o escopo por `scopeOfIndex` no `bill.propose`.
 */

/** Índice da entrada "Região" → escopo do efeito (null = índice fora da lista). */
export function scopeOfIndex(i: number): string | null {
  if (i === 0) return 'state';
  return MUNICIPALITIES[i - 1] ?? null;
}

const REGION_INPUT_ALL = 'Onde (0 estado, 1 Los Santos, 2 Sandy Shores, 3 Paleto Bay)';
const REGION_INPUT_ONLY = 'Onde (1 Los Santos, 2 Sandy Shores, 3 Paleto Bay)';

const areaLabel = (s: PolicyParamSpec) => LAW_AREAS.find((a) => a.key === s.area)?.label ?? 'Lei';

/** Faixa no jeito de falar: "de 50% a 200%, de 5% em 5%". */
export function rangeText(s: PolicyParamSpec): string {
  const step = s.step > 1 || s.unit === 'bps' ? `, de ${policyValueText(s, s.step)} em ${policyValueText(s, s.step)}` : '';
  return `de ${policyValueText(s, s.min)} a ${policyValueText(s, s.max)}${step}`;
}

export function policyBillOptions(state: PolicySnapshot): PanelOption[] {
  return LAW_CATALOG.map((s) => {
    const cur = state[s.key]?.value;
    const region = s.scopes.includes('region');
    const regionOnly = region && !s.scopes.includes('state');
    return {
      label: `Propor lei (${areaLabel(s)}): ${s.label.toLowerCase()}`.slice(0, 80),
      action: 'bill.propose',
      params: { kind: 'set_policy_param', param: s.key },
      inputs: [
        { name: 'title', label: 'Título do projeto', type: 'text' as const, default: s.label },
        {
          name: 'value',
          label: `Novo valor (${s.unit === 'bps' ? 'centésimos de %' : unitWord(s)})`.slice(0, 80),
          type: 'number' as const,
          min: s.min,
          max: s.max,
          ...(cur !== undefined ? { default: cur } : {}),
        },
        ...(region
          ? [{ name: 'region', label: regionOnly ? REGION_INPUT_ONLY : REGION_INPUT_ALL, type: 'number' as const, min: regionOnly ? 1 : 0, max: MUNICIPALITIES.length, default: regionOnly ? 1 : 0 }]
          : []),
      ],
    };
  });
}

function unitWord(s: PolicyParamSpec): string {
  switch (s.unit) {
    case 'days':
      return 'dias';
    case 'hours':
      return 'horas';
    case 'weeks':
      return 'semanas';
    case 'level':
      return 'nível';
    default:
      return 'quantidade';
  }
}

/** Seção "Leis por área": cada parâmetro (área no rótulo) com o vigente no estado, o inicial e a faixa. */
export function policySection(state: PolicySnapshot, seeds: Readonly<Record<string, number>>): PanelSection {
  return {
    title: 'Leis por área (vigente, inicial e faixa)',
    rows: LAW_CATALOG.map((s) => {
      const cur = state[s.key];
      const seed = seeds[s.key];
      return {
        label: `${areaLabel(s)}: ${s.label}`.slice(0, 80),
        value: `vigente ${cur ? policyValueText(s, cur.value) : '?'}; inicial ${seed !== undefined ? policyValueText(s, seed) : '?'}; ${rangeText(s)}`.slice(0, 120),
      };
    }),
  };
}
