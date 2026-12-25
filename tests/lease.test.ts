import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runExecution, startExecution } from '../src/core/run.js';
import { workflow } from '../src/core/workflow.js';
import { openDatabase, type OpenDatabaseOptions, type SqliteDatabase } from '../src/store/database.js';
import { createSqliteStore, type SqliteStore } from '../src/store/sqlite-store.js';
import type { Lease } from '../src/worker/queue.js';
import { ManualClock } from './support/clock.js';
import { readHistory } from './support/history.js';

const LEASE_MS = 30_000;
const options = { workflows: [{ name: 'pedido', version: 1 }], leaseMs: LEASE_MS, maxAttempts: 10 };
const failure = { name: 'Error', message: 'API fora do ar' };

let clock: ManualClock;
let db: SqliteDatabase;
let store: SqliteStore;

beforeEach(() => {
  clock = new ManualClock();
  db = openDatabase(':memory:');
  store = createSqliteStore(db, { now: clock.now });
});

afterEach(() => {
  db.close();
});

function create(id: string, workflowName = 'pedido'): void {
  store.createExecution({ id, workflowName, workflowVersion: 1, input: null });
}

function acquire(): Lease {
  const lease = store.acquire(options);
  if (lease === undefined) throw new Error('Nenhuma execução disponível.');
  return lease;
}

function leaseExpiresAt(id: string): unknown {
  return db.prepare('SELECT lease_expires_at FROM executions WHERE id = ?').pluck().get(id);
}

const leaseLost = (executionId: string) => expect.objectContaining({ name: 'LeaseLostError', executionId });

describe('aquisição', () => {
  it('devolve undefined quando a fila está vazia', () => {
    expect(store.acquire(options)).toBeUndefined();
  });

  it('entrega a execução que espera há mais tempo e registra a tentativa', () => {
    create('primeira');
    clock.freeze(1);
    create('segunda');

    expect(acquire()).toMatchObject({ executionId: 'primeira', workflowName: 'pedido', token: 1 });
    expect(leaseExpiresAt('primeira')).toBe(clock.now() + LEASE_MS);
    expect(store.loadExecution('primeira')?.events.at(-1)).toEqual({
      type: 'ATTEMPT_STARTED',
      payload: '{"attempt":1,"leaseToken":1}',
    });
  });

  it('não entrega a mesma execução a dois workers', () => {
    create('primeira');
    create('segunda');

    expect(acquire().executionId).toBe('primeira');
    expect(acquire().executionId).toBe('segunda');
    expect(store.acquire(options)).toBeUndefined();
  });

  it('ignora execuções de workflows que o worker não conhece', () => {
    create('de-outro', 'relatorio');

    expect(store.acquire(options)).toBeUndefined();
    expect(readHistory(store, 'de-outro')).toEqual(['WORKFLOW_STARTED']);
  });

  it('não entrega uma execução concluída, com ou sem lease', async () => {
    const pedido = workflow('pedido', async () => 'ok');
    startExecution(store, pedido, undefined, { executionId: 'com-lease' });
    await runExecution(acquire().store, pedido, 'com-lease');
    startExecution(store, pedido, undefined, { executionId: 'sem-lease' });
    await runExecution(store, pedido, 'sem-lease');

    clock.freeze(LEASE_MS);

    expect(store.acquire(options)).toBeUndefined();
  });
});

describe('disputa entre conexões', () => {
  let directory: string;
  let connections: SqliteDatabase[];

  function open(openOptions?: OpenDatabaseOptions): SqliteDatabase {
    const connection = openDatabase(join(directory, 'test.db'), openOptions);
    connections.push(connection);
    return connection;
  }

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'dee-lease-'));
    connections = [];
  });

  afterEach(() => {
    for (const connection of connections) connection.close();
    rmSync(directory, { recursive: true });
  });

  it('enquanto um worker escolhe a execução, outro não consegue escolher a mesma', () => {
    let duringAcquire = () => {};
    const now = () => {
      duringAcquire();
      return clock.now();
    };
    const storeA = createSqliteStore(open(), { now });
    const storeB = createSqliteStore(open({ busyTimeoutMs: 0 }), { now: clock.now });
    storeA.createExecution({ id: 'exec-1', workflowName: 'pedido', workflowVersion: 1, input: null });

    let intrusions = 0;
    duringAcquire = () => {
      intrusions++;
      expect(() => storeB.acquire(options)).toThrow(expect.objectContaining({ code: 'SQLITE_BUSY' }));
    };
    const lease = storeA.acquire(options);
    duringAcquire = () => {};

    expect(intrusions).toBeGreaterThan(0);
    expect(lease?.token).toBe(1);
    expect(storeB.acquire(options)).toBeUndefined();
  });
});

