import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts'],
    // better-sqlite3 é um módulo nativo: cada arquivo de teste roda em um processo próprio.
    pool: 'forks',
  },
});
