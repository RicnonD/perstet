import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startExecution } from '../src/core/run.js';
import { openDatabase, type SqliteDatabase } from '../src/store/database.js';
import { createSqliteStore } from '../src/store/sqlite-store.js';
import type { ChaosChildConfig } from './chaos/chaos-child.js';
import { readEvidence, readJournal } from './chaos/evidence.js';
import { createPedido, type PedidoInput, STEPS } from './chaos/pedido.js';
import { ChildProcesses } from './chaos/processes.js';
import { verify } from './chaos/verify.js';
import { type CompiledTests, compileTests } from './support/compile.js';

let compiled: CompiledTests;
let directory: string;
let children: ChildProcesses;
const connections: SqliteDatabase[] = [];

beforeAll(() => {
  compiled = compileTests();
  directory = mkdtempSync(join(tmpdir(), 'dee-cli-process-'));
  children = new ChildProcesses();
});

afterAll(async () => {
  await children?.killAll();
  for (const connection of connections) connection.close();
  if (directory !== undefined) rmSync(directory, { recursive: true, maxRetries: 10, retryDelay: 100 });
  compiled?.remove();
});

/** Roda a CLI como processo, do jeito que o `bin` do pacote faz. */
function perstet(...args: string[]) {
  const { status, stdout, stderr } = spawnSync(process.execPath, [compiled.pathOf('src/cli/main.ts'), ...args], {
    encoding: 'utf8',
  });
  return { status, stdout, stderr };
}

function openStore(path: string) {
  const db = openDatabase(path);
  connections.push(db);
  return { db, store: createSqliteStore(db) };
}

describe('a CLI como processo', () => {
  it('imprime o resultado na saída padrão e termina com o código 0', () => {
    const path = join(directory, 'simples.db');
    startExecution(openStore(path).store, createPedido(() => {}), { id: 'p1', valor: 5 }, { executionId: 'p1' });

    const result = perstet('inspect', path, 'p1');

    expect(result).toMatchObject({ status: 0, stderr: '' });
    expect(result.stdout).toMatch(/^Execução p1\n/);
  });

  it.each([
    ['1 quando o pedido falha', ['dlq', 'nao-existe.db'], 1],
    ['2 quando o comando está errado', ['apagar'], 2],
  ])('termina com o código %s e só escreve na saída de erro', (_name, args, status) => {
    expect(perstet(...args)).toEqual({ status, stdout: '', stderr: expect.stringMatching(/^Erro: /) });
  });
});

// No Windows, o npm escapa os argumentos conforme o primeiro comando do script. Se ele for um `.cmd`, como o `tsc`, escapa
// uma vez a mais, e o `node` que vem depois recebe `^{\^ok\^:true^}` no lugar de `{"ok":true}`.
it('`npm run cli` começa pelo node, para que aspas e espaços cheguem intactos no Windows', () => {
  const { scripts } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
    scripts: Record<string, string>;
  };
  expect(scripts['cli']).toMatch(/^node .+ && node dist\/src\/cli\/main\.js$/);
});

