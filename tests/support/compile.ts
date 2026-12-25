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
 * Gera o JavaScript dos processos filhos em uma pasta só desta execução, para que `npm test` e `npm run test:chaos`
 * possam rodar ao mesmo tempo.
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
    // Dentro de `node_modules`, o Node não herda o `"type": "module"` do projeto.
    writeFileSync(join(directory, 'package.json'), '{ "type": "module" }\n');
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
