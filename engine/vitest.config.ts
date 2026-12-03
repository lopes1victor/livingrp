import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    environment: 'node',
    // Cada arquivo de teste cria e destrói seu próprio banco no Postgres do docker-compose.
    // Folgas largas: com ~45 arquivos em paralelo contra o mesmo Postgres (Docker no Windows), um
    // DROP DATABASE ou um mundo do MVP (coortes + gerador) leva dezenas de segundos; com 30/60 s a
    // suíte falhava por timeout até no main (#45), sem asserção quebrada.
    testTimeout: 120_000,
    hookTimeout: 300_000,
  },
});
