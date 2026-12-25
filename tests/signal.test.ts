import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runExecution, startExecution } from '../src/core/run.js';
import { sendSignal } from '../src/core/signal.js';
import { workflow } from '../src/core/workflow.js';
import { openDatabase, type SqliteDatabase } from '../src/store/database.js';
import { createSqliteStore, type SqliteStore } from '../src/store/sqlite-store.js';
import type { Lease } from '../src/worker/queue.js';
import { ManualClock } from './support/clock.js';

const executionId = 'exec-1';
const TIMEOUT = 60_000;
const failure = { name: 'Error', message: 'API fora do ar' };

const pedido = workflow('pedido', ({ waitForSignal }) => waitForSignal('aprovacao', { timeoutMs: TIMEOUT }));

let clock: ManualClock;
let db: SqliteDatabase;
let store: SqliteStore;

beforeEach(() => {
  clock = new ManualClock();
  db = openDatabase(':memory:');
  store = createSqliteStore(db, { now: clock.now });
  startExecution(store, pedido, undefined, { executionId });
});

afterEach(() => {
  db.close();
});

const round = () => runExecution(store, pedido, executionId);
const signals = () => db.prepare('SELECT signal_key, payload, created_at FROM signals').all();
const row = () => db.prepare('SELECT * FROM executions').get() as Record<string, unknown>;
const tooLate = expect.objectContaining({ name: 'SignalTooLateError', executionId, signalKey: 'aprovacao' });

async function suspend(): Promise<void> {
  await expect(round()).rejects.toThrow(expect.objectContaining({ name: 'ExecutionSuspendedError' }));
}

function acquire(): Lease | undefined {
  return store.acquire({ workflows: [{ name: 'pedido', version: 1 }], leaseMs: 30_000, maxAttempts: 10 });
}

describe('envio repetido', () => {
  it('vale o primeiro valor, e o segundo envio é avisado', async () => {
    expect(sendSignal(store, executionId, 'aprovacao', 'primeiro')).toBe('accepted');
    clock.freeze(1);
    expect(sendSignal(store, executionId, 'aprovacao', 'segundo')).toBe('duplicate');

    expect(signals()).toEqual([{ signal_key: 'aprovacao', payload: '"primeiro"', created_at: clock.now() - 1 }]);
    await expect(round()).resolves.toEqual({ received: true, value: 'primeiro' });
  });

  it('continua sendo só uma repetição depois que a execução recebeu o sinal e terminou', async () => {
    sendSignal(store, executionId, 'aprovacao', 'primeiro');
    await round();
    expect(row()).toMatchObject({ status: 'COMPLETED' });

    expect(sendSignal(store, executionId, 'aprovacao', 'primeiro')).toBe('duplicate');
  });

  it('continua sendo só uma repetição depois do prazo, com o sinal ainda não entregue', async () => {
    await suspend();
    sendSignal(store, executionId, 'aprovacao', 'primeiro');
    clock.freeze(2 * TIMEOUT);

    expect(sendSignal(store, executionId, 'aprovacao', 'primeiro')).toBe('duplicate');
    await expect(round()).resolves.toEqual({ received: true, value: 'primeiro' });
  });

  it('a mesma chave em outra execução é outro sinal', () => {
    startExecution(store, pedido, undefined, { executionId: 'exec-2' });
    sendSignal(store, executionId, 'aprovacao', 1);

    expect(sendSignal(store, 'exec-2', 'aprovacao', 2)).toBe('accepted');
  });
});

describe('sinal que não pode mais ser entregue', () => {
  it('é recusado se a execução já terminou, sem gravar nada', async () => {
    const curto = workflow('pedido', async () => 'pronto');
    await runExecution(store, curto, executionId);

    expect(() => sendSignal(store, executionId, 'aprovacao', true)).toThrow(tooLate);
    expect(() => sendSignal(store, executionId, 'aprovacao', true)).toThrow(/já terminou/);
    expect(signals()).toEqual([]);
  });

  it('é aceito até o último milissegundo e recusado no instante do prazo, mesmo que ninguém o tenha notado', async () => {
    await suspend();
    clock.freeze(TIMEOUT);

    expect(() => sendSignal(store, executionId, 'aprovacao', true)).toThrow(tooLate);
    expect(() => sendSignal(store, executionId, 'aprovacao', true)).toThrow(/prazo/);
    expect(signals()).toEqual([]);

    clock.freeze(-1);
    expect(sendSignal(store, executionId, 'aprovacao', true)).toBe('accepted');
  });

  it('é recusado depois que o workflow seguiu sem ele, mesmo que o relógio volte', async () => {
    const longer = workflow('pedido', async ({ step, waitForSignal }) => {
      await waitForSignal('aprovacao', { timeoutMs: TIMEOUT });
      await step('depois', () => {
        throw new Error('queda');
      });
    });
    await expect(runExecution(store, longer, executionId)).rejects.toThrow(/aprovacao/);
    clock.freeze(TIMEOUT);
    await expect(runExecution(store, longer, executionId)).rejects.toThrow('queda');

    clock.freeze(-TIMEOUT);

    expect(() => sendSignal(store, executionId, 'aprovacao', true)).toThrow(tooLate);
    expect(signals()).toEqual([]);
  });

  it('é recusado se a execução não existe', () => {
    expect(() => sendSignal(store, 'outra', 'aprovacao', true)).toThrow(
      expect.objectContaining({ name: 'ExecutionNotFoundError', executionId: 'outra' }),
    );
  });

  it('é recusado se o valor não cabe em JSON', () => {
    expect(() => sendSignal(store, executionId, 'aprovacao', { em: new Date(0) })).toThrow(
      expect.objectContaining({ name: 'SerializationError', path: '$.em' }),
    );
    expect(signals()).toEqual([]);
  });
});

