import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';

const root = join(import.meta.dirname, '..');
const { scripts } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { scripts: Record<string, string> };

/** Os comandos do npm em blocos de código, com ou sem `> ` na frente, e entre crases no meio do texto. */
function commandsOf(readme: string): string[] {
  const text = readFileSync(join(root, readme), 'utf8');
  return text.match(/(?<=^(?:> )?|`)npm [^`\r\n]+/gm) ?? [];
}

/** Da CLI, vale até o comando, como `inspect`: bancos, IDs e valores mudam com o idioma, menos os dos exemplos. */
function withoutTranslatedNames(command: string): string {
  if (!command.startsWith('npm run cli ') || command.includes(' examples/')) return command;
  return command.split(' ').slice(0, 5).join(' ');
}

it.each(['README.md', 'README.pt-BR.md'])('%s só cita scripts que existem no package.json', (readme) => {
  const cited = commandsOf(readme).flatMap((command) => /^npm run ([\w:-]+)/.exec(command)?.[1] ?? []);

  expect(cited).toContain('example:queda');
  expect(cited.filter((script) => !Object.hasOwn(scripts, script))).toEqual([]);
});

it('os READMEs em inglês e em português citam os mesmos comandos', () => {
  const unique = (readme: string) => [...new Set(commandsOf(readme).map(withoutTranslatedNames))].sort();

  expect(unique('README.md')).toEqual(unique('README.pt-BR.md'));
});
