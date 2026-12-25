import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';

const sourceDirectory = join(import.meta.dirname, '../src');

function sourcesOf(directory: string): string[] {
  const root = join(sourceDirectory, directory);
  const files = readdirSync(root, { recursive: true, encoding: 'utf8' }).filter((file) => file.endsWith('.ts'));
  return files.map((file) => readFileSync(join(root, file), 'utf8'));
}

function importsOf(directory: string): string[] {
  return sourcesOf(directory).flatMap((source) =>
    [...source.matchAll(/(?:from|import|import\()\s*['"]([^'"]+)['"]/g)].map((match) => match[1] ?? ''),
  );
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

it('src/store não conhece a CLI', () => {
  const imports = importsOf('store');

  expect(imports).toContain('better-sqlite3');
  expect(imports.filter((specifier) => !/^(\.\/|\.\.\/(core|worker)\/|node:|better-sqlite3$)/.test(specifier))).toEqual([]);
});

it('src/cli chega ao banco só por src/store, nunca pelo driver', () => {
  const imports = importsOf('cli');

  expect(imports).toContain('../store/sqlite-reader.js');
  expect(imports.filter((specifier) => !/^(\.\/|\.\.\/(core|store|worker)\/|node:)/.test(specifier))).toEqual([]);
});

it('src/cli não monta SQL: quem lê e altera as tabelas é o armazenamento', () => {
  const calls = sourcesOf('cli').flatMap((source) => source.match(/\.(?:prepare|exec|pragma|transaction)\(/g) ?? []);

  expect(calls).toEqual([]);
});
