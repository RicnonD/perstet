import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LeaseLostError, PermanentError } from '../src/core/errors.js';
import { startExecution } from '../src/core/run.js';
import { type Workflow, workflow } from '../src/core/workflow.js';
import { openDatabase, type SqliteDatabase } from '../src/store/database.js';
import { createSqliteStore, type SqliteStore } from '../src/store/sqlite-store.js';
import { createWorker, type Worker, type WorkerOptions } from '../src/worker/worker.js';
import { ManualClock, settle } from './support/clock.js';
import { readHistory } from './support/history.js';

const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const executionId = 'exec-1';

let directory: string;
let connections: SqliteDatabase[];
let clock: ManualClock;
let db: SqliteDatabase;
let store: SqliteStore;
let errors: unknown[];

function open(busyTimeoutMs = 0): SqliteDatabase {
  const connection = openDatabase(join(directory, 'test.db'), { busyTimeoutMs });
  connections.push(connection);
  return connection;
}

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'dee-worker-'));
  connections = [];
  errors = [];
  clock = new ManualClock();
  db = open();
  store = createSqliteStore(db, { now: clock.now });
});

afterEach(() => {
  for (const connection of connections) connection.close();
  rmSync(directory, { recursive: true });
});

function worker(workflows: readonly Workflow<never, unknown>[], options: WorkerOptions = {}, queue = store): Worker {
  return createWorker(queue, workflows, {
    sleep: clock.sleep,
    random: () => 1,
    onError: (error) => errors.push(error),
    ...options,
  });
}

function row(): Record<string, unknown> {
  return db.prepare('SELECT * FROM executions WHERE id = ?').get(executionId) as Record<string, unknown>;
}

/** Passo que só termina quando o teste manda. */
function gate<T>() {
  let release: (value: T) => void = () => {};
  const started = vi.fn();
  const promise = new Promise<T>((resolve) => {
    release = resolve;
  });
  return {
    started,
    release: (value: T) => release(value),
    fn: () => {
      started();
      return promise;
    },
  };
}

describe('runOnce', () => {
  it('avisa que não há trabalho', async () => {
    await expect(worker([]).runOnce()).resolves.toBe('idle');
  });

  it('executa o workflow até o fim e não deixa nenhuma espera pendente', async () => {
    const dobro = workflow('dobro', ({ step }, input: { valor: number }) => step('dobrar', () => input.valor * 2));
    startExecution(store, dobro, { valor: 5 }, { executionId });

    await expect(worker([dobro]).runOnce()).resolves.toBe('completed');

    expect(readHistory(store, executionId)).toEqual([
      'WORKFLOW_STARTED',
      'ATTEMPT_STARTED',
      'STEP_STARTED dobrar',
      'STEP_COMPLETED dobrar',
      'WORKFLOW_COMPLETED',
    ]);
    expect(store.loadExecution(executionId)?.events.at(-1)).toMatchObject({ payload: '10' });
    expect(clock.pending).toBe(0);
    expect(errors).toEqual([]);
  });

  it('recusa dois workflows com o mesmo nome', () => {
    const first = workflow('pedido', async () => 1);
    const second = workflow('pedido', async () => 2);

    expect(() => worker([first, second])).toThrow(/"pedido"/);
  });
});

