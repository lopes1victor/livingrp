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
  // Intervalos dos ticks, em segundos VIRTUAIS; checkpoint do relógio em ms reais.
  LW_TICK_FAST_S: z.coerce.number().positive().default(60),
  LW_TICK_MEDIUM_S: z.coerce.number().positive().default(900),
  LW_TICK_SLOW_S: z.coerce.number().positive().default(3600),
  LW_TICK_DEMOGRAPHIC_S: z.coerce.number().positive().default(86_400),
  // Folga somada ao deadline (prazo para COMEÇAR) e ao teto de execução antes de o motor
  // finalizar um comando. Deve ser >= lw_deadline_grace_s da ponte (máx. 60).
  LW_COMMAND_GRACE_S: z.coerce.number().min(0).max(3600).default(60),
  // Teto de execução (s) por tipo de comando, em JSON, ex.: {"npc.drive_to":1800}.
  // Sobrescreve os padrões de src/commands/outbox.ts; timeout_s do payload tem precedência.
  LW_COMMAND_EXEC_TIMEOUTS: z
    .string()
    .default('{}')
    .transform((value, ctx) => {
      try {
        return z.record(z.string(), z.number().positive()).parse(JSON.parse(value));
      } catch {
        ctx.addIssue({ code: 'custom', message: 'JSON {"tipo": segundos} inválido' });
        return z.NEVER;
      }
    }),
  // Idade máxima para (re)entregar comando de dinheiro; < lw_money_kvp_ttl_days da ponte (30).
  LW_MONEY_RETENTION_DAYS: z.coerce.number().int().min(1).max(365).default(29),
  LW_CLOCK_CHECKPOINT_MS: z.coerce.number().int().min(100).max(60_000).default(1000),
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
