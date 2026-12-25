import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';

const coreDirectory = join(import.meta.dirname, '../src/core');

it('src/core só importa a si mesmo e módulos do Node, nunca o driver nem o armazenamento', () => {
  const files = readdirSync(coreDirectory, { recursive: true, encoding: 'utf8' }).filter((file) => file.endsWith('.ts'));
  const specifiers = files.flatMap((file) => {
    const source = readFileSync(join(coreDirectory, file), 'utf8');
    return [...source.matchAll(/(?:from|import|import\()\s*['"]([^'"]+)['"]/g)].map((match) => match[1]);
  });

  expect(specifiers).toContain('./errors.js');
  expect(specifiers.filter((specifier) => !/^(\.\/|node:)/.test(specifier ?? ''))).toEqual([]);
});
