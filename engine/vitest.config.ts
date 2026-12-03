import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    environment: 'node',
    // Cada arquivo de teste cria e destrói seu próprio banco no Postgres do docker-compose.
    testTimeout: 30_000,
    hookTimeout: 60_000,
  },
});