describe('expiração', () => {
  it('só entrega a execução de um worker morto quando o prazo termina, com um token maior', () => {
    create('exec-1');
    acquire();

    clock.freeze(LEASE_MS - 1);
    expect(store.acquire(options)).toBeUndefined();

    clock.freeze(1);
    expect(acquire()).toMatchObject({ executionId: 'exec-1', token: 2 });
  });

  it('registra no histórico a tentativa que ficou sem dono', () => {
    create('exec-1');
    acquire();
    clock.freeze(LEASE_MS);
    acquire();

    expect(store.loadExecution('exec-1')?.events.slice(1)).toEqual([
      { type: 'ATTEMPT_STARTED', payload: '{"attempt":1,"leaseToken":1}' },
      { type: 'ATTEMPT_FAILED', payload: expect.stringContaining('"name":"LeaseExpiredError"') },
      { type: 'ATTEMPT_STARTED', payload: '{"attempt":2,"leaseToken":2}' },
    ]);
  });

  it('renew estende o prazo a partir de agora', () => {
    create('exec-1');
    const lease = acquire();

    clock.freeze(LEASE_MS - 1);
    lease.renew();
    clock.freeze(LEASE_MS - 1);

    expect(store.acquire(options)).toBeUndefined();
  });

  it('gravar no histórico também estende o prazo', () => {
    create('exec-1');
    const lease = acquire();

    clock.freeze(LEASE_MS - 1);
    lease.store.appendEvent('exec-1', 3, { type: 'STEP_STARTED', stepKey: 'a' });

    expect(leaseExpiresAt('exec-1')).toBe(clock.now() + LEASE_MS);
  });

  it('um worker lento ainda grava depois do prazo se ninguém assumiu a execução', () => {
    create('exec-1');
    const lease = acquire();

    clock.freeze(LEASE_MS * 10);
    lease.store.appendEvent('exec-1', 3, { type: 'STEP_STARTED', stepKey: 'a' });

    expect(readHistory(store, 'exec-1')).toEqual(['WORKFLOW_STARTED', 'ATTEMPT_STARTED', 'STEP_STARTED a']);
    expect(store.acquire(options)).toBeUndefined();
  });
});

describe('worker que perdeu o lease', () => {
  let late: Lease;

  beforeEach(() => {
    create('exec-1');
    late = acquire();
  });

  it.each<[string, (lease: Lease) => void]>([
    ['gravar no histórico', (lease) => lease.store.appendEvent('exec-1', 5, { type: 'STEP_STARTED', stepKey: 'a' })],
    ['concluir o workflow', (lease) => lease.store.appendEvent('exec-1', 5, { type: 'WORKFLOW_COMPLETED', payload: null })],
    ['concluir uma espera', (lease) => void lease.store.settleWait('exec-1', 5, 'a', { kind: 'sleep', until: 0 })],
    ['suspender em uma espera', (lease) => void lease.store.settleWait('exec-1', 5, 'a', { kind: 'signal', until: null })],
    ['renovar', (lease) => lease.renew()],
    ['agendar uma nova tentativa', (lease) => lease.retryIn(0, failure)],
    ['mandar para dead-letter', (lease) => lease.deadLetter(failure)],
  ])('não consegue %s depois que outro assumiu', (_name, operation) => {
    clock.freeze(LEASE_MS);
    const current = acquire();
    const before = readHistory(store, 'exec-1');
    const row = db.prepare('SELECT * FROM executions').all();

    expect(() => operation(late)).toThrow(leaseLost('exec-1'));

    expect(readHistory(store, 'exec-1')).toEqual(before);
    expect(db.prepare('SELECT * FROM executions').all()).toEqual(row);
    current.renew();
  });

  it('devolver a execução não tira o lease do novo dono', () => {
    clock.freeze(LEASE_MS);
    const current = acquire();

    late.release();

    current.renew();
    expect(current.currentAttempt()).toBe(2);
  });

  it('não grava depois de abrir mão do lease, mesmo que ninguém tenha assumido', () => {
    late.retryIn(0, failure);

    expect(() => late.store.appendEvent('exec-1', 4, { type: 'STEP_STARTED', stepKey: 'a' })).toThrow(
      leaseLost('exec-1'),
    );
  });
});

