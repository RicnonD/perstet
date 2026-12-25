import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runExecution, startExecution } from '../src/core/run.js';
import { openDatabase, type SqliteDatabase } from '../src/store/database.js';
import { openReader } from '../src/store/sqlite-reader.js';
import { createSqliteStore } from '../src/store/sqlite-store.js';
import { createWorker, type RunOutcome } from '../src/worker/worker.js';
import { readMeasured, readTotals, seed } from './bench/database.js';
import { processUntil } from './bench/loop.js';
import { COMMITS_PER_EXECUTION, createWorkload, STEPS } from './bench/workload.js';

let directory: string;
let file: string;
let db: SqliteDatabase;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'dee-bench-'));
  file = join(directory, 'medicao.db');
  db = openDatabase(file);
});

afterEach(() => {
  vi.restoreAllMocks();
  db.close();
  rmSync(directory, { recursive: true });
});

/** Conta os commits que ainda estão no WAL: o último quadro de cada um guarda o tamanho do banco, e os outros, zero. */
function countCommits(): number {
  const wal = readFileSync(`${file}-wal`);
  const frameSize = 24 + wal.readUInt32BE(8);
  const salt = wal.subarray(16, 24);
  let commits = 0;
  for (let offset = 32; offset + frameSize <= wal.length; offset += frameSize) {
    // Depois de um checkpoint, o arquivo ainda guarda quadros antigos, com outro `salt`.
    if (!wal.subarray(offset + 8, offset + 16).equals(salt)) break;
    if (wal.readUInt32BE(offset + 4) !== 0) commits++;
  }
  return commits;
}

describe('workflow medido', () => {
  it('desconta o tempo da função e entrega só o custo do motor em cada passo', async () => {
    let now = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    const store = createSqliteStore(db);
    const slowStore: typeof store = {
      ...store,
      appendEvent(...args) {
        now += 1;
        store.appendEvent(...args);
      },
    };
    const costs: number[] = [];
    const workload = createWorkload(
      async () => {
        now += 20;
      },
      (engineMs) => costs.push(engineMs),
    );

    const output = await runExecution(slowStore, workload, startExecution(store, workload, 5));

    expect(output).toBe(5 + STEPS.length);
    expect(costs).toEqual([2, 2, 2]);
  });

  it('uma execução faz o número de commits usado no relatório', async () => {
    const store = createSqliteStore(db);
    const workload = createWorkload();
    startExecution(store, workload, 1);
    const before = countCommits();

    await createWorker(store, [workload]).runOnce();

    expect(before).toBeGreaterThan(0);
    expect(countCommits() - before).toBe(COMMITS_PER_EXECUTION);
  });
});

describe('bancos preparados', () => {
  it('as cópias são iguais ao que o motor grava, no histórico e na fila', async () => {
    await seed(db, { history: 3, queue: 4 });

    const reader = openReader(file);
    try {
      const executions = reader.listExecutions().map(({ id }) => ({ ...reader.findExecution(id), id }));
      expect(new Set(executions.map(({ id }) => id)).size).toBe(7);
      const withoutId = executions.map((execution) => ({ ...execution, id: '' }));
      const [completed, pending] = [withoutId.slice(0, 3), withoutId.slice(3)];
      expect(completed[0]?.status).toBe('COMPLETED');
      expect(completed[0]?.timeline).toHaveLength(2 + 2 * STEPS.length + 1);
      expect(completed).toEqual(Array.from({ length: 3 }, () => completed[0]));
      expect(pending[0]?.status).toBe('PENDING');
      expect(pending[0]?.timeline).toHaveLength(1);
      expect(pending).toEqual(Array.from({ length: 4 }, () => pending[0]));
    } finally {
      reader.close();
    }
    expect(db.pragma('foreign_key_check')).toEqual([]);
  });

  it('um worker esvazia a fila copiada, e os totais mudam só com o trabalho dele', async () => {
    await seed(db, { history: 2, queue: 4 });
    const before = { executions: 6, completed: 2, completedSteps: 2 * STEPS.length, failedAttempts: 0, leased: 0 };
    expect(readTotals(db)).toEqual(before);

    const { outcomes } = await processUntil(createWorker(createSqliteStore(db), [createWorkload()]), () => false);

    expect(outcomes).toMatchObject({ completed: 4, idle: 1 });
    expect(readTotals(db)).toEqual({ ...before, completed: 6, completedSteps: 6 * STEPS.length });
  });

  it('sem histórico pedido, o banco só tem a fila', async () => {
    await seed(db, { history: 0, queue: 1 });

    expect(readTotals(db)).toMatchObject({ executions: 1, completed: 0 });
  });

  it('conta o lease e a falha que ficaram no banco', () => {
    let now = 1_000;
    const store = createSqliteStore(db, { now: () => now });
    startExecution(store, createWorkload(), 1);
    store.acquire({ workflows: [{ name: 'medicao', version: 1 }], leaseMs: 10, maxAttempts: 10 });
    now += 20;
    store.acquire({ workflows: [{ name: 'medicao', version: 1 }], leaseMs: 10, maxAttempts: 10 });

    expect(readTotals(db)).toMatchObject({ failedAttempts: 1, leased: 1 });
  });
});

it('a janela inclui o começo e exclui o fim', async () => {
  let now = 0;
  const store = createSqliteStore(db, { now: () => now });
  const workload = createWorkload();
  for (now of [999, 1_000, 1_499, 1_500]) await runExecution(store, workload, startExecution(store, workload, now));

  expect(readMeasured(db, { from: 1_000, until: 1_500 })).toEqual({ executions: 2, steps: 2 * STEPS.length });
  expect(readMeasured(db, { from: 5_000, until: 6_000 })).toEqual({ executions: 0, steps: 0 });
});

describe('laço do worker medido', () => {
  /** Devolve um resultado por chamada e lança os que forem erros. */
  function scripted(...results: readonly (RunOutcome | Error)[]) {
    const pending = [...results];
    return {
      async runOnce(): Promise<RunOutcome> {
        const result = pending.shift() ?? 'idle';
        if (result instanceof Error) throw result;
        return result;
      },
    };
  }

  it('para quando o tempo acaba, sem pegar outra execução', async () => {
    let calls = 0;
    const worker = scripted('completed', 'completed', 'completed');

    const { outcomes } = await processUntil(worker, () => calls++ >= 2);

    expect(outcomes).toMatchObject({ completed: 2, idle: 0 });
  });

  it('para quando a fila esvazia, sem esperar o intervalo de consulta', async () => {
    const { outcomes } = await processUntil(scripted('completed', 'idle', 'completed'), () => false);

    expect(outcomes).toMatchObject({ completed: 1, idle: 1 });
  });

  it('conta o banco ocupado ao consultar a fila e segue', async () => {
    const busy = new Database.SqliteError('database is locked', 'SQLITE_BUSY');

    const result = await processUntil(scripted(busy, 'completed', 'idle'), () => false);

    expect(result).toMatchObject({ busyErrors: 1, outcomes: { completed: 1 } });
  });

  it('não esconde outros erros', async () => {
    await expect(processUntil(scripted(new TypeError('defeito')), () => false)).rejects.toThrow('defeito');
  });

  it('cede o event loop entre as execuções, mesmo com passos síncronos', async () => {
    let isOver = false;
    setImmediate(() => {
      isOver = true;
    });

    const { outcomes } = await processUntil({ runOnce: async () => 'completed' }, () => isOver);

    expect(outcomes.completed).toBeGreaterThan(0);
  });
});
