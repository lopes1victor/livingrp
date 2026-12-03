import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';

// Sem banco: só a validação de LW_ADMIN_TOKEN.
const BRIDGE = 'token-da-ponte-de-teste-com-mais-de-32-caracteres';
const ADMIN = '7d1e9a4c2b8f6e0d3a5c7b9e1f4a6c8d0e2b4f6a8c1e3d5b7f9a0c2e4b6d8f1a';
const valid = {
  LW_DATABASE_URL: 'postgres://u:p@127.0.0.1:55432/db',
  LW_REDIS_URL: 'redis://127.0.0.1:56379/0',
  LW_BRIDGE_TOKEN: BRIDGE,
};

describe('LW_ADMIN_TOKEN', () => {
  it('é opcional: ausente ou vazio desliga o painel', () => {
    expect(loadConfig(valid).LW_ADMIN_TOKEN).toBeUndefined();
    expect(loadConfig({ ...valid, LW_ADMIN_TOKEN: '' }).LW_ADMIN_TOKEN).toBeUndefined();
  });

  it('aceita um token aleatório', () => {
    expect(loadConfig({ ...valid, LW_ADMIN_TOKEN: ADMIN }).LW_ADMIN_TOKEN).toBe(ADMIN);
  });

  it('recusa curto, com espaço, placeholder e pouca variedade, sem ecoar o valor', () => {
    expect(() => loadConfig({ ...valid, LW_ADMIN_TOKEN: 'curto' })).toThrow(/LW_ADMIN_TOKEN/);
    expect(() => loadConfig({ ...valid, LW_ADMIN_TOKEN: 'abc def ghi jkl mno pqr stu vwx yz012' })).toThrow(/espaços/);
    expect(() => loadConfig({ ...valid, LW_ADMIN_TOKEN: 'changeme-changeme-changeme-changeme-1234' })).toThrow(/valor de exemplo/);
    expect(() => loadConfig({ ...valid, LW_ADMIN_TOKEN: 'b'.repeat(40) })).toThrow(/pouca variedade/);
    let message = '';
    try {
      loadConfig({ ...valid, LW_ADMIN_TOKEN: 'segredo-admin-curto' });
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toMatch(/LW_ADMIN_TOKEN/);
    expect(message).not.toContain('segredo-admin-curto');
  });

  it('tem de ser diferente do token da ponte', () => {
    expect(() => loadConfig({ ...valid, LW_ADMIN_TOKEN: BRIDGE })).toThrow(/diferente de LW_BRIDGE_TOKEN/);
  });

  it('o .env.example traz LW_ADMIN_TOKEN vazio (painel desligado por padrão)', () => {
    const example = readFileSync(new URL('../.env.example', import.meta.url), 'utf8');
    expect(/^LW_ADMIN_TOKEN=(.*)$/m.exec(example)?.[1]?.trim()).toBe('');
  });
});
