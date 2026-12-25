import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDatabase, type SqliteDatabase } from '../src/store/database.js';
import { createSqliteStore, type SqliteStore } from '../src/store/sqlite-store.js';
import type { Lease } from '../src/worker/queue.js';
import { ManualClock } from './support/clock.js';
import { readHistory } from './support/history.js';

const LEASE_MS = 30_000;
const options = { workflows: [{ name: 'pedido', version: 1 }], leaseMs: LEASE_MS, maxAttempts: 3 };
const failure = { name: 'Error', message: 'API fora do ar' };

let clock: ManualClock;
let db: SqliteDatabase;
let store: SqliteStore;

beforeEach(() => {
  clock = new ManualClock();
  db = openDatabase(':memory:');
  store = createSqliteStore(db, { now: clock.now });
  store.createExecution({ id: 'exec-1', workflowName: 'pedido', workflowVersion: 1, input: null });
});

afterEach(() => {
  db.close();
});

function acquire(): Lease {
  const lease = store.acquire(options);
  if (lease === undefined) throw new Error('Nenhuma execução disponível.');
  return lease;
}

function status(): unknown {
  return db.prepare('SELECT status FROM executions').pluck().get();
}

describe('nova tentativa', () => {
  it('fica fora da fila até a hora marcada e conta mais uma tentativa', () => {
    acquire().retryIn(5_000, failure);

    clock.freeze(4_999);
    expect(store.acquire(options)).toBeUndefined();

    clock.freeze(1);
    expect(acquire().currentAttempt()).toBe(2);
  });

  it('não é ultrapassada por execuções criadas depois da hora marcada', () => {
    acquire().retryIn(5_000, failure);
    clock.freeze(5_001);
    store.createExecution({ id: 'nova', workflowName: 'pedido', workflowVersion: 1, input: null });

    expect(acquire().executionId).toBe('exec-1');
    expect(acquire().executionId).toBe('nova');
  });

  it('registra a falha, sua causa e a hora da próxima tentativa', () => {
    const cause = { name: 'Error', message: 'ECONNREFUSED' };
    acquire().retryIn(5_000, { ...failure, cause });

    const event = store.loadExecution('exec-1')?.events.at(-1);
    expect(event).toEqual({ type: 'ATTEMPT_FAILED', payload: expect.any(String) });
    expect(JSON.parse((event as { payload: string }).payload)).toEqual({
      attempt: 1,
      error: { ...failure, cause },
      retryAt: clock.now() + 5_000,
    });
  });

  it('concluir um passo reinicia a contagem, já que houve progresso', () => {
    acquire().retryIn(0, failure);
    const second = acquire();
    expect(second.currentAttempt()).toBe(2);

    second.store.appendEvent('exec-1', 5, { type: 'STEP_STARTED', stepKey: 'a' });
    expect(second.currentAttempt()).toBe(2);
    second.store.appendEvent('exec-1', 6, { type: 'STEP_COMPLETED', stepKey: 'a', payload: null });

    // A tentativa em andamento passa a ser a primeira do próximo passo.
    expect(second.currentAttempt()).toBe(1);
  });
});

describe('dead-letter', () => {
  it('tira a execução da fila e registra a falha e a mudança de estado', () => {
    acquire().deadLetter(failure);
    clock.freeze(LEASE_MS * 100);

    expect(status()).toBe('DEAD_LETTER');
    expect(store.acquire(options)).toBeUndefined();
    expect(store.loadExecution('exec-1')?.events.slice(2)).toEqual([
      { type: 'ATTEMPT_FAILED', payload: JSON.stringify({ attempt: 1, error: failure, retryAt: null }) },
      { type: 'WORKFLOW_DEAD_LETTERED' },
    ]);
  });

  it('recebe a execução que derruba o worker em todas as tentativas', () => {
    for (let attempt = 1; attempt <= options.maxAttempts; attempt++) {
      expect(acquire().currentAttempt()).toBe(attempt);
      clock.freeze(LEASE_MS);
    }

    expect(store.acquire(options)).toBeUndefined();
    expect(status()).toBe('DEAD_LETTER');
    expect(readHistory(store, 'exec-1').slice(-3)).toEqual([
      'ATTEMPT_STARTED',
      'ATTEMPT_FAILED',
      'WORKFLOW_DEAD_LETTERED',
    ]);
  });

  it('uma execução esgotada não impede o worker de receber a seguinte', () => {
    for (let attempt = 1; attempt <= options.maxAttempts; attempt++) {
      acquire();
      clock.freeze(LEASE_MS);
    }
    store.createExecution({ id: 'exec-2', workflowName: 'pedido', workflowVersion: 1, input: null });

    expect(acquire().executionId).toBe('exec-2');
  });
});