it('purge com workers gravando não repete nem perde nenhum passo, e termina com todos os históricos apagados', async () => {
  const path = join(directory, 'limpeza.db');
  const { db, store } = openStore(path);
  const ids: string[] = [];
  const start = (id: string, esperas?: PedidoInput['esperas']) => {
    ids.push(id);
    startExecution(store, createPedido(() => {}), { id, valor: 5, ...(esperas && { esperas }) }, { executionId: id });
  };
  const journals = [1, 2, 3].map((worker) => join(directory, `limpeza-${worker}.ndjson`));
  const workers = journals.map((journalPath, index) =>
    children.start(compiled.pathOf('tests/chaos/chaos-child.ts'), {
      databasePath: path,
      journalPath,
      seed: `limpeza/${index}`,
      versions: [1],
      leaseMs: 30_000,
      maxPauseMs: 3,
      stallRate: 0,
      failureRate: 0,
    } satisfies ChaosChildConfig),
  );
  const count = (where: string) => db.prepare(`SELECT count(*) FROM executions WHERE ${where}`).pluck().get() as number;
  const purge = () => {
    const result = perstet('purge', path, '0', '--confirm');
    expect(result).toMatchObject({ status: 0, stderr: '' });
    return Number(/O histórico de (\d+) execuç/.exec(result.stdout)?.[1] ?? 0);
  };

  // Só conta a limpeza que apagou algo e terminou com os workers ainda ocupados. Cada rodada cria mais trabalho que a
  // anterior, para que isso aconteça em qualquer máquina. Metade dos pedidos ainda passa por duas esperas.
  const purges: number[] = [];
  for (let round = 1, disputed = 0; disputed < 5; round++) {
    for (let order = 1; order <= 10 * round; order++) {
      start(`p${round}-${order}`, order % 2 === 0 ? { separacaoMs: 50, prazoMs: 50 } : undefined);
    }
    const purged = purge();
    purges.push(purged);
    if (purged > 0 && count("status = 'PENDING'") > 0) disputed++;
  }
  while (count("status = 'COMPLETED'") < ids.length) await sleep(20);
  await sleep(1);
  purges.push(purge());

  expect(workers.map((worker) => worker.process.exitCode)).toEqual([null, null, null]);
  await children.killAll();
  // Cada execução foi contada por uma limpeza só.
  expect(purges.reduce((total, purged) => total + purged)).toBe(ids.length);
  expect(count('purged_at IS NOT NULL')).toBe(ids.length);
  const { corruption } = readEvidence(db, [], []);
  expect({ corruption, events: db.prepare('SELECT count(*) FROM events').pluck().get() }).toEqual({ corruption: [], events: 0 });

  const journal = journals.flatMap(readJournal);
  expect(journal.filter((entry) => entry.type === 'warning' || entry.type === 'failed')).toEqual([]);
  const effects = journal.flatMap((entry) => (entry.type === 'effect' ? [`${entry.executionId} ${entry.stepKey}`] : []));
  expect(effects.sort()).toEqual(ids.flatMap((id) => STEPS[1].map((step) => `${id} ${step}`)).sort());
});

it('consultas e replay com workers gravando não falham nem atrapalham os workers', async () => {
  const path = join(directory, 'ativo.db');
  const { db, store } = openStore(path);
  const pedido = createPedido(() => {});
  const inputs: { id: string; valor: number }[] = [];
  const start = (id: string) => {
    inputs.push({ id, valor: inputs.length });
    startExecution(store, pedido, inputs.at(-1) as (typeof inputs)[number], { executionId: id });
  };
  start('devolvida');
  store
    .acquire({ workflows: [{ name: 'pedido', version: 1 }], leaseMs: 60_000, maxAttempts: 10 })
    ?.deadLetter({ name: 'Error', message: 'motivo original' });

  const journals = [1, 2, 3].map((worker) => join(directory, `ativo-${worker}.ndjson`));
  const workers = journals.map((journalPath, index) =>
    children.start(compiled.pathOf('tests/chaos/chaos-child.ts'), {
      databasePath: path,
      journalPath,
      seed: `ativo/${index}`,
      versions: [1],
      leaseMs: 30_000,
      maxPauseMs: 3,
      stallRate: 0,
      failureRate: 0,
    } satisfies ChaosChildConfig),
  );
  const completed = () => Number(/(\d+) COMPLETED/.exec(perstet('inspect', path).stdout)?.[1] ?? 0);

  // Sempre há trabalho novo enquanto as consultas rodam, então elas de fato disputam o banco com os workers.
  for (let round = 1; completed() < 30; round++) {
    for (let order = 1; order <= 10; order++) start(`p${round}-${order}`);
    expect(perstet('dlq', path)).toMatchObject({ status: 0, stderr: '', stdout: expect.stringContaining('motivo original') });
    expect(perstet('inspect', path, `p${round}-1`)).toMatchObject({ status: 0, stderr: '' });
  }
  expect(perstet('replay', path, 'devolvida')).toMatchObject({ status: 0, stderr: '' });
  while (completed() < inputs.length) await sleep(20);

  expect(perstet('dlq', path).stdout).toBe('Nenhuma execução em DEAD_LETTER.\n');
  expect(workers.map((worker) => worker.process.exitCode)).toEqual([null, null, null]);
  await children.killAll();
  const journal = journals.flatMap(readJournal);
  expect(journal.filter((entry) => entry.type === 'warning')).toEqual([]);
  // O verificador não conhece a dead-letter. Que a execução devolvida terminou, a contagem acima já mostrou.
  const evidence = readEvidence(db, inputs.slice(1), journal);
  const verdict = verify({
    ...evidence,
    executions: evidence.executions.filter(({ id }) => id !== 'devolvida'),
    journal: journal.filter((entry) => !('executionId' in entry && entry.executionId === 'devolvida')),
  });
  expect(verdict.violations).toEqual([]);
  expect(verdict.stats).toMatchObject({ executions: inputs.length - 1, expiredLeases: 0, repeatedSteps: 0 });
});