describe('falhas', () => {
  it('uma falha passageira é repetida com espera crescente até o limite, e então vai para dead-letter', async () => {
    const charge = vi.fn(() => {
      throw new Error('API fora do ar');
    });
    const pedido = workflow('pedido', ({ step }) => step('cobrar', charge));
    startExecution(store, pedido, undefined, { executionId });
    const only = worker([pedido]);

    const delays: number[] = [];
    let outcome = await only.runOnce();
    while (outcome === 'retry-scheduled') {
      const delay = Number(row().next_attempt_at) - clock.now();
      delays.push(delay / SECOND);
      clock.freeze(delay - 1);
      await expect(only.runOnce()).resolves.toBe('idle');
      clock.freeze(1);
      outcome = await only.runOnce();
    }

    expect(outcome).toBe('dead-lettered');
    expect(delays).toEqual([2, 4, 8, 16, 32, 64, 128, 256, 300]);
    expect(charge).toHaveBeenCalledTimes(10);
    expect(row()).toMatchObject({ status: 'DEAD_LETTER', attempts: 10 });
    clock.freeze(60 * MINUTE);
    await expect(only.runOnce()).resolves.toBe('idle');
  });

  it('depois do replay manual, continua do passo que falhou, sem repetir os concluídos', async () => {
    const reserve = vi.fn(() => 'reserva-7');
    let broken = true;
    const pedido = workflow('pedido', async ({ step }) => {
      await step('reservar', reserve);
      return step('cobrar', () => {
        if (broken) throw new PermanentError('chave de API revogada');
        return 'pago';
      });
    });
    startExecution(store, pedido, undefined, { executionId });
    await expect(worker([pedido]).runOnce()).resolves.toBe('dead-lettered');

    broken = false;
    store.requeue(executionId);

    await expect(worker([pedido]).runOnce()).resolves.toBe('completed');
    expect(reserve).toHaveBeenCalledTimes(1);
    expect(row()).toMatchObject({ status: 'COMPLETED', lease_expires_at: null });
  });

  it('um workflow longo sobrevive a mais falhas do que o limite, desde que progrida entre elas', async () => {
    const failed = new Set<string>();
    const keys = ['a', 'b', 'c', 'd'];
    const pedido = workflow('pedido', async ({ step }) => {
      for (const key of keys) {
        await step(key, () => {
          if (failed.has(key)) return;
          failed.add(key);
          throw new Error('falha isolada');
        });
      }
    });
    startExecution(store, pedido, undefined, { executionId });
    const only = worker([pedido], { maxAttempts: 2 });

    for (const _key of keys) {
      await expect(only.runOnce()).resolves.toBe('retry-scheduled');
      clock.freeze(2 * SECOND);
    }
    await expect(only.runOnce()).resolves.toBe('completed');
  });

  it('um retorno não serializável vai direto para dead-letter, sem repetir o efeito', async () => {
    const effect = vi.fn(() => ({ em: new Date(0) }));
    const pedido = workflow('pedido', ({ step }) => step('a', effect));
    startExecution(store, pedido, undefined, { executionId });

    await expect(worker([pedido]).runOnce()).resolves.toBe('dead-lettered');

    expect(effect).toHaveBeenCalledTimes(1);
    expect(store.loadExecution(executionId)?.events.at(-2)).toMatchObject({
      type: 'ATTEMPT_FAILED',
      payload: expect.stringContaining('"name":"SerializationError"'),
    });
  });

  it('um worker com código antigo manda a execução de código novo para dead-letter, e o replay a recupera', async () => {
    const recent = workflow('pedido', async ({ step }) => {
      await step('validar', () => {});
      await step('cobrar', () => {
        throw new Error('API fora do ar');
      });
    });
    const outdated = workflow('pedido', async ({ step }) => {
      await step('cobrar', () => {});
    });
    startExecution(store, recent, undefined, { executionId });
    await worker([recent]).runOnce();
    clock.freeze(2 * SECOND);

    await expect(worker([outdated]).runOnce()).resolves.toBe('dead-lettered');
    expect(store.loadExecution(executionId)?.events.at(-2)).toMatchObject({
      payload: expect.stringContaining('"name":"NonDeterminismError"'),
    });

    store.requeue(executionId);
    const fixed = workflow('pedido', async ({ step }) => {
      await step('validar', () => {});
      await step('cobrar', () => {});
    });
    await expect(worker([fixed]).runOnce()).resolves.toBe('completed');
  });
});

