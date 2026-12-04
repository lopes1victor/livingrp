// data.error do failed bridge_internal_error (contrato §2): o motor loga o texto do erro Lua da ponte.
import { describe, expect, it } from 'vitest';
import { bridgeErrorText } from '../src/http/routes/bridge-commands.js';

describe('bridgeErrorText', () => {
  it('devolve o texto do erro Lua de um failed bridge_internal_error', () => {
    expect(
      bridgeErrorText({
        status: 'failed',
        detail: 'bridge_internal_error',
        data: { error: '@lw_bridge/server/physical/spawn.lua:159: Tried to access invalid entity' },
      }),
    ).toBe('@lw_bridge/server/physical/spawn.lua:159: Tried to access invalid entity');
  });

  it('ignora outros resultados e data.error ausente ou não texto', () => {
    expect(bridgeErrorText({ status: 'failed', detail: 'spawn_error:ped', data: { error: 'x' } })).toBeNull();
    expect(bridgeErrorText({ status: 'ok', data: { error: 'x' } })).toBeNull();
    expect(bridgeErrorText({ status: 'failed', detail: 'bridge_internal_error' })).toBeNull();
    expect(bridgeErrorText({ status: 'failed', detail: 'bridge_internal_error', data: { error: 42 } })).toBeNull();
  });

  it('corta em 160 caracteres e troca controle/não ASCII por espaço', () => {
    const t = bridgeErrorText({ status: 'failed', detail: 'bridge_internal_error', data: { error: `a\nb\tç${'x'.repeat(400)}` } });
    expect(t!.length).toBe(160);
    expect(t!.startsWith('a b x')).toBe(true);
  });
});
