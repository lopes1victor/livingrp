import { readFileSync } from 'node:fs';

// package.json fica um nível acima tanto de src/ quanto de dist/.
const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string };

export const ENGINE_VERSION: string = pkg.version;
