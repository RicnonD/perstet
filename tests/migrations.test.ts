import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runExecution, startExecution } from '../src/core/run.js';
import { sendSignal } from '../src/core/signal.js';
import { workflow } from '../src/core/workflow.js';
import { openDatabase, type SqliteDatabase } from '../src/store/database.js';
import { SCHEMA_VERSION } from '../src/store/schema.js';
import { createSqliteStore } from '../src/store/sqlite-store.js';
import { createWorker } from '../src/worker/worker.js';
import { ManualClock } from './support/clock.js';
import { readHistory } from './support/history.js';

/** Cópia do schema publicado na versão 1. Não acompanha `schema.ts`: representa bancos que já existem. */
const SCHEMA_V1 = `
  CREATE TABLE executions (
    id            TEXT    NOT NULL PRIMARY KEY,
    workflow_name TEXT    NOT NULL,
    created_at    INTEGER NOT NULL
  ) STRICT;
  CREATE TABLE events (
    execution_id TEXT    NOT NULL REFERENCES executions (id),
    seq          INTEGER NOT NULL,
    type         TEXT    NOT NULL,
    step_key     TEXT,
    payload      TEXT,
    created_at   INTEGER NOT NULL,
    PRIMARY KEY (execution_id, seq)
  ) STRICT;
  CREATE UNIQUE INDEX events_step_completed_once
    ON events (execution_id, step_key) WHERE type = 'STEP_COMPLETED';
  CREATE TRIGGER events_reject_update BEFORE UPDATE ON events
    BEGIN SELECT RAISE(ABORT, 'events é append-only'); END;
  CREATE TRIGGER events_reject_delete BEFORE DELETE ON events
    BEGIN SELECT RAISE(ABORT, 'events é append-only'); END;
  PRAGMA user_version = 1;
`;

/** O que a versão 2 acrescentou. Também é uma cópia. */
const SCHEMA_V2 = `
  ${SCHEMA_V1}
  ALTER TABLE executions ADD COLUMN status TEXT NOT NULL DEFAULT 'PENDING'
    CHECK (status IN ('PENDING', 'COMPLETED', 'DEAD_LETTER'));
  ALTER TABLE executions ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE executions ADD COLUMN next_attempt_at INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE executions ADD COLUMN lease_token INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE executions ADD COLUMN lease_expires_at INTEGER;
  CREATE INDEX executions_pending ON executions (next_attempt_at) WHERE status = 'PENDING';
  PRAGMA user_version = 2;
`;

let db: SqliteDatabase;

beforeEach(() => {
  db = openDatabase(':memory:');
});

afterEach(() => {
  db.close();
});

describe('banco da versão 1', () => {
  beforeEach(() => {
    db.exec(SCHEMA_V1);
    db.exec(`
      INSERT INTO executions VALUES ('concluida', 'pedido', 100), ('interrompida', 'pedido', 200);
      INSERT INTO events VALUES
        ('concluida',    1, 'WORKFLOW_STARTED',   NULL, NULL,  100),
        ('concluida',    2, 'WORKFLOW_COMPLETED', NULL, '"ok"', 110),
        ('interrompida', 1, 'WORKFLOW_STARTED',   NULL, NULL,  200),
        ('interrompida', 2, 'STEP_STARTED',       'a',  NULL,  210),
        ('interrompida', 3, 'STEP_COMPLETED',     'a',  '7',   220);
    `);
  });

  it('marca as execuções concluídas e deixa as demais na fila, sem dono e sem tentativas', () => {
    createSqliteStore(db);

    const free = { attempts: 0, lease_token: 0, lease_expires_at: null };
    expect(
      db
        .prepare(
          'SELECT id, status, attempts, next_attempt_at, lease_token, lease_expires_at FROM executions ORDER BY id',
        )
        .all(),
    ).toEqual([
      { id: 'concluida', status: 'COMPLETED', next_attempt_at: 100, ...free },
      { id: 'interrompida', status: 'PENDING', next_attempt_at: 200, ...free },
    ]);
    expect(db.pragma('user_version', { simple: true })).toBe(SCHEMA_VERSION);
  });

  it('preserva o histórico, e a execução interrompida continua de onde parou', async () => {
    const store = createSqliteStore(db);
    const pedido = workflow('pedido', ({ step }) =>
      step('a', (): number => {
        throw new Error('o passo já estava concluído');
      }),
    );

    await expect(runExecution(store, pedido, 'interrompida')).resolves.toBe(7);
    await expect(runExecution(store, pedido, 'concluida')).resolves.toBe('ok');
  });

  it('o banco recusa um estado desconhecido', () => {
    createSqliteStore(db);

    expect(() => db.exec("UPDATE executions SET status = 'OUTRO'")).toThrow(/CHECK/);
  });
});