describe('replay manual', () => {
  it('devolve a execução à fila com a contagem zerada e os passos concluídos preservados', () => {
    const lease = acquire();
    lease.store.appendEvent('exec-1', 3, { type: 'STEP_STARTED', stepKey: 'a' });
    lease.store.appendEvent('exec-1', 4, { type: 'STEP_COMPLETED', stepKey: 'a', payload: '1' });
    lease.deadLetter(failure);

    store.requeue('exec-1');

    expect(status()).toBe('PENDING');
    const next = acquire();
    expect(next.currentAttempt()).toBe(1);
    expect(next.token).toBe(2);
    expect(readHistory(store, 'exec-1')).toEqual([
      'WORKFLOW_STARTED',
      'ATTEMPT_STARTED',
      'STEP_STARTED a',
      'STEP_COMPLETED a',
      'ATTEMPT_FAILED',
      'WORKFLOW_DEAD_LETTERED',
      'WORKFLOW_REQUEUED',
      'ATTEMPT_STARTED',
    ]);
  });

  it('recusa uma execução que não está em dead-letter, sem mudar nada', () => {
    const lease = acquire();

    expect(() => store.requeue('exec-1')).toThrow(
      expect.objectContaining({ name: 'NotDeadLetteredError', executionId: 'exec-1' }),
    );
    expect(readHistory(store, 'exec-1')).toEqual(['WORKFLOW_STARTED', 'ATTEMPT_STARTED']);
    lease.renew();
  });

  it('recusa uma execução que não existe', () => {
    expect(() => store.requeue('outra')).toThrow(
      expect.objectContaining({ name: 'ExecutionNotFoundError', executionId: 'outra' }),
    );
  });
});

describe('banco ocupado', () => {
  let directory: string;
  let holder: SqliteDatabase;
  let busy: SqliteDatabase;

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'dee-retry-'));
    const file = join(directory, 'test.db');
    holder = openDatabase(file);
    busy = openDatabase(file, { busyTimeoutMs: 0 });
  });

  afterEach(() => {
    holder.close();
    busy.close();
    rmSync(directory, { recursive: true });
  });

  it.each<[string, (lease: Lease) => void]>([
    ['gravar no histórico', (lease) => lease.store.appendEvent('exec-1', 3, { type: 'STEP_STARTED', stepKey: 'a' })],
    ['renovar', (lease) => lease.renew()],
    ['agendar uma nova tentativa', (lease) => lease.retryIn(0, failure)],
    ['mandar para dead-letter', (lease) => lease.deadLetter(failure)],
    ['devolver', (lease) => lease.release()],
  ])('%s falha com StoreBusyError, distinto de um erro do workflow, e pode ser repetido', (_name, operation) => {
    const busyStore = createSqliteStore(busy, { now: clock.now });
    busyStore.createExecution({ id: 'exec-1', workflowName: 'pedido', workflowVersion: 1, input: null });
    const lease = busyStore.acquire(options) as Lease;

    holder.exec('BEGIN IMMEDIATE');
    expect(() => operation(lease)).toThrow(
      expect.objectContaining({
        name: 'StoreBusyError',
        executionId: 'exec-1',
        cause: expect.objectContaining({ code: 'SQLITE_BUSY' }),
      }),
    );
    holder.exec('COMMIT');

    operation(lease);
  });
});
