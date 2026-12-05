import { z } from 'zod';
import { economyPricesOverrideSchema } from './domain/economy/prices.js';
import { govCohortWageOverrideSchema, govVoteWeightsOverrideSchema } from './domain/government/options.js';
import { migrationRatesOverrideSchema } from './domain/population/migration-rates.js';
import { populationRatesOverrideSchema } from './domain/population/rates.js';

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

/** Segredo: mínimo de 32 caracteres, sem espaços, não pode ser um placeholder (ex.: o valor do .env.example). */
const secretToken = (name: string) =>
  z
    .string()
    .min(32, `${name} deve ter pelo menos 32 caracteres`)
    .refine((value) => !/\s/.test(value), `${name} não pode conter espaços`)
    .refine(
      (value) => !PLACEHOLDER_TOKEN_PATTERN.test(value),
      `${name} parece um valor de exemplo; gere um token aleatório (veja .env.example)`,
    )
    .refine((value) => new Set(value).size >= 8, `${name} tem pouca variedade de caracteres`);

/** Campos da configuração, sem as regras entre campos (use este para .pick() nas CLIs). */
export const configFields = z
  .object({
    LW_DATABASE_URL: urlWithProtocol(['postgres:', 'postgresql:']),
    LW_REDIS_URL: urlWithProtocol(['redis:', 'rediss:']),
    // Segredo compartilhado com a ponte (convar lw_engine_token).
    LW_BRIDGE_TOKEN: secretToken('LW_BRIDGE_TOKEN'),
    // Segredo do painel admin (/admin e /v1/admin/*). Opcional: sem ele o painel fica desligado (404).
    // Vazio conta como ausente. Tem de ser diferente do token da ponte.
    LW_ADMIN_TOKEN: z.preprocess((value) => (value === '' ? undefined : value), secretToken('LW_ADMIN_TOKEN').optional()),
    LW_HOST: z.string().min(1).default('127.0.0.1'),
    LW_PORT: z.coerce.number().int().min(1).max(65535).default(4100),
    // Quantos segundos virtuais passam por segundo real.
    LW_TIME_SCALE: z.coerce.number().positive().max(10_000).default(1),
    // Intervalos dos ticks, em segundos VIRTUAIS; checkpoint do relógio em ms reais.
    LW_TICK_FAST_S: z.coerce.number().positive().default(60),
    LW_TICK_MEDIUM_S: z.coerce.number().positive().default(900),
    LW_TICK_SLOW_S: z.coerce.number().positive().default(3600),
    LW_TICK_DEMOGRAPHIC_S: z.coerce.number().positive().default(86_400),
    // População híbrida (ADR 0006 §7.1 e §8): padrões do ADR.
    LW_POP_INDIVIDUAL_RATIO: z.coerce.number().gt(0).max(1).default(0.1),
    LW_POP_RATIO_MARGIN: z.coerce.number().min(0).max(5).default(0.2),
    LW_POP_PROMOTION_THRESHOLD: z.coerce.number().int().min(1).max(1000).default(50),
    LW_POP_PROMOTION_MANDATORY: z.coerce.number().int().min(1).max(1000).default(100),
    LW_POP_PROMOTION_WINDOW_DAYS: z.coerce.number().int().min(1).max(365).default(14),
    LW_POP_PROMOTIONS_PER_DAY: z.coerce.number().int().min(0).max(10_000).default(10),
    LW_POP_DEMOTIONS_PER_DAY: z.coerce.number().int().min(0).max(10_000).default(5),
    LW_POP_DEMOTION_RECENT_DAYS: z.coerce.number().int().min(1).max(365).default(30),
    // Raio (m) entre a posição lógica do NPC e o jogador em que o PICKUP fora de cena materializa.
    LW_MATERIALIZE_RADIUS_M: z.coerce.number().positive().max(2000).default(300),
    // Âncora de materialização (bug 16): distância mínima/máxima ao jogador (m). Mínimo acima do
    // lw_npc_min_spawn_m da ponte (120) com folga; máximo abaixo do lw_npc_max_spawn_m (350).
    // Antecedência (s): o PICKUP materializa antes de entrar no raio (o tick rápido é de 60 s
    // virtuais; sem isso o carro "pula" o raio e o 3 min de demora do bug 5).
    LW_MATERIALIZE_MIN_DISTANCE_M: z.coerce.number().min(50).max(400).default(150),
    LW_MATERIALIZE_MAX_DISTANCE_M: z.coerce.number().min(100).max(420).default(330),
    LW_MATERIALIZE_LEAD_S: z.coerce.number().min(0).max(600).default(90),
    // Apressar (urgência alta): desligado por padrão. Ligado, materializa mais perto/cedo e dirige
    // mais agressivo; custo = irritação do NPC e teto de pedidos por dia virtual.
    LW_RUSH_ENABLED: z
      .enum(['true', 'false', '1', '0'])
      .default('false')
      .transform((v) => v === 'true' || v === '1'),
    LW_RUSH_MAX_PER_DAY: z.coerce.number().int().min(1).max(50).default(3),
    // Densidade física (F3-08, documento §5.5): teto de NPCs materializados por região (10–20) e
    // minutos reais de teto cheio até virar alerta (system_alerts physical.region_density_full).
    LW_PHYS_MAX_PER_REGION: z.coerce.number().int().min(10).max(20).default(15),
    LW_PHYS_FULL_ALERT_MIN: z.coerce.number().int().min(1).max(1440).default(5),
    // Validade (s reais) do último player.position do jogador para o raio de materialização.
    LW_PLAYER_POSITION_TTL_S: z.coerce.number().positive().max(3600).default(30),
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
    // Idade (s reais) para uma reserva de IA aberta ser tratada como órfã e fechada pelo estimado
    // no tick lento (PgAiBudget.expireStale). Bem acima do teto de tempo de uma chamada.
    LW_AI_STALE_RESERVATION_S: z.coerce.number().int().min(60).max(86_400).default(900),
    // Worker de turno do agente (ADR 0004 §4.1): varredura da fila (ms), NPCs em paralelo, idade
    // máxima (s reais) de uma mensagem ainda sem turno para ser respondida (e janela da fila) e
    // teto de tempo do parse do turno (ms; o LLM que estoura recai nas regras).
    LW_AGENT_WORKER_POLL_MS: z.coerce.number().int().min(50).max(60_000).default(1000),
    LW_AGENT_WORKER_CONCURRENCY: z.coerce.number().int().min(1).max(64).default(4),
    LW_AGENT_INBOUND_MAX_AGE_S: z.coerce.number().int().min(60).max(7 * 86_400).default(3600),
    LW_AGENT_TURN_TIMEOUT_MS: z.coerce.number().int().min(100).max(120_000).default(20_000),
    // Memórias do NPC no contexto do parser e do compositor (ranking da percepção): teto em tokens
    // estimados (chars/3.5). 0 = sem memórias no contexto. ~200 = umas 5 memórias curtas (o mesmo bloco vai ao parser e ao compositor).
    LW_AGENT_MEMORY_TOKENS: z.coerce.number().int().min(0).max(2000).default(200),
    // Resumo do mundo por cargo (world_brief, emenda ao ADR 0004 §4.2) no parser e no compositor:
    // teto em caracteres (6 linhas de até 180: o máximo que dá para atingir é 1080). 0 = sem resumo.
    // Só com LW_GOV_ENABLED.
    LW_AGENT_BRIEF_CHARS: z.coerce.number().int().min(0).max(1080).default(600),
    // Semente dos fluxos demográficos (nascimentos, óbitos, envelhecimento; F3-03) e do gerador.
    LW_POP_SEED: z.string().min(1).max(64).default('mvp'),
    // Taxas anuais dos fluxos (JSON parcial sobre os padrões de src/domain/population/rates.ts),
    // ex.: {"mortality":{"65_plus":0.06},"fertility":{"25_34":0.1},"maleBirthRatio":0.51}.
    LW_POP_RATES: z
      .string()
      .default('{}')
      .transform((value, ctx) => {
        try {
          return populationRatesOverrideSchema.parse(JSON.parse(value));
        } catch {
          ctx.addIssue({ code: 'custom', message: 'JSON de taxas demográficas inválido (mortality/fertility por faixa, maleBirthRatio)' });
          return z.NEVER;
        }
      }),
    // Taxas anuais da migração (F3-04; JSON parcial sobre src/domain/population/migration-rates.ts),
    // ex.: {"emigration":{"25_34":0.03},"unemployedEmigrationFactor":3,"internal":{"sandy_shores":{"los_santos":0.05}}}.
    LW_POP_MIGRATION_RATES: z
      .string()
      .default('{}')
      // Vazio (`LW_POP_MIGRATION_RATES=` no .env) = padrões, em vez de quebrar o boot.
      .transform((value) => (value.trim() === '' ? '{}' : value))
      .transform((value, ctx) => {
        try {
          return migrationRatesOverrideSchema.parse(JSON.parse(value));
        } catch {
          ctx.addIssue({
            code: 'custom',
            message: 'JSON de taxas de migração inválido (emigration/immigration por faixa, unemployedEmigrationFactor, internal[origem][destino])',
          });
          return z.NEVER;
        }
      }),
    // Protege os protagonistas do slice (seed do Carlos: cidadãos e domicílios) de morrer ou ter
    // filho pelo fluxo automático enquanto o slice estiver em teste. Além disso, quem tem
    // demotion_locked_reason = 'slice_protagonist' (#44) é sempre protegido.
    LW_POP_PROTECT_SLICE: z
      .enum(['true', 'false', '1', '0'])
      .default('true')
      .transform((v) => v === 'true' || v === '1'),
    // Justiça (ADR 0009, etapa 2): tick que enfileira captura, custódia e expiração de mandados, e o
    // worker que executa os jobs. DESLIGADA por padrão até a etapa 3 (presença física) e a
    // calibração das regras (LW_CAPTURE_*, LW_CUSTODY_*, LW_PRISON_*, lidas em domain/justice/rules).
    LW_JUSTICE_ENABLED: z
      .enum(['true', 'false', '1', '0'])
      .default('false')
      .transform((v) => v === 'true' || v === '1'),
    // Economia dos NPCs (ADR 0008 §10). DESLIGADA por padrão; a calibração do F4-01 (preços,
    // renda mínima, consumo discricionário e faixa da E5; docs/economia-calibracao.md) a deixa
    // pronta para ligar. Tabela de preços em JSON parcial sobre os padrões de prices.ts.
    LW_ECON_ENABLED: z
      .enum(['true', 'false', '1', '0'])
      .default('false')
      .transform((v) => v === 'true' || v === '1'),
    LW_ECON_PRICES: z
      .string()
      .default('{}')
      .transform((value, ctx) => {
        try {
          return economyPricesOverrideSchema.parse(JSON.parse(value));
        } catch {
          ctx.addIssue({ code: 'custom', message: 'JSON de preços da economia inválido (rent, food, transportPerDay, fuelPerLiter, litersPer100Km, cohortOther)' });
          return z.NEVER;
        }
      }),
    LW_ECON_WAGE_CAP_PER_WORKER_WEEK: z.coerce.number().int().min(0).max(100_000_000).default(250_000),
    // Faixa da emissão líquida por pessoa e semana (centavos), "mín,máx". Calibração F4-01: a
    // simulação de 8 semanas dá +US$ 75–85 sem o governo e +US$ 120–160 com ele (faixa observada em várias
    // execuções, 128–159; o seed não é determinístico).
    LW_ECON_NET_ISSUE_BAND: z
      .string()
      .default('-10000,20000')
      .transform((value, ctx) => {
        const parts = value.split(',').map((x) => Number(x.trim()));
        if (parts.length !== 2 || parts.some((x) => !Number.isFinite(x)) || parts[0]! > parts[1]!) {
          ctx.addIssue({ code: 'custom', message: 'LW_ECON_NET_ISSUE_BAND deve ser "mín,máx" em centavos' });
          return z.NEVER;
        }
        return [parts[0]!, parts[1]!] as [number, number];
      }),
    LW_ECON_ENDOWMENT_WEEKS: z.coerce.number().min(0).max(52).default(4),
    LW_ECON_EVICTION_WEEKS: z.coerce.number().int().min(1).max(52).default(4),
    LW_ECON_HARDSHIP_WEEKS: z.coerce.number().int().min(1).max(52).default(6),
    LW_ECON_ROUTE_FACTOR: z.coerce.number().min(1).max(5).default(1.3),
    LW_ECON_MAX_WEEKS_PER_RUN: z.coerce.number().int().min(1).max(520).default(8),
    // Intervalo (ms reais) entre as passadas da economia e do tesouro. Cada passada só fecha semanas
    // virtuais que já terminaram; baixar só faz a semana aparecer mais cedo depois de terminar.
    LW_ECON_PASS_INTERVAL_MS: z.coerce.number().int().min(100).max(3_600_000).default(10_000),
    // Domicílio com slice_protagonist: fecha a semana, mas sem despejo, perdão de dívida,
    // indicador de aperto nem memórias (ADR 0008 §6.3).
    LW_ECON_PROTECT_SLICE: z
      .enum(['true', 'false', '1', '0'])
      .default('true')
      .transform((v) => v === 'true' || v === '1'),
    // Governo do estado (ADR 0011). DESLIGADO por padrão, como a economia: liga o job do tesouro
    // (gov_treasury, que também exige LW_ECON_ENABLED) e o vínculo do jogador ao mandato reservado.
    // O seed do governo roda do mesmo jeito.
    LW_GOV_ENABLED: z
      .enum(['true', 'false', '1', '0'])
      .default('false')
      .transform((v) => v === 'true' || v === '1'),
    // Se dado, só esse citizenid do Qbox vincula o mandato de governador reservado ao jogador.
    LW_GOV_PLAYER_CITIZENID: z.preprocess((value) => (value === '' ? undefined : value), z.string().min(1).max(64).optional()),
    LW_GOV_TERM_DAYS: z.coerce.number().int().min(1).max(3650).default(28),
    LW_GOV_TURNOUT_BPS: z.coerce.number().int().min(0).max(10_000).default(7000),
    // Salário semanal por faixa das coortes empregadas (centavos, múltiplos de 100): base de renda
    // da cohort_tax (ADR 0011 §6.3). JSON parcial sobre {"low":30000,"mid":60000,"high":120000}.
    LW_GOV_COHORT_WAGE: z
      .string()
      .default('{}')
      .transform((value, ctx) => {
        try {
          return govCohortWageOverrideSchema.parse(JSON.parse(value));
        } catch {
          ctx.addIssue({ code: 'custom', message: 'JSON de LW_GOV_COHORT_WAGE inválido ({"low","mid","high"} em centavos, múltiplos de 100)' });
          return z.NEVER;
        }
      }),
    // Tetos próprios da cohort_tax, por parte (§6.3): centavos por trabalhador e por pessoa, por semana.
    LW_GOV_COHORT_TAX_CAP_WAGE_PER_WORKER: z.coerce.number().int().min(0).max(100_000_000).default(150_000),
    LW_GOV_COHORT_TAX_CAP_CONSUMPTION_PER_CAPITA: z.coerce.number().int().min(0).max(100_000_000).default(100_000),
    // Projetos de lei e votação (ADR 0011 §4): prazos em dias virtuais, pesos em milésimos.
    LW_GOV_VOTING_DAYS: z.coerce.number().int().min(1).max(60).default(2),
    LW_GOV_SANCTION_DAYS: z.coerce.number().int().min(1).max(60).default(2),
    // JSON parcial sobre {"party":400,"gov":300,"base":300,"interest":250,"deal":250,"theta":100,"epsilon":20}.
    LW_GOV_VOTE_WEIGHTS: z
      .string()
      .default('{}')
      .transform((value, ctx) => {
        try {
          return govVoteWeightsOverrideSchema.parse(JSON.parse(value));
        } catch {
          ctx.addIssue({ code: 'custom', message: 'JSON de LW_GOV_VOTE_WEIGHTS inválido (party, gov, base, interest, deal, theta, epsilon em milésimos inteiros)' });
          return z.NEVER;
        }
      }),
    LW_GOV_OFFER_APPOINT: z.coerce.number().int().min(0).max(10_000).default(250),
    LW_GOV_TAX_MIN_BPS: z.coerce.number().int().min(0).max(10_000).default(0),
    LW_GOV_TAX_MAX_BPS: z.coerce.number().int().min(0).max(10_000).default(4000),
    LW_GOV_OPEN_BILLS_MAX: z.coerce.number().int().min(1).max(50).default(3),
    // Semente do desempate ε do voto (§4.3): texto fixo, o mesmo em qualquer banco.
    LW_GOV_WORLD_SEED: z.string().min(1).max(64).default('livingworld'),
    // Painel do governador (ADR 0011 §5.3, §10): remanejamento por decreto contra a última lei
    // vigente, em bps por área, e o limite de ações de mudança por jogador (defesa do motor; a
    // ponte corta antes com lw_gov_action_rate), no formato "<n>/<s>s".
    LW_GOV_DECREE_SHIFT_BPS: z.coerce.number().int().min(0).max(10_000).default(500),
    // Contingenciamento por decreto (budget.freeze): parte do gasto semanal de cada área, em bps do
    // gasto da área pela lei vigente, que o governador pode congelar sem a Assembleia. O congelado
    // fica no tesouro; no modo crise, a área perde aprovação a cada semana congelada.
    // Até 4000: o contingenciamento sai só da parte de fornecedor (a folha da crise é 60% do gasto).
    // 0 desliga (o painel não oferece a ação).
    LW_GOV_FREEZE_MAX_BPS: z.coerce.number().int().min(0).max(4000).default(3000),
    LW_GOV_ACTION_RATE: z
      .string()
      .default('5/10s')
      .transform((value, ctx) => {
        const m = /^(\d{1,3})\/(\d{1,4})s$/.exec(value.trim());
        if (!m || Number(m[1]) < 1 || Number(m[2]) < 1) {
          ctx.addIssue({ code: 'custom', message: 'LW_GOV_ACTION_RATE: use "<ações>/<segundos>s", ex.: 5/10s' });
          return z.NEVER;
        }
        return { max: Number(m[1]), windowS: Number(m[2]) };
      }),
    // Escolta do governador (F5-18, etapa 2): o chefe da segurança monta a comitiva (motorista +
    // 0 a 2 carros de escolta) quando o governador pede carro por SMS. DESLIGADO por padrão; exige
    // LW_GOV_ENABLED e a ponte com a capacidade `escort` (npc.escort_follow, LW_BRIDGE_CAPABILITIES). Os limiares e a distância vão para
    // gov_escort_rules no seed (só com a escolta ligada) (`npm run seed -- --gov`); depois disso, mudar aqui só vale num seed
    // novo ou numa linha nova da regra.
    // Reconhecimento do governador na rua (capacidade `recognition`): um pedestre do GTA perto do jogador
    // reage pela aprovação da região (greet/stare/scowl/insult), no máximo 1 reação a cada 20–40 s por
    // jogador. DESLIGADO por padrão; exige LW_GOV_ENABLED e `recognition` em LW_BRIDGE_CAPABILITIES.
    LW_STREET_RECOGNITION_ENABLED: z
      .enum(['true', 'false', '1', '0'])
      .default('false')
      .transform((v) => v === 'true' || v === '1'),
    // Presença do governador: (a) o vice e os secretários mandam SMS ao governador (jogador em
    // exercício, online) com assunto real do estado, no máximo um a cada LW_GOV_BRIEFING_INTERVAL_S
    // segundos reais (conferido no tick rápido); (b) cara a cara, o cidadão comum reconhece o governador
    // pela fama (regra do reconhecimento na rua) e responde com a opinião da coorte dele sobre o governo.
    // A imprensa (c) tem flag própria, LW_GOV_PRESS_ENABLED.
    // LIGADO por padrão; só vale com LW_GOV_ENABLED.
    LW_GOV_PRESENCE_ENABLED: z
      .enum(['true', 'false', '1', '0'])
      .default('true')
      .transform((v) => v === 'true' || v === '1'),
    LW_GOV_BRIEFING_INTERVAL_S: z.coerce.number().int().min(60).max(86_400).default(1200),
    // (c) Imprensa: a repórter pede declaração por SMS depois de projeto aprovado, lei, veto ou decreto.
    // LIGADO por padrão; só vale com LW_GOV_ENABLED e LW_GOV_PRESENCE_ENABLED. Desligar não apaga a repórter.
    LW_GOV_PRESS_ENABLED: z
      .enum(['true', 'false', '1', '0'])
      .default('true')
      .transform((v) => v === 'true' || v === '1'),
    // Segundos reais mínimos entre dois pedidos de declaração da repórter ao governador.
    LW_GOV_PRESS_INTERVAL_S: z.coerce.number().int().min(60).max(86_400).default(600),
    LW_GOV_ESCORT_ENABLED: z
      .enum(['true', 'false', '1', '0'])
      .default('false')
      .transform((v) => v === 'true' || v === '1'),
    // Verba de segurança da semana (spendFor; zero em semana sem receita), em centavos: abaixo de
    // A, nenhum carro; de A a B, 1; a partir de B, 2. A escolta não lança nada no ledger: o dinheiro
    // da segurança já sai no fechamento do tesouro (gov:spend:<W>:security).
    LW_GOV_ESCORT_THRESHOLD_A_CENTS: z.coerce.number().int().min(0).max(1_000_000_000_000).default(200_000),
    LW_GOV_ESCORT_THRESHOLD_B_CENTS: z.coerce.number().int().min(0).max(1_000_000_000_000).default(800_000),
    LW_GOV_ESCORT_FOLLOW_DISTANCE_M: z.coerce.number().int().min(5).max(40).default(12),
    // Seguranças como personagens (Task E): cada segurança da escolta tem nome, temperamento e número
    // (conversa por SMS e presencial), reconhece o governador, fala pelo cartão da função (proteger o
    // governador; não abandona o posto) e, com a capacidade `guards` na ponte, desce do carro e segue o
    // governador a pé. DESLIGADO por padrão; exige LW_GOV_ENABLED e LW_GOV_ESCORT_ENABLED. O seed (`--gov`)
    // só dá número, jeito e temperamento aos seguranças com esta flag ligada.
    LW_GOV_GUARDS_ENABLED: z
      .enum(['true', 'false', '1', '0'])
      .default('false')
      .transform((v) => v === 'true' || v === '1'),
    // Residência oficial do governador (docs/residencia-palacio.md): semeia quatro seguranças de posto
    // fixo (papel gov_staff `seguranca_residencia`, fora da escolta) e liga GET /v1/bridge/residence,
    // que a ponte consulta para saber quem é o governador e quem guarda a casa. DESLIGADO por padrão;
    // exige LW_GOV_ENABLED. Independe da escolta.
    LW_GOV_RESIDENCE_ENABLED: z
      .enum(['true', 'false', '1', '0'])
      .default('false')
      .transform((v) => v === 'true' || v === '1'),
    // Comboio do governador em formação (fase B): viatura da PM à frente (giroflex, sirene muda), SUV da
    // frente, carro oficial e SUV de trás, ocupantes sentados desde o nascimento e um segurança no banco do
    // passageiro do carro oficial. LIGADO por padrão, mas só vale com `convoy` em LW_BRIDGE_CAPABILITIES
    // (ponte que entende position/lights/crew/board_citizen_id); sem ela, a escolta de antes (SUVs atrás).
    LW_GOV_CONVOY_FORMATION_ENABLED: z
      .enum(['true', 'false', '1', '0'])
      .default('true')
      .transform((v) => v === 'true' || v === '1'),
    // Motorista do governador de prontidão (Task F). LIGADO por padrão e só para o staff do governador
    // (motorista e seguranças da escolta), com o governador em exercício pedindo: no serviço e sem tarefa,
    // o staff espera a 300–600 m da última posição do governador; a busca dele materializa logo depois
    // do aceite, escondida o mais perto possível (150–330 m), e promete no máximo LW_GOV_DRIVER_MAX_ETA_S
    // segundos REAIS ("já estou chegando" / "chego em 1 minuto"). Exige LW_GOV_ENABLED.
    LW_GOV_DRIVER_STANDBY_ENABLED: z
      .enum(['true', 'false', '1', '0'])
      .default('true')
      .transform((v) => v === 'true' || v === '1'),
    // Teto do ETA prometido na busca do governador, em segundos reais (o teto duro é 120 s).
    LW_GOV_DRIVER_MAX_ETA_S: z.coerce.number().int().min(10).max(120).default(60),
    // Estado quebrado (roteiro v1, §2 e §10.1 itens 1 a 3). DESLIGADO por padrão; exige LW_GOV_ENABLED.
    // No boot, semeia uma vez o estado inicial (caixa negativo, dívida, atrasados, nota B- negativa) e,
    // a partir da semana seguinte, o tesouro fecha com juros, contas a pagar, atrasos e revisão da nota.
    // O painel ganha "Contas do estado", "Dívida e nota" e a emissão de títulos (debt.issue). Mão única:
    // com a crise semeada, false não a desliga (alerta gov.fiscal_crisis_sticky no boot).
    LW_GOV_FISCAL_CRISIS: z
      .enum(['true', 'false', '1', '0'])
      .default('false')
      .transform((v) => v === 'true' || v === '1'),
    // Prólogo jogável "A Posse" (roteiro v1 §4; capacidade `story` da ponte). DESLIGADO por padrão. Com ele,
    // o personagem que vira governador no primeiro player.loaded entra na cena do estacionamento do
    // tribunal, de terno, com a segurança, e o carro oficial o leva à posse. Quem já era governador quando a
    // flag ligou não refaz (fica como legacy). Exige LW_GOV_ENABLED e `story` em LW_BRIDGE_CAPABILITIES.
    LW_STORY_PROLOGUE_ENABLED: z
      .enum(['true', 'false', '1', '0'])
      .default('false')
      .transform((v) => v === 'true' || v === '1'),
    // Polícia física, Leva 1 (patrulha e abordagem; extensão `patrol`). DESLIGADA por padrão: com ela,
    // N viaturas (pela verba de segurança da semana) patrulham perto de cada jogador online e o
    // admin pode mandar uma abordar um alvo. Exige `patrol` em LW_BRIDGE_CAPABILITIES (sem ela, alerta no boot).
    LW_POLICE_PATROL_ENABLED: z
      .enum(['true', 'false', '1', '0'])
      .default('false')
      .transform((v) => v === 'true' || v === '1'),
    // Regra das viaturas (gravada em police_patrol_rules): floor(verba de segurança da semana /
    // custo de referência por viatura), presa entre o mínimo e o máximo; raio da rota em volta do jogador.
    LW_POLICE_PATROL_CENTS_PER_CAR: z.coerce.number().int().min(1).max(1_000_000_000_000).default(300_000),
    LW_POLICE_PATROL_MIN_CARS: z.coerce.number().int().min(0).max(6).default(1),
    LW_POLICE_PATROL_MAX_CARS: z.coerce.number().int().min(0).max(6).default(2),
    LW_POLICE_PATROL_RADIUS_M: z.coerce.number().int().min(80).max(400).default(250),
    // Idade máxima (s reais) do último player.position para o jogador contar como online.
    LW_POLICE_PATROL_PLAYER_FRESH_S: z.coerce.number().int().min(10).max(3600).default(90),
    // Voz no jogo (capacidade `voice`): o NPC fala com áudio (Piper, voz fixa por NPC; Kokoro pré-gerado
    // para vozes femininas e falas de roteiro) e o jogador fala no microfone (whisper-server -> texto no
    // mesmo pipeline do /falar). DESLIGADO por padrão; exige `voice` em LW_BRIDGE_CAPABILITIES (e
    // `talk` para a conversa). Caminhos só por env: nenhum binário ou modelo vai para o repositório.
    LW_VOICE_ENABLED: z
      .enum(['true', 'false', '1', '0'])
      .default('false')
      .transform((v) => v === 'true' || v === '1'),
    // piper.exe (ex.: D:/LivingWorld/tts/piper/piper.exe) e a pasta das vozes (.onnx + .onnx.json).
    LW_VOICE_PIPER_EXE: z.string().min(1).optional(),
    LW_VOICE_PIPER_VOICES_DIR: z.string().min(1).optional(),
    // Vozes Piper usadas (nome do arquivo sem .onnx), separadas por vírgula.
    LW_VOICE_PIPER_VOICES: z
      .string()
      .default('pt_BR-faber-medium-v1,pt_BR-cadu-medium-v1')
      .transform((v) => v.split(',').map((x) => x.trim()).filter((x) => x !== '')),
    // Processos Piper vivos ao mesmo tempo (um por variação de voz; os menos usados fecham).
    // 8: as 4 variações do Faber e as 3 do Cadu, aquecidas no boot, cabem sem fechar nenhuma (revisão do PR 118).
    LW_VOICE_PIPER_MAX_PROCS: z.coerce.number().int().min(1).max(12).default(8),
    // Cache em disco (hash de voz + texto) e a pasta das falas pré-geradas (Kokoro, voice-pregen).
    LW_VOICE_CACHE_DIR: z.string().min(1).default('.voice-cache'),
    LW_VOICE_PREGEN_DIR: z.string().min(1).default('.voice-pregen'),
    // Limite do cache (limpo no boot e a cada 6 h): tamanho total e dias sem uso.
    LW_VOICE_CACHE_MAX_MB: z.coerce.number().int().min(16).max(65_536).default(1024),
    LW_VOICE_CACHE_MAX_DAYS: z.coerce.number().int().min(1).max(3650).default(30),
    // whisper-server (whisper.cpp) para o microfone: POST {url}/inference.
    LW_VOICE_WHISPER_URL: urlWithProtocol(['http:', 'https:']).default('http://127.0.0.1:4200'),
    LW_VOICE_WHISPER_TIMEOUT_MS: z.coerce.number().int().min(1000).max(60_000).default(15_000),
    // Kokoro (Dora, Alex, Santa): comando com {voice}, {text_file} e {out}. O lote (npm run voice:pregen)
    // e o motor na hora, em segundo plano (a legenda sai antes, o áudio 2 a 4 s depois).
    LW_VOICE_KOKORO_CMD: z.string().min(1).optional(),
    // Kokoro persistente (tools/kokoro/kokoro.mjs --serve): o modelo carregado e aquecido no boot, uma
    // linha JSON por fala. É o da hora (revisão do PR 118, B5); sem ele, a hora usa o LW_VOICE_KOKORO_CMD
    // (um processo por fala, que recarrega o modelo e passa do prazo da ponte).
    LW_VOICE_KOKORO_WORKER: z.string().min(1).optional(),
    // Fala de espera (VOZ-02, DESLIGADA por padrão; exige LW_VOICE_ENABLED, `voice` e `talk` na ponte e o
    // parser LLM): a mensagem do jogador a um NPC com nome, cara a cara, recebe na hora uma frase curta
    // (2 a 4 s) na voz do NPC, com o áudio já pré-gerado (npm run voice:pregen -- --fillers), e a resposta
    // da IA vem depois. Sem o áudio pronto, a frase é pulada, nunca esperada.
    LW_VOICE_FILLER_ENABLED: z
      .enum(['true', 'false', '1', '0'])
      .default('false')
      .transform((v) => v === 'true' || v === '1'),
    // Silêncio (s) que encerra a conversa: a mensagem seguinte é primeiro contato (cumprimento) de novo.
    LW_VOICE_FILLER_CONVERSATION_GAP_S: z.coerce.number().int().min(30).max(86_400).default(300),
    // Prazo (ms) para a ponte começar a falar a frase de espera; passou disso, ela é descartada (o comando
    // vence, a resposta da IA segue).
    LW_VOICE_FILLER_DEADLINE_MS: z.coerce.number().int().min(1000).max(15_000).default(5000),
    // Versão do contrato da ponte instalada (docs/CONTRACT.md). O motor só emite comandos de uma
    // versão que a ponte entende: o painel do governo (gov.panel) exige 0.5 (ADR 0011 §5.1).
    LW_BRIDGE_CONTRACT_VERSION: z
      .string()
      .regex(/^\d{1,3}\.\d{1,3}$/, 'LW_BRIDGE_CONTRACT_VERSION: <maior>.<menor>, ex.: 0.5')
      .default('0.2'),
    // Extensões ADITIVAS da ponte, por nome (não são versões do contrato: a numeração v0.x segue só os
    // marcos do contrato). `rush` = a ponte entende driving_style "rush" (docs/CONTRACT.md, extensões).
    // `escort` = npc.escort_follow (escolta do governador); `patrol` = npc.patrol e npc.stop_target
    // (polícia física); `talk` = conversa presencial (npc.say); `ambient_talk` = fala de roteiro de pedestre ambiente (POST /v1/bridge/ambient-talk). Vazio = nenhuma; ponte antiga recusaria o
    // estilo com invalid_driving_style.
    LW_BRIDGE_CAPABILITIES: z
      .string()
      .default('')
      .transform((v) => v.split(',').map((x) => x.trim()).filter((x) => x !== '')),
    LW_LOG_LEVEL: z.enum(LOG_LEVELS).default('info'),
  });

// zod 4 recusa .pick() num objeto com refinamento: as CLIs recortam configFields.
export const configSchema = configFields.refine(
  (c) => c.LW_ADMIN_TOKEN === undefined || c.LW_ADMIN_TOKEN !== c.LW_BRIDGE_TOKEN,
  { path: ['LW_ADMIN_TOKEN'], message: 'LW_ADMIN_TOKEN tem de ser diferente de LW_BRIDGE_TOKEN' },
);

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
