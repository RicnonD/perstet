import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runExecution, startExecution } from '../src/core/run.js';
import { sendSignal } from '../src/core/signal.js';
import { type Workflow, type WorkflowContext, workflow } from '../src/core/workflow.js';
import { openDatabase, type SqliteDatabase } from '../src/store/database.js';
import { createSqliteStore, type SqliteStore } from '../src/store/sqlite-store.js';
import { createWorker, type Worker, type WorkerOptions } from '../src/worker/worker.js';
import { ManualClock, settle } from './support/clock.js';
import { readHistory } from './support/history.js';

const SECOND = 1_000;
const DAY = 24 * 60 * 60 * SECOND;
const executionId = 'exec-1';

let directory: string;
let connections: SqliteDatabase[];
let clock: ManualClock;
let db: SqliteDatabase;
let store: SqliteStore;
let errors: unknown[];

function open(): SqliteDatabase {
  const connection = openDatabase(join(directory, 'test.db'), { busyTimeoutMs: 0 });
  connections.push(connection);
  return connection;
}

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'dee-worker-wait-'));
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

function worker(workflows: readonly Workflow<never, unknown>[], options: WorkerOptions = {}): Worker {
  return createWorker(store, workflows, {
    sleep: clock.sleep,
    random: () => 1,
    onError: (error) => errors.push(error),
    ...options,
  });
}

function start<Output>(body: (context: WorkflowContext) => Promise<Output>): Workflow<undefined, Output> {
  const pedido: Workflow<undefined, Output> = workflow('pedido', body);
  startExecution(store, pedido, undefined, { executionId });
  return pedido;
}

const history = (id = executionId) => readHistory(store, id);
const row = () =>
  db.prepare('SELECT * FROM executions WHERE id = ?').get(executionId) as Record<string, unknown>;

describe('durante a espera', () => {
  it('a execução não tem lease nem tentativa gasta, e o worker fica livre para outra', async () => {
    const pedido = start(async ({ sleep }) => {
      await sleep('pausa', 3 * DAY);
      return 'pronto';
    });
    const rapido = workflow('rapido', async () => 'ok');
    const only = worker([pedido, rapido]);

    await expect(only.runOnce()).resolves.toBe('suspended');

    expect(row()).toMatchObject({
      status: 'PENDING',
      wait_key: 'pausa',
      attempts: 0,
      lease_expires_at: null,
      next_attempt_at: clock.now() + 3 * DAY,
    });
    expect(history()).toEqual(['WORKFLOW_STARTED', 'ATTEMPT_STARTED', 'WAIT_STARTED pausa', 'ATTEMPT_SUSPENDED']);
    expect(clock.pending).toBe(0);
    startExecution(store, rapido, undefined, { executionId: 'outra' });
    await expect(only.runOnce()).resolves.toBe('completed');
    await expect(only.runOnce()).resolves.toBe('idle');
    expect(errors).toEqual([]);
  });

  it('nem o prazo do lease nem o limite de silêncio acordam a execução antes da hora', async () => {
    const pedido = start(({ sleep }) => sleep('pausa', 3 * DAY));
    const only = worker([pedido]);
    await only.runOnce();

    clock.freeze(3 * DAY - 1);
    await expect(only.runOnce()).resolves.toBe('idle');
    clock.freeze(1);
    await expect(only.runOnce()).resolves.toBe('completed');

    expect(history().slice(4)).toEqual(['ATTEMPT_STARTED', 'WAIT_COMPLETED pausa', 'WORKFLOW_COMPLETED']);
    expect(history()).not.toContain('ATTEMPT_FAILED');
  });

  it('várias esperas não esgotam as tentativas, e as falhas anteriores a uma espera são esquecidas', async () => {
    let failures = 1;
    const pedido = start(async ({ step, sleep }) => {
      for (const key of ['a', 'b', 'c']) await sleep(key, SECOND);
      await step('instável', () => {
        if (failures-- > 0) throw new Error('falha isolada');
      });
      await sleep('d', SECOND);
    });
    const only = worker([pedido], { maxAttempts: 2 });

    for (const _key of ['a', 'b', 'c']) {
      await expect(only.runOnce()).resolves.toBe('suspended');
      expect(row()).toMatchObject({ attempts: 0 });
      clock.freeze(SECOND);
    }
    await expect(only.runOnce()).resolves.toBe('retry-scheduled');
    clock.freeze(2 * SECOND);
    await expect(only.runOnce()).resolves.toBe('suspended');
    expect(row()).toMatchObject({ attempts: 0 });
    clock.freeze(SECOND);
    await expect(only.runOnce()).resolves.toBe('completed');
  });

  it('código que falha sempre depois da espera chega ao limite, sem esperar de novo', async () => {
    const pedido = start(async ({ step, sleep }) => {
      await sleep('pausa', DAY);
      await step('quebrado', () => {
        throw new Error('sempre');
      });
    });
    const only = worker([pedido], { maxAttempts: 2 });
    await only.runOnce();
    clock.freeze(DAY);

    await expect(only.runOnce()).resolves.toBe('retry-scheduled');
    clock.freeze(2 * SECOND);
    await expect(only.runOnce()).resolves.toBe('dead-lettered');

    expect(history().filter((event) => event.startsWith('WAIT_'))).toEqual(['WAIT_STARTED pausa', 'WAIT_COMPLETED pausa']);
  });

  it('um worker em run() acorda cada execução na sua hora e reage a um sinal na consulta seguinte', async () => {
    const woke: [string, number][] = [];
    const pedido = workflow('pedido', async ({ sleep, waitForSignal }, days: number) => {
      if (days > 0) await sleep('pausa', days * DAY);
      else await waitForSignal('aprovacao');
      woke.push([`${days}`, clock.now()]);
    });
    const startedAt = clock.now();
    for (const days of [2, 0, 1]) startExecution(store, pedido, days, { executionId: `espera-${days}` });
    const stop = new AbortController();
    // Consultar a cada segundo por dois dias levaria tempo demais no teste.
    const running = worker([pedido], { pollIntervalMs: 60 * 60 * SECOND }).run(stop.signal);

    await clock.advance(DAY / 2);
    expect(woke).toEqual([]);
    sendSignal(store, 'espera-0', 'aprovacao', true);
    await clock.advance(2 * DAY);

    const elapsed = woke.map(([days, at]) => [days, (at - startedAt) / (60 * 60 * SECOND)]);
    expect(elapsed).toEqual([
      ['0', 13],
      ['1', 24],
      ['2', 48],
    ]);
    stop.abort();
    await running;
    expect(errors).toEqual([]);
  });
});