describe('efeito na fila', () => {
  it('acorda na hora a execução que espera por ele', async () => {
    await suspend();
    expect(row()).toMatchObject({ wait_key: 'aprovacao', next_attempt_at: clock.now() + TIMEOUT });
    expect(acquire()).toBeUndefined();

    clock.freeze(10);
    sendSignal(store, executionId, 'aprovacao', true);

    expect(row()).toMatchObject({ wait_key: null, next_attempt_at: clock.now() });
    expect(acquire()).toMatchObject({ executionId });
  });

  it('não acorda quem espera por outra chave', async () => {
    await suspend();
    const before = row();

    sendSignal(store, executionId, 'cancelamento', true);

    expect(row()).toEqual(before);
  });

  it('não acorda quem espera só o tempo passar, mesmo com a chave igual', async () => {
    const pausa = workflow('pedido', ({ sleep }) => sleep('aprovacao', TIMEOUT));
    await expect(runExecution(store, pausa, executionId)).rejects.toThrow(/aprovacao/);
    const before = row();

    sendSignal(store, executionId, 'aprovacao', true);

    expect(row()).toEqual(before);
    clock.freeze(TIMEOUT);
    await expect(runExecution(store, pausa, executionId)).resolves.toBeUndefined();
  });

  // A espera já estava gravada quando a rodada parou, então o sinal é para ela. Mas quem manda na fila é a nova tentativa.
  const startWaiting = (lease: Lease | undefined) =>
    lease?.store.appendEvent(executionId, 3, {
      type: 'WAIT_STARTED',
      stepKey: 'aprovacao',
      payload: JSON.stringify({ kind: 'signal', until: clock.now() + TIMEOUT }),
    });

  it('não encurta o intervalo até a nova tentativa depois de uma falha', () => {
    const lease = acquire();
    startWaiting(lease);
    lease?.retryIn(5_000, failure);
    const before = row();

    expect(sendSignal(store, executionId, 'aprovacao', true)).toBe('accepted');

    expect(row()).toEqual(before);
  });

  it('não interfere em quem está com o lease', () => {
    const lease = acquire();
    startWaiting(lease);
    const before = row();
    clock.freeze(1);

    expect(sendSignal(store, executionId, 'aprovacao', true)).toBe('accepted');

    expect(row()).toEqual(before);
    lease?.renew();
  });

  it('é guardado para uma execução em dead-letter e entregue depois do replay manual', async () => {
    acquire()?.deadLetter(failure);

    expect(sendSignal(store, executionId, 'aprovacao', 'guardado')).toBe('accepted');

    expect(acquire()).toBeUndefined();
    store.requeue(executionId);
    await expect(round()).resolves.toEqual({ received: true, value: 'guardado' });
  });
});

it('com o banco ocupado, falha sem gravar nada, e pode ser enviado de novo', () => {
  const directory = mkdtempSync(join(tmpdir(), 'dee-signal-'));
  const [sender, holder] = [0, 1].map(() => openDatabase(join(directory, 'test.db'), { busyTimeoutMs: 0 })) as [
    SqliteDatabase,
    SqliteDatabase,
  ];
  try {
    const shared = createSqliteStore(sender);
    startExecution(shared, pedido, undefined, { executionId });
    holder.exec('BEGIN IMMEDIATE');

    expect(() => sendSignal(shared, executionId, 'aprovacao', true)).toThrow(
      expect.objectContaining({ name: 'StoreBusyError', executionId }),
    );
    holder.exec('COMMIT');

    expect(sendSignal(shared, executionId, 'aprovacao', true)).toBe('accepted');
  } finally {
    sender.close();
    holder.close();
    rmSync(directory, { recursive: true });
  }
});