describe('passos longos', () => {
  it('renova o lease enquanto o passo roda, e nenhum outro worker assume', async () => {
    const step = gate<string>();
    const pedido = workflow('pedido', (context) => context.step('lento', step.fn));
    startExecution(store, pedido, undefined, { executionId });
    const running = worker([pedido]).runOnce();
    const other = worker([pedido], {}, createSqliteStore(open(), { now: clock.now }));

    for (let second = 0; second < 9 * 60; second++) {
      await clock.advance(SECOND);
      expect(await other.runOnce()).toBe('idle');
    }
    step.release('pronto');

    await expect(running).resolves.toBe('completed');
    expect(clock.pending).toBe(0);
  });

  it('abandona um passo que não termina, conta como falha e ignora o resultado atrasado', async () => {
    const step = gate<string>();
    const pedido = workflow('pedido', (context) => context.step('preso', step.fn));
    startExecution(store, pedido, undefined, { executionId });
    const running = worker([pedido]).runOnce();

    // Nunca antes do limite, e no máximo uma renovação (10 s) depois.
    await clock.advance(10 * MINUTE);
    expect(readHistory(store, executionId)).not.toContain('ATTEMPT_FAILED');
    await clock.advance(10 * SECOND);

    await expect(running).resolves.toBe('retry-scheduled');
    const history = readHistory(store, executionId);
    expect(history).toEqual(['WORKFLOW_STARTED', 'ATTEMPT_STARTED', 'STEP_STARTED preso', 'ATTEMPT_FAILED']);
    expect(store.loadExecution(executionId)?.events.at(-1)).toMatchObject({
      payload: expect.stringContaining('"name":"StalledExecutionError"'),
    });
    expect(clock.pending).toBe(0);

    step.release('tarde demais');
    await settle();
    expect(readHistory(store, executionId)).toEqual(history);
  });

  it('o limite é por silêncio, não pela duração total da execução', async () => {
    const pedido = workflow('pedido', async ({ step }) => {
      for (const key of ['a', 'b', 'c']) await step(key, () => clock.sleep(9 * MINUTE));
    });
    startExecution(store, pedido, undefined, { executionId });
    const running = worker([pedido]).runOnce();

    await clock.advance(27 * MINUTE);

    await expect(running).resolves.toBe('completed');
  });
});

describe('lease perdido', () => {
  it('um worker travado que volta depois da tomada é rejeitado, sem gastar tentativa nem registrar falha', async () => {
    const steps = [gate<string>(), gate<string>()];
    let calls = 0;
    const pedido = workflow('pedido', ({ step }) => step('cobrar', () => steps[calls++]?.fn() ?? 'extra'));
    startExecution(store, pedido, undefined, { executionId });

    // O event loop deste worker travou: nenhuma renovação dispara.
    const stuck = worker([pedido], { sleep: () => new Promise(() => {}) }).runOnce();
    clock.freeze(30 * SECOND);
    const current = worker([pedido], {}, createSqliteStore(open(), { now: clock.now })).runOnce();
    const before = { row: row(), history: readHistory(store, executionId) };

    steps[0]?.release('do worker atrasado');
    await expect(stuck).resolves.toBe('abandoned');
    expect({ row: row(), history: readHistory(store, executionId) }).toEqual(before);
    expect(errors).toEqual([expect.objectContaining({ name: 'LeaseLostError', executionId })]);

    steps[1]?.release('do dono atual');
    await expect(current).resolves.toBe('completed');
    expect(store.loadExecution(executionId)?.events.at(-1)).toMatchObject({ payload: '"do dono atual"' });
  });

  it('desiste assim que a renovação é recusada, sem esperar o passo terminar', async () => {
    const step = gate<string>();
    const pedido = workflow('pedido', (context) => context.step('lento', step.fn));
    startExecution(store, pedido, undefined, { executionId });
    const running = worker([pedido]).runOnce();

    clock.freeze(30 * SECOND);
    const taken = store.acquire({ workflows: [{ name: 'pedido', version: 1 }], leaseMs: 30 * SECOND, maxAttempts: 10 });
    await clock.advance(0);

    await expect(running).resolves.toBe('abandoned');
    taken?.renew();
    expect(taken?.currentAttempt()).toBe(2);
  });

  it('um conflito no histórico devolve a execução à fila, sem gastar tentativa nem registrar falha', async () => {
    const pedido = workflow('pedido', ({ step }) =>
      step('a', () => {
        // Ocupa a próxima posição por fora do lease, o que o motor nunca faz.
        db.prepare("INSERT INTO events (execution_id, seq, type, created_at) VALUES (?, 4, 'ATTEMPT_FAILED', 0)").run(
          executionId,
        );
      }),
    );
    startExecution(store, pedido, undefined, { executionId });
    const queued = row();

    await expect(worker([pedido]).runOnce()).resolves.toBe('abandoned');

    expect(row()).toEqual({ ...queued, lease_token: 1 });
    expect(readHistory(store, executionId).slice(-2)).toEqual(['STEP_STARTED a', 'ATTEMPT_FAILED']);
    expect(errors).toEqual([expect.objectContaining({ name: 'HistoryConflictError' })]);
  });

  it('um passo que propaga o lease perdido de outra execução falhou de verdade', async () => {
    const pedido = workflow('pedido', ({ step }) =>
      step('a', () => {
        throw new LeaseLostError('outra');
      }),
    );
    startExecution(store, pedido, undefined, { executionId });

    await expect(worker([pedido]).runOnce()).resolves.toBe('retry-scheduled');
  });
});

