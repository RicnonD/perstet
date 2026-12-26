import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts'],
    // better-sqlite3 é um módulo nativo: cada arquivo de teste roda em um processo próprio.
    pool: 'forks',
    // Vários testes compilam o projeto ou iniciam processos. Com o computador ocupado, os limites padrão, de 5 s por teste
    // e 10 s por hook, vencem sem que haja defeito.
    testTimeout: 60_000,
    hookTimeout: 60_000,
  },
});
