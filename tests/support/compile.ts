import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';

export interface CompiledTests {
  /** Caminho do JavaScript gerado para `source`, dado a partir da raiz do projeto. */
  pathOf(source: string): string;
  remove(): void;
}

/**
 * Gera o JavaScript que os testes rodam como processo (workers, CLI e exemplos) em uma pasta só desta execução. Assim,
 * `npm test` não depende de `dist/` e pode rodar junto com `npm run test:chaos` e com os exemplos.
 *
 * A pasta fica dentro de `node_modules` para que os filhos encontrem o `better-sqlite3`.
 */
export function compileTests(): CompiledTests {
  const typescript = dirname(createRequire(import.meta.url).resolve('typescript/package.json'));
  const projectRoot = join(typescript, '../..');
  const cache = join(projectRoot, 'node_modules/.cache');
  mkdirSync(cache, { recursive: true });
  const directory = mkdtempSync(join(cache, 'dee-'));
  const remove = () => rmSync(directory, { recursive: true, maxRetries: 10, retryDelay: 100 });

  try {
    // Dentro de `node_modules`, o Node não herda o `package.json` do projeto. O nome e o ponto de entrada fazem o
    // `import 'perstet'` dos exemplos chegar ao código desta pasta, e não ao de `dist/`.
    const manifest = { name: 'perstet', type: 'module', exports: './src/index.js' };
    writeFileSync(join(directory, 'package.json'), JSON.stringify(manifest));
    const { status, stdout, stderr, error } = spawnSync(
      process.execPath,
      [join(typescript, 'bin/tsc'), '-p', join(projectRoot, 'tsconfig.chaos.json'), '--outDir', directory],
      { encoding: 'utf8' },
    );
    if (status !== 0) throw new Error(`A compilação dos testes falhou:\n${stdout}${stderr}`, { cause: error });
  } catch (error) {
    remove();
    throw error;
  }
  return { pathOf: (source) => join(directory, source.replace(/\.ts$/, '.js')), remove };
}