describe('suspensão', () => {
  const forever = { kind: 'signal', until: null } as const;

  it('solta o lease, e a execução não é entregue a ninguém até acordar', () => {
    create('exec-1');
    const lease = acquire();

    expect(lease.store.settleWait('exec-1', 3, 'a', { kind: 'sleep', until: clock.now() + 1_000 })).toBeUndefined();

    expect(leaseExpiresAt('exec-1')).toBeNull();
    expect(readHistory(store, 'exec-1')).toEqual(['WORKFLOW_STARTED', 'ATTEMPT_STARTED', 'ATTEMPT_SUSPENDED']);
    clock.freeze(999);
    expect(store.acquire(options)).toBeUndefined();
    clock.freeze(1);
    const next = acquire();
    expect(next.token).toBe(2);
    expect(next.currentAttempt()).toBe(1);
  });

  it('sem prazo, nem o tempo nem o lease vencido devolvem a execução à fila', () => {
    create('exec-1');
    acquire().store.settleWait('exec-1', 3, 'a', forever);

    clock.freeze(100 * 365 * 24 * 60 * 60 * 1_000);

    expect(store.acquire(options)).toBeUndefined();
  });

  it.each<[string, (lease: Lease) => unknown]>([
    ['gravar', (lease) => lease.store.appendEvent('exec-1', 4, { type: 'STEP_STARTED', stepKey: 'b' })],
    ['suspender de novo', (lease) => lease.store.settleWait('exec-1', 4, 'b', forever)],
    ['renovar', (lease) => lease.renew()],
    ['registrar uma falha', (lease) => lease.retryIn(0, failure)],
  ])('quem suspendeu não consegue %s, mesmo que ninguém tenha assumido', (_name, operation) => {
    create('exec-1');
    const lease = acquire();
    lease.store.settleWait('exec-1', 3, 'a', forever);

    expect(() => operation(lease)).toThrow(leaseLost('exec-1'));
    lease.release();
    expect(readHistory(store, 'exec-1')).toHaveLength(3);
    expect(store.acquire(options)).toBeUndefined();
  });

  it('se a posição do histórico já foi ocupada, não suspende', () => {
    create('exec-1');
    const lease = acquire();

    expect(() => lease.store.settleWait('exec-1', 2, 'a', forever)).toThrow(
      expect.objectContaining({ name: 'HistoryConflictError' }),
    );
    lease.renew();
  });
});

describe('alcance do lease', () => {
  it('não autoriza gravar em outra execução, mesmo com token igual', () => {
    create('exec-1');
    create('exec-2');
    const lease = acquire();
    expect(acquire()).toMatchObject({ executionId: 'exec-2', token: lease.token });

    expect(() => lease.store.appendEvent('exec-2', 3, { type: 'STEP_STARTED', stepKey: 'a' })).toThrow(
      leaseLost('exec-2'),
    );
    expect(() => lease.store.settleWait('exec-2', 3, 'a', { kind: 'signal', until: null })).toThrow(leaseLost('exec-2'));
    expect(readHistory(store, 'exec-2')).toEqual(['WORKFLOW_STARTED', 'ATTEMPT_STARTED']);
  });

  it('runExecution sem lease não suspende uma execução que está com um worker', async () => {
    const pedido = workflow('pedido', ({ sleep }) => sleep('a', 1_000));
    startExecution(store, pedido, undefined, { executionId: 'exec-1' });
    const lease = acquire();
    lease.store.appendEvent('exec-1', 3, { type: 'WAIT_STARTED', stepKey: 'a', payload: '{"kind":"sleep","until":9e9}' });

    await expect(runExecution(store, pedido, 'exec-1')).rejects.toThrow(leaseLost('exec-1'));
    lease.renew();
  });

  it('runExecution sem lease não grava em uma execução que está com um worker', async () => {
    const pedido = workflow('pedido', ({ step }) => step('a', () => 1));
    startExecution(store, pedido, undefined, { executionId: 'exec-1' });
    acquire();

    await expect(runExecution(store, pedido, 'exec-1')).rejects.toThrow(leaseLost('exec-1'));
    expect(readHistory(store, 'exec-1')).toEqual(['WORKFLOW_STARTED', 'ATTEMPT_STARTED']);
  });
});

describe('devolução', () => {
  it('volta à fila na hora, sem gastar a tentativa e com um token novo', () => {
    create('exec-1');
    const lease = acquire();

    lease.release();

    const next = acquire();
    expect(next.token).toBe(2);
    expect(next.currentAttempt()).toBe(1);
    expect(readHistory(store, 'exec-1')).toEqual(['WORKFLOW_STARTED', 'ATTEMPT_STARTED', 'ATTEMPT_STARTED']);
  });
});
