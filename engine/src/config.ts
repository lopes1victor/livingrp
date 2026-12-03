import { z } from 'zod';

const LOG_LEVELS = ['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'] as const;

const urlWithProtocol = (protocols: readonly string[]) =>
  z
    .string()
    .min(1)
    .refine((value) => {
      try {
        return protocols.includes(new URL(value).protocol);
      } catch {
        return false;
      }
    }, `URL inválida (esperado ${protocols.join(' ou ')})`);

// Palavras típicas de placeholder (inclui o valor de engine/.env.example).
const PLACEHOLDER_TOKEN_PATTERN = /troque|trocar|change|replace|exemplo|example|placeholder|changeme|token-aleatorio|seu-token|your-token/i;

export const configSchema = z.object({
  LW_DATABASE_URL: urlWithProtocol(['postgres:', 'postgresql:']),
  LW_REDIS_URL: urlWithProtocol(['redis:', 'rediss:']),
  // Segredo compartilhado com a ponte (convar lw_engine_token). Mínimo de 32 caracteres,
  // sem espaços, e não pode ser um placeholder (ex.: o valor do .env.example).
  LW_BRIDGE_TOKEN: z
    .string()
    .min(32, 'LW_BRIDGE_TOKEN deve ter pelo menos 32 caracteres')
    .refine((value) => !/\s/.test(value), 'LW_BRIDGE_TOKEN não pode conter espaços')
    .refine(
      (value) => !PLACEHOLDER_TOKEN_PATTERN.test(value),
      'LW_BRIDGE_TOKEN parece um valor de exemplo; gere um token aleatório (veja .env.example)',
    )
    .refine((value) => new Set(value).size >= 8, 'LW_BRIDGE_TOKEN tem pouca variedade de caracteres'),
  LW_HOST: z.string().min(1).default('127.0.0.1'),
  LW_PORT: z.coerce.number().int().min(1).max(65535).default(4100),
  // Quantos segundos virtuais passam por segundo real.
  LW_TIME_SCALE: z.coerce.number().positive().max(10_000).default(1),
  LW_LOG_LEVEL: z.enum(LOG_LEVELS).default('info'),
});

export type Config = z.infer<typeof configSchema>;

export class ConfigError extends Error {
  override readonly name = 'ConfigError';
}

/** Valida as variáveis de ambiente. Lança ConfigError listando todos os problemas (sem ecoar valores). */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = configSchema.safeParse(env);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((issue) => `  - ${issue.path.join('.') || '(raiz)'}: ${issue.message}`)
      .join('\n');
    throw new ConfigError(`Configuração inválida:\n${issues}`);
  }
  return parsed.data;
}