describe('banco ocupado', () => {
  it('se a gravação não consegue o banco, insiste em devolver a execução e não conta como falha', async () => {
    const holder = open();
    let block = true;
    const pedido = workflow('pedido', ({ step }) =>
      step('a', () => {
        if (block) holder.exec('BEGIN IMMEDIATE');
        block = false;
        return 1;
      }),
    );
    startExecution(store, pedido, undefined, { executionId });
    const queued = row();
    const running = worker([pedido]).runOnce();
    await clock.advance(3 * SECOND);
    holder.exec('COMMIT');
    await clock.advance(SECOND);

    await expect(running).resolves.toBe('abandoned');
    expect(row()).toEqual({ ...queued, lease_token: 1 });
    expect(errors[0]).toMatchObject({ name: 'StoreBusyError' });

    await expect(worker([pedido]).runOnce()).resolves.toBe('completed');
    expect(readHistory(store, executionId)).not.toContain('ATTEMPT_FAILED');
  });

  it('uma renovação que não consegue o banco não interrompe o passo', async () => {
    const holder = open();
    const step = gate<string>();
    const pedido = workflow('pedido', (context) => context.step('lento', step.fn));
    startExecution(store, pedido, undefined, { executionId });
    const running = worker([pedido]).runOnce();
    await settle();

    holder.exec('BEGIN IMMEDIATE');
    await clock.advance(10 * SECOND);
    holder.exec('COMMIT');
    await clock.advance(10 * SECOND);
    step.release('pronto');

    await expect(running).resolves.toBe('completed');
    expect(errors).toEqual([expect.objectContaining({ name: 'StoreBusyError' })]);
  });
});