describe('banco da versão 2', () => {
  const T0 = 1_000_000;
  const LEASE_END = T0 + 30_000;
  const RETRY_AT = T0 + 60_000;
  const failed = (name: string, retryAt: number | null) =>
    JSON.stringify({ attempt: 1, error: { name, message: 'gravado pela versão 2' }, retryAt });

  let clock: ManualClock;

  beforeEach(() => {
    clock = new ManualClock();
    expect(clock.now()).toBe(T0);
    db.exec(SCHEMA_V2);

    const insertExecution = db.prepare(`
      INSERT INTO executions (id, workflow_name, created_at, status, attempts, next_attempt_at, lease_token, lease_expires_at)
      VALUES (?, 'pedido', ${T0}, ?, ?, ?, ?, ?)
    `);
    const insertEvent = db.prepare(`INSERT INTO events VALUES (?, ?, ?, ?, ?, ${T0})`);
    const insert = (id: string, row: readonly unknown[], events: readonly (readonly [type: string, stepKey?: string | undefined, payload?: string])[]) => {
      insertExecution.run(id, ...row);
      const stepA = [['STEP_STARTED', 'a'], ['STEP_COMPLETED', 'a', '7']] as const;
      const started = [['WORKFLOW_STARTED'], ['ATTEMPT_STARTED', undefined, '{"attempt":1,"leaseToken":1}']] as const;
      for (const [index, [type, stepKey, payload]] of [...started, ...stepA, ...events].entries()) {
        insertEvent.run(id, index + 1, type, stepKey ?? null, payload ?? null);
      }
    };
    // O worker morreu dentro de `b`, e o lease ainda não venceu.
    insert('no-meio-do-passo', ['PENDING', 1, T0, 1, LEASE_END], [['STEP_STARTED', 'b']]);
    insert(
      'nova-tentativa',
      ['PENDING', 1, RETRY_AT, 1, null],
      [['STEP_STARTED', 'b'], ['ATTEMPT_FAILED', undefined, failed('Error', RETRY_AT)]],
    );
    insert(
      'dead-letter',
      ['DEAD_LETTER', 1, T0, 1, null],
      [
        ['STEP_STARTED', 'b'],
        ['ATTEMPT_FAILED', undefined, failed('PermanentError', null)],
        ['WORKFLOW_DEAD_LETTERED'],
      ],
    );
    insert(
      'concluida',
      ['COMPLETED', 1, T0, 1, null],
      [['STEP_STARTED', 'b'], ['STEP_COMPLETED', 'b', '8'], ['WORKFLOW_COMPLETED', undefined, '15']],
    );
  });

  it('não altera o histórico nem o estado da fila de nenhuma execução', () => {
    const read = () => [
      db
        .prepare(`
          SELECT id, workflow_name, created_at, status, attempts, next_attempt_at, lease_token, lease_expires_at
          FROM executions ORDER BY id
        `)
        .all(),
      db.prepare('SELECT * FROM events ORDER BY execution_id, seq').all(),
    ];
    const before = read();

    createSqliteStore(db);

    expect(read()).toEqual(before);
    expect(db.pragma('user_version', { simple: true })).toBe(3);
    expect(db.prepare('SELECT count(*) FROM executions WHERE wait_key IS NOT NULL').pluck().get()).toBe(0);
  });

  it('cada execução continua de onde parou e na hora em que continuaria', async () => {
    const store = createSqliteStore(db, { now: clock.now });
    const reran = vi.fn();
    const executed: string[] = [];
    const pedido = workflow('pedido', async ({ step }) => {
      const a = await step('a', (): number => {
        reran();
        return 0;
      });
      return a + (await step('b', () => executed.push(String(clock.now())) && 8));
    });
    const worker = createWorker(store, [pedido], { sleep: clock.sleep });

    await expect(worker.runOnce()).resolves.toBe('idle');
    clock.freeze(LEASE_END - T0);
    await expect(worker.runOnce()).resolves.toBe('completed');
    await expect(worker.runOnce()).resolves.toBe('idle');
    clock.freeze(RETRY_AT - LEASE_END);
    await expect(worker.runOnce()).resolves.toBe('completed');
    await expect(worker.runOnce()).resolves.toBe('idle');
    store.requeue('dead-letter');
    await expect(worker.runOnce()).resolves.toBe('completed');

    expect(executed).toEqual([LEASE_END, RETRY_AT, RETRY_AT].map(String));
    expect(reran).not.toHaveBeenCalled();
    for (const id of ['no-meio-do-passo', 'nova-tentativa', 'dead-letter', 'concluida']) {
      await expect(runExecution(store, pedido, id)).resolves.toBe(15);
    }
  });

  it('uma execução antiga pode esperar por tempo e por sinal', async () => {
    const store = createSqliteStore(db, { now: clock.now });
    const pedido = workflow('pedido', async ({ step, sleep, waitForSignal }) => {
      await step('a', () => 0);
      await step('b', () => 0);
      await sleep('pausa', 1_000);
      return waitForSignal('aprovacao');
    });
    const worker = createWorker(store, [pedido], { sleep: clock.sleep });
    clock.freeze(LEASE_END - T0);

    await expect(worker.runOnce()).resolves.toBe('suspended');
    sendSignal(store, 'no-meio-do-passo', 'aprovacao', 'sim');
    clock.freeze(1_000);
    await expect(worker.runOnce()).resolves.toBe('completed');

    await expect(runExecution(store, pedido, 'no-meio-do-passo')).resolves.toEqual({ received: true, value: 'sim' });
  });
});

