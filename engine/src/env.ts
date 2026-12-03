import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/** Carrega engine/.env (se existir) sem sobrescrever variáveis já definidas no ambiente. */
export function loadDotEnv(): void {
  const path = fileURLToPath(new URL('../.env', import.meta.url));
  if (existsSync(path)) {
    process.loadEnvFile(path);
  }
}