describe('run', () => {
  let stop: AbortController;

  beforeEach(() => {
    stop = new AbortController();
  });

  it('processa tudo o que está pronto sem esperar e, ocioso, consulta a fila a cada segundo', async () => {
    const done: string[] = [];
    const pedido = workflow('pedido', ({ step }, input: string) => step('a', () => void done.push(input)));
    for (const input of ['1', '2', '3']) startExecution(store, pedido, input);
    const running = worker([pedido]).run(stop.signal);

    await clock.advance(0);
    expect(done).toEqual(['1', '2', '3']);

    startExecution(store, pedido, '4');
    await clock.advance(SECOND - 1);
    expect(done).toHaveLength(3);
    await clock.advance(1);
    expect(done).toHaveLength(4);

    stop.abort();
    await running;
    expect(clock.pending).toBe(0);
  });

  it('ao parar, termina a execução em andamento e não começa outra', async () => {
    const step = gate<string>();
    const pedido = workflow('pedido', (context) => context.step('a', step.fn));
    startExecution(store, pedido, undefined, { executionId });
    startExecution(store, pedido, undefined, { executionId: 'exec-2' });
    const running = worker([pedido]).run(stop.signal);
    await settle();

    stop.abort();
    await clock.advance(MINUTE);
    step.release('pronto');
    await running;

    expect(row()).toMatchObject({ status: 'COMPLETED' });
    expect(readHistory(store, 'exec-2')).toEqual(['WORKFLOW_STARTED']);
  });

  it('atende a um pedido de parada entre duas execuções, mesmo com a fila cheia de passos síncronos', async () => {
    const done: string[] = [];
    const current = stop;
    const pedido = workflow('pedido', ({ step }, input: string) =>
      step('a', () => {
        done.push(input);
        // Como um SIGINT: só chega quando o event loop anda. Promises resolvidas não bastam.
        setImmediate(() => current.abort());
      }),
    );
    for (const input of ['1', '2', '3']) startExecution(store, pedido, input);

    await worker([pedido]).run(stop.signal);

    expect(done).toEqual(['1']);
  });

  it('não roda nada se o sinal já veio cancelado', async () => {
    const pedido = workflow('pedido', async () => {});
    startExecution(store, pedido, undefined, { executionId });
    stop.abort();

    await worker([pedido]).run(stop.signal);

    expect(readHistory(store, executionId)).toEqual(['WORKFLOW_STARTED']);
  });

  it('um erro do banco ao consultar a fila é avisado e não derruba o worker', async () => {
    const pedido = workflow('pedido', async () => {});
    startExecution(store, pedido, undefined, { executionId });
    const holder = open();
    holder.exec('BEGIN IMMEDIATE');
    const running = worker([pedido]).run(stop.signal);
    await clock.advance(0);
    holder.exec('COMMIT');
    expect(errors).toEqual([expect.objectContaining({ code: 'SQLITE_BUSY' })]);

    await clock.advance(SECOND);

    expect(row()).toMatchObject({ status: 'COMPLETED' });
    stop.abort();
    await running;
  });

  it('não repete sem parar uma execução que ele sempre abandona', async () => {
    const effect = vi.fn(() => {
      const next = readHistory(store, executionId).length + 1;
      db.prepare("INSERT INTO events (execution_id, seq, type, created_at) VALUES (?, ?, 'ATTEMPT_FAILED', 0)").run(
        executionId,
        next,
      );
    });
    const pedido = workflow('pedido', ({ step }) => step('a', effect));
    startExecution(store, pedido, undefined, { executionId });
    const running = worker([pedido]).run(stop.signal);

    await clock.advance(3 * SECOND);

    expect(effect).toHaveBeenCalledTimes(4);
    stop.abort();
    await running;
  });

  it('funciona com o relógio e as esperas reais', async () => {
    const realStore = createSqliteStore(open());
    const pedido = workflow('pedido', async ({ step }) => {
      await step('a', () => {});
      stop.abort();
    });
    const running = createWorker(realStore, [pedido], { pollIntervalMs: 1 }).run(stop.signal);
    startExecution(realStore, pedido, undefined, { executionId });

    await running;

    expect(row()).toMatchObject({ status: 'COMPLETED' });
  });
});

it('vários workers dividem a fila sem que nenhum passo rode duas vezes', async () => {
  const effects: string[] = [];
  const pedido = workflow('pedido', async ({ step }, input: string) => {
    for (const key of ['a', 'b']) {
      await step(key, async () => {
        await clock.sleep(SECOND);
        effects.push(`${input} ${key}`);
      });
    }
  });
  const inputs = Array.from({ length: 12 }, (_, index) => `pedido-${index}`);
  for (const input of inputs) startExecution(store, pedido, input);
  const stop = new AbortController();
  const workers = Array.from({ length: 4 }, () =>
    worker([pedido], {}, createSqliteStore(open(), { now: clock.now })).run(stop.signal),
  );

  // Três execuções de 2 s para cada um dos quatro workers.
  await clock.advance(6 * SECOND);

  expect(effects.toSorted()).toEqual(inputs.flatMap((input) => [`${input} a`, `${input} b`]).toSorted());
  expect(db.prepare("SELECT count(*) FROM executions WHERE status = 'COMPLETED'").pluck().get()).toBe(12);
  stop.abort();
  await Promise.all(workers);
  expect(errors).toEqual([]);
});