describe('quedas em volta da espera', () => {
  const LEASE_MS = 30 * SECOND;
  const crashed = () => {
    const lease = store.acquire({ workflows: [{ name: 'pedido', version: 1 }], leaseMs: LEASE_MS, maxAttempts: 10 });
    if (lease === undefined) throw new Error('Nenhuma execução disponível.');
    return lease.store;
  };

  it('antes de a espera ser gravada: ela começa a contar na retomada', async () => {
    const pedido = start(({ sleep }) => sleep('pausa', DAY));
    crashed();
    clock.freeze(LEASE_MS);

    await expect(worker([pedido]).runOnce()).resolves.toBe('suspended');

    expect(row()).toMatchObject({ next_attempt_at: clock.now() + DAY });
  });

  it('depois de gravada e antes de soltar o lease: vale a hora gravada', async () => {
    const pedido = start(({ sleep }) => sleep('pausa', DAY));
    const until = clock.now() + DAY;
    crashed().appendEvent(executionId, 3, {
      type: 'WAIT_STARTED',
      stepKey: 'pausa',
      payload: JSON.stringify({ kind: 'sleep', until }),
    });
    clock.freeze(LEASE_MS);

    await expect(worker([pedido]).runOnce()).resolves.toBe('suspended');

    expect(row()).toMatchObject({ next_attempt_at: until, attempts: 0 });
    clock.freeze(DAY - LEASE_MS);
    await expect(worker([pedido]).runOnce()).resolves.toBe('completed');
  });

  it('logo depois de a espera terminar: o resultado gravado vale, e ela não recomeça', async () => {
    const pedido = start(({ waitForSignal }) => waitForSignal('aprovacao'));
    await worker([pedido]).runOnce();
    sendSignal(store, executionId, 'aprovacao', 'sim');
    crashed().settleWait(executionId, 6, 'aprovacao', { kind: 'signal', until: null });
    expect(history().at(-1)).toBe('WAIT_COMPLETED aprovacao');
    clock.freeze(LEASE_MS);

    await expect(worker([pedido]).runOnce()).resolves.toBe('completed');

    await expect(runExecution(store, pedido, executionId)).resolves.toEqual({ received: true, value: 'sim' });
    expect(history().filter((event) => event === 'WAIT_COMPLETED aprovacao')).toHaveLength(1);
  });
});

