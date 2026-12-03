/** URL do Redis do docker-compose (pode ser sobrescrita por LW_TEST_REDIS_URL). */
export const BASE_REDIS_URL = process.env.LW_TEST_REDIS_URL ?? 'redis://127.0.0.1:56379/0';