describe('proteções que a versão 3 acrescentou', () => {
  let store: ReturnType<typeof createSqliteStore>;

  beforeEach(() => {
    store = createSqliteStore(db);
    startExecution(store, workflow('pedido', async () => {}), undefined, { executionId: 'exec-1' });
  });

  it('o banco recusa uma execução que espera e tem lease ao mesmo tempo', () => {
    expect(() => db.exec("UPDATE executions SET wait_key = 'a', lease_expires_at = 1")).toThrow(/CHECK/);
  });

  it.each(['WAIT_STARTED', 'WAIT_COMPLETED'] as const)('o banco recusa um segundo %s da mesma espera', (type) => {
    store.appendEvent('exec-1', 2, { type, stepKey: 'a', payload: '{"kind":"sleep","until":1}' });

    expect(() =>
      store.appendEvent('exec-1', 3, { type, stepKey: 'a', payload: '{"kind":"sleep","until":2}' }),
    ).toThrow(expect.objectContaining({ name: 'HistoryConflictError' }));
    expect(readHistory(store, 'exec-1')).toEqual(['WORKFLOW_STARTED', `${type} a`]);
  });

  it.each([
    ['UPDATE', "UPDATE signals SET payload = 'false'"],
    ['DELETE', 'DELETE FROM signals'],
    [
      'INSERT OR REPLACE',
      "INSERT OR REPLACE INTO signals (execution_id, signal_key, payload, created_at) VALUES ('exec-1', 'a', 'false', 0)",
    ],
  ])('o banco recusa %s em um sinal já aceito', (_name, sql) => {
    sendSignal(store, 'exec-1', 'a', true);

    expect(() => db.exec(sql)).toThrow(/append-only/);
    expect(db.prepare('SELECT payload FROM signals').pluck().all()).toEqual(['true']);
  });
});