describe('um passo envia um sinal a outra execução, e o processo cai antes de gravar que enviou', () => {
  const TIMEOUT = DAY;
  const receiver = workflow('receptor', ({ waitForSignal }) => waitForSignal('liberado', { timeoutMs: TIMEOUT }));

  async function sendAndCrash() {
    startExecution(store, receiver, undefined, { executionId: 'b' });
    await expect(worker([receiver]).runOnce()).resolves.toBe('suspended');
    let crash = true;
    const outcomes: string[] = [];
    const sender = start(({ step }) =>
      step('avisar', () => {
        outcomes.push(sendSignal(store, 'b', 'liberado', 'pode ir'));
        if (crash) throw new Error('queda');
      }),
    );
    await expect(worker([sender]).runOnce()).resolves.toBe('retry-scheduled');
    crash = false;
    return { sender, outcomes };
  }

  it('repetir o envio não é erro, mesmo que a outra já tenha recebido e terminado', async () => {
    const { sender, outcomes } = await sendAndCrash();
    await expect(worker([receiver]).runOnce()).resolves.toBe('completed');
    clock.freeze(2 * SECOND);

    await expect(worker([sender]).runOnce()).resolves.toBe('completed');

    expect(outcomes).toEqual(['accepted', 'duplicate']);
  });

  it('nem que o prazo da outra já tenha vencido, com o sinal ainda por entregar', async () => {
    const { sender, outcomes } = await sendAndCrash();
    clock.freeze(2 * TIMEOUT);

    await expect(worker([sender]).runOnce()).resolves.toBe('completed');

    expect(outcomes).toEqual(['accepted', 'duplicate']);
    await expect(worker([receiver]).runOnce()).resolves.toBe('completed');
    await expect(runExecution(store, receiver, 'b')).resolves.toEqual({ received: true, value: 'pode ir' });
  });
});

describe('problemas durante a rodada', () => {
  const effect = vi.fn();

  it('uma rodada já suspensa não grava mais nada, e o worker não avisa erro', async () => {
    let wake: () => void = () => {};
    const other = new Promise<void>((resolve) => {
      wake = resolve;
    });
    const refused = vi.fn();
    const pedido = start(async ({ step, sleep }) => {
      await Promise.race([sleep('pausa', DAY), other]);
      await step('b', effect).catch(refused);
      return 'tarde demais';
    });
    await expect(worker([pedido]).runOnce()).resolves.toBe('suspended');
    const before = { row: row(), history: history() };

    wake();
    await settle();

    expect(refused).toHaveBeenCalledWith(expect.objectContaining({ name: 'ConcurrentStepError', stepKey: 'b' }));
    expect(effect).not.toHaveBeenCalled();
    expect({ row: row(), history: history() }).toEqual(before);
    expect(errors).toEqual([]);
  });

  it('um passo em paralelo com a espera vai para dead-letter na hora', async () => {
    const pedido = start(({ step, sleep }) => Promise.all([sleep('pausa', DAY), step('b', effect)]));

    await expect(worker([pedido]).runOnce()).resolves.toBe('dead-lettered');

    expect(effect).not.toHaveBeenCalled();
    expect(row()).toMatchObject({ status: 'DEAD_LETTER', wait_key: null });
  });

  it('um workflow que termina com uma espera pendente vai para dead-letter, sem derrubar o processo', async () => {
    const pedido = start(async ({ sleep }) => {
      void sleep('pausa', DAY);
      return 'pronto';
    });

    await expect(worker([pedido]).runOnce()).resolves.toBe('dead-lettered');
    await settle();

    expect(store.loadExecution(executionId)?.events.at(-2)).toMatchObject({
      payload: expect.stringContaining('"name":"ConcurrentStepError"'),
    });
  });

  it('se o banco estiver ocupado na hora de suspender, devolve a execução sem gastar tentativa', async () => {
    const holder = open();
    let block = true;
    const pedido = start(async ({ sleep }) => {
      // Roda na volta do event loop que o motor cede entre gravar a espera e suspender.
      const pending = sleep('pausa', DAY);
      if (block) holder.exec('BEGIN IMMEDIATE');
      block = false;
      await pending;
    });
    const until = clock.now() + DAY;
    const running = worker([pedido]).runOnce();
    await clock.advance(SECOND);
    holder.exec('COMMIT');
    await clock.advance(SECOND);

    await expect(running).resolves.toBe('abandoned');
    expect(row()).toMatchObject({ attempts: 0, lease_expires_at: null, wait_key: null });
    expect(errors[0]).toMatchObject({ name: 'StoreBusyError' });
    await expect(worker([pedido]).runOnce()).resolves.toBe('suspended');
    expect(row()).toMatchObject({ next_attempt_at: until });
    expect(history()).not.toContain('ATTEMPT_FAILED');
  });

  it('um passo que propaga a suspensão de outra execução falhou de verdade', async () => {
    const outra = workflow('outra', ({ sleep }) => sleep('pausa', DAY));
    startExecution(store, outra, undefined, { executionId: 'outra' });
    const pedido = start(({ step }) => step('a', () => runExecution(store, outra, 'outra')));

    await expect(worker([pedido]).runOnce()).resolves.toBe('retry-scheduled');
  });
});
