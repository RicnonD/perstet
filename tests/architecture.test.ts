import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';

const sourceDirectory = join(import.meta.dirname, '../src');

function importsOf(directory: string): string[] {
  const root = join(sourceDirectory, directory);
  const files = readdirSync(root, { recursive: true, encoding: 'utf8' }).filter((file) => file.endsWith('.ts'));
  return files.flatMap((file) => {
    const source = readFileSync(join(root, file), 'utf8');
    return [...source.matchAll(/(?:from|import|import\()\s*['"]([^'"]+)['"]/g)].map((match) => match[1] ?? '');
  });
}

it('src/core só importa a si mesmo e módulos do Node, nunca o driver nem o armazenamento', () => {
  const imports = importsOf('core');

  expect(imports).toContain('./errors.js');
  expect(imports.filter((specifier) => !/^(\.\/|node:)/.test(specifier))).toEqual([]);
});

it('src/worker só importa a si mesmo, o núcleo e módulos do Node, nunca o driver nem o armazenamento', () => {
  const imports = importsOf('worker');

  expect(imports).toContain('../core/run.js');
  expect(imports.filter((specifier) => !/^(\.\/|\.\.\/core\/|node:)/.test(specifier))).toEqual([]);
});
