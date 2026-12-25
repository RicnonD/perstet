import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { startExecution } from '../src/core/run.js';
import { openDatabase, type SqliteDatabase } from '../src/store/database.js';
import { createSqliteStore } from '../src/store/sqlite-store.js';
import type { CrashChildConfig } from './chaos/crash-child.js';
import { readEvidence, readJournal } from './chaos/evidence.js';
import { createPedido } from './chaos/pedido.js';
import { ChildProcesses } from './chaos/processes.js';
import { verify } from './chaos/verify.js';
import { type CompiledTests, compileTests } from './support/compile.js';
import { readHistory } from './support/history.js';

const NOW = 1_000_000;
const LEASE_MS = 30_000;
const input = { id: 'p1', valor: 5 };
/** Um filho que se mata sai assim. No Windows não há sinais, e o código 1 é o mesmo de um erro comum. */
const KILLED = process.platform === 'win32' ? { code: 1, signal: null } : { code: null, signal: 'SIGKILL' };

let compiled: CompiledTests;
let directory: string;
let children: ChildProcesses;
const connections: SqliteDatabase[] = [];

beforeAll(() => {
  compiled = compileTests();
  directory = mkdtempSync(join(tmpdir(), 'dee-crash-'));
  children = new ChildProcesses();
});

afterAll(async () => {
  await children?.killAll();
  for (const connection of connections) connection.close();
  if (directory !== undefined) rmSync(directory, { recursive: true, maxRetries: 10, retryDelay: 100 });
  compiled?.remove();
});

/** Roda o workflow em um processo próprio, com o relógio parado em `now`. */
async function runChild(name: string, config: Omit<CrashChildConfig, 'journalPath' | 'leaseMs'>) {
  const journalPath = join(directory, `${name}.ndjson`);
  const child = children.start(compiled.pathOf('tests/chaos/crash-child.ts'), {
    ...config,
    journalPath,
    leaseMs: LEASE_MS,
  } satisfies CrashChildConfig);
  const exit = await child.exited;
  const journal = readJournal(journalPath);
  const effects = journal.flatMap((entry) => (entry.type === 'effect' ? [entry.stepKey] : []));
  return { exit, journal, effects };
}

describe.concurrent('um processo morre em um ponto exato, e outro retoma', () => {
  const started = ['WORKFLOW_STARTED', 'ATTEMPT_STARTED'];
  const reservar = ['STEP_STARTED reservar', 'STEP_COMPLETED reservar'];
  const cobrar = ['STEP_STARTED cobrar', 'STEP_COMPLETED cobrar'];
  const enviar = ['STEP_STARTED enviar', 'STEP_COMPLETED enviar'];

  it.each([
    {
      name: 'antes de registrar o início do passo',
      crashAt: 'before STEP_STARTED cobrar',
      history: [...started, ...reservar],
      effects: ['reservar'],
      resumed: ['cobrar', 'enviar'],
    },
    {
      name: 'depois de registrar o início e antes do efeito',
      crashAt: 'after STEP_STARTED cobrar',
      history: [...started, ...reservar, 'STEP_STARTED cobrar'],
      effects: ['reservar'],
      resumed: ['cobrar', 'enviar'],
    },
    {
      name: 'entre o efeito e o STEP_COMPLETED: o efeito se repete',
      crashAt: 'effect cobrar',
      history: [...started, ...reservar, 'STEP_STARTED cobrar'],
      effects: ['reservar', 'cobrar'],
      resumed: ['cobrar', 'enviar'],
    },
    {
      name: 'dentro da transação do STEP_COMPLETED, antes do commit: o efeito se repete',
      crashAt: 'inside STEP_COMPLETED cobrar',
      history: [...started, ...reservar, 'STEP_STARTED cobrar'],
      effects: ['reservar', 'cobrar'],
      resumed: ['cobrar', 'enviar'],
    },
    {
      name: 'logo depois do STEP_COMPLETED: o efeito não se repete',
      crashAt: 'after STEP_COMPLETED cobrar',
      history: [...started, ...reservar, ...cobrar],
      effects: ['reservar', 'cobrar'],
      resumed: ['enviar'],
    },
    {
      name: 'depois do último passo e antes do WORKFLOW_COMPLETED: nenhum efeito se repete',
      crashAt: 'before WORKFLOW_COMPLETED',
      history: [...started, ...reservar, ...cobrar, ...enviar],
      effects: ['reservar', 'cobrar', 'enviar'],
      resumed: [],
    },
    {
      name: 'dentro da transação do WORKFLOW_COMPLETED, antes do commit: a execução não fica pela metade',
      crashAt: 'inside WORKFLOW_COMPLETED',
      history: [...started, ...reservar, ...cobrar, ...enviar],
      effects: ['reservar', 'cobrar', 'enviar'],
      resumed: [],
    },
  ])('$name', async ({ crashAt, history, effects, resumed }) => {
    const name = crashAt.replaceAll(' ', '-');
    const databasePath = join(directory, `${name}.db`);
    const db = openDatabase(databasePath);
    connections.push(db);
    const store = createSqliteStore(db, { now: () => NOW });
    startExecution(store, createPedido(() => {}), input, { executionId: input.id });

    const first = await runChild(`${name}-1`, { databasePath, now: NOW, crashAt });

    expect(first.exit).toMatchObject(KILLED);
    expect(first.journal.at(-1)).toEqual({ type: 'crash', point: crashAt });
    expect(first.effects).toEqual(effects);
    expect(readHistory(store, input.id)).toEqual(history);

    const early = createSqliteStore(db, { now: () => NOW + LEASE_MS - 1 });
    expect(early.acquire({ workflows: [{ name: 'pedido', version: 1 }], leaseMs: LEASE_MS, maxAttempts: 10 })).toBeUndefined();

    const second = await runChild(`${name}-2`, { databasePath, now: NOW + LEASE_MS });

    expect(second.exit).toEqual({ code: 0, signal: null, stderr: '' });
    expect(second.effects).toEqual(resumed);
    const verdict = verify(readEvidence(db, [input], [...first.journal, ...second.journal]));
    expect(verdict.violations).toEqual([]);
    expect(verdict.stats).toMatchObject({
      executions: 1,
      completedSteps: 3,
      effects: effects.length + resumed.length,
      expiredLeases: 1,
    });
  });
});

describe('processos filhos', () => {
  it('um erro inesperado no filho não se confunde com uma queda provocada', async () => {
    const child = children.start(compiled.pathOf('tests/chaos/crash-child.ts'), { databasePath: directory });

    await expect(child.exited).resolves.toMatchObject({ code: 70, stderr: expect.stringContaining('Error') });
  });

  it('killAll encerra os filhos e espera cada um sair', async () => {
    const group = new ChildProcesses();
    const child = group.start(compiled.pathOf('tests/support/idle-child.ts'), {});

    await group.killAll();

    expect(child.process.signalCode).toBe('SIGKILL');
  });

  it('se o pai morre sem avisar, os filhos saem sozinhos', async () => {
    const parent = children.start(compiled.pathOf('tests/support/parent-child.ts'), {
      childPath: compiled.pathOf('tests/support/idle-child.ts'),
    });
    const orphanPid = await new Promise<number>((resolve) => parent.process.once('message', resolve as () => void));
    expect(isAlive(orphanPid)).toBe(true);

    parent.process.kill('SIGKILL');

    await vi.waitFor(() => expect(isAlive(orphanPid)).toBe(false), { timeout: 5_000 });
  });
});

function isAlive(pid: number): boolean {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
}
