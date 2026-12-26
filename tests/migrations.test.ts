import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { purgeHistory } from '../src/core/purge.js';
import { runExecution, startExecution } from '../src/core/run.js';
import { sendSignal } from '../src/core/signal.js';
import type { ExecutionStore } from '../src/core/store.js';
import { workflow } from '../src/core/workflow.js';
import { openDatabase, type SqliteDatabase } from '../src/store/database.js';
import { SCHEMA_VERSION } from '../src/store/schema.js';
import { createSqliteStore, type EventRow, toEvent } from '../src/store/sqlite-store.js';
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

/** O que a versão 3 acrescentou. Também é uma cópia. */
const SCHEMA_V3 = `
  ${SCHEMA_V2}
  ALTER TABLE executions ADD COLUMN wait_key TEXT CHECK (wait_key IS NULL OR lease_expires_at IS NULL);
  CREATE UNIQUE INDEX events_wait_once
    ON events (execution_id, step_key, type) WHERE type IN ('WAIT_STARTED', 'WAIT_COMPLETED');
  CREATE TABLE signals (
    execution_id TEXT    NOT NULL REFERENCES executions (id),
    signal_key   TEXT    NOT NULL,
    payload      TEXT,
    created_at   INTEGER NOT NULL,
    PRIMARY KEY (execution_id, signal_key)
  ) STRICT;
  CREATE TRIGGER signals_reject_update BEFORE UPDATE ON signals
    BEGIN SELECT RAISE(ABORT, 'signals é append-only'); END;
  CREATE TRIGGER signals_reject_delete BEFORE DELETE ON signals
    BEGIN SELECT RAISE(ABORT, 'signals é append-only'); END;
  PRAGMA user_version = 3;
`;

/** O que a versão 4 acrescentou. Também é uma cópia. */
const SCHEMA_V4 = `
  ${SCHEMA_V3}
  ALTER TABLE executions RENAME COLUMN workflow_name TO workflow;
  ALTER TABLE executions ADD COLUMN workflow_version INTEGER NOT NULL DEFAULT 1 CHECK (workflow_version >= 1);
  DROP INDEX executions_pending;
  CREATE INDEX executions_ready ON executions (workflow, workflow_version, next_attempt_at) WHERE status = 'PENDING';
  PRAGMA user_version = 4;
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
    const read = (workflowColumn: string) => [
      db
        .prepare(`
          SELECT id, ${workflowColumn} AS workflow, created_at, status, attempts, next_attempt_at, lease_token, lease_expires_at
          FROM executions ORDER BY id
        `)
        .all(),
      db.prepare('SELECT * FROM events ORDER BY execution_id, seq').all(),
    ];
    const before = read('workflow_name');

    createSqliteStore(db);

    expect(read('workflow')).toEqual(before);
    expect(db.pragma('user_version', { simple: true })).toBe(SCHEMA_VERSION);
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

describe('banco da versão 3', () => {
  const T0 = 1_000_000;
  const LEASE_END = T0 + 30_000;
  const WAKE_AT = T0 + 40_000;
  const RETRY_AT = T0 + 50_000;
  const NEVER = Number.MAX_SAFE_INTEGER;
  const wait = (kind: 'sleep' | 'signal', until: number | null) => JSON.stringify({ kind, until });
  const failed = (name: string, retryAt: number | null) =>
    JSON.stringify({ attempt: 1, error: { name, message: 'gravado pela versão 3' }, retryAt });

  let clock: ManualClock;

  beforeEach(() => {
    clock = new ManualClock();
    expect(clock.now()).toBe(T0);
    db.exec(SCHEMA_V3);

    const insertExecution = db.prepare(`
      INSERT INTO executions
        (id, workflow_name, created_at, status, attempts, next_attempt_at, lease_token, lease_expires_at, wait_key)
      VALUES (?, 'pedido', ${T0}, ?, ?, ?, ?, ?, ?)
    `);
    const insertEvent = db.prepare(`INSERT INTO events VALUES (?, ?, ?, ?, ?, ${T0})`);
    type OldEvent = readonly [type: string, stepKey?: string | undefined, payload?: string];
    const insert = (id: string, state: readonly unknown[], events: readonly OldEvent[]) => {
      insertExecution.run(id, ...state);
      for (const [index, [type, stepKey, payload]] of [['WORKFLOW_STARTED'] as OldEvent, ...events].entries()) {
        insertEvent.run(id, index + 1, type, stepKey ?? null, payload ?? null);
      }
    };
    const attempt: OldEvent = ['ATTEMPT_STARTED', undefined, '{"attempt":1,"leaseToken":1}'];
    const stepA: readonly OldEvent[] = [['STEP_STARTED', 'a'], ['STEP_COMPLETED', 'a', '7']];
    const slept: readonly OldEvent[] = [['WAIT_STARTED', 'pausa', wait('sleep', T0)], ['WAIT_COMPLETED', 'pausa']];
    const answered: readonly OldEvent[] = [
      ['WAIT_STARTED', 'aprovacao', wait('signal', null)],
      ['WAIT_COMPLETED', 'aprovacao', '{"received":true,"value":1}'],
    ];

    insert('na-fila', ['PENDING', 0, T0, 0, null, null], []);
    // O worker morreu dentro de `b`, e o lease ainda não venceu.
    insert('em-andamento', ['PENDING', 1, T0, 1, LEASE_END, null], [attempt, ...stepA, ...slept, ...answered, ['STEP_STARTED', 'b']]);
    insert(
      'em-espera',
      ['PENDING', 0, WAKE_AT, 1, null, 'pausa'],
      [attempt, ...stepA, ['WAIT_STARTED', 'pausa', wait('sleep', WAKE_AT)], ['ATTEMPT_SUSPENDED']],
    );
    insert(
      'a-espera-de-sinal',
      ['PENDING', 0, NEVER, 1, null, 'aprovacao'],
      [attempt, ...stepA, ...slept, ['WAIT_STARTED', 'aprovacao', wait('signal', null)], ['ATTEMPT_SUSPENDED']],
    );
    insert(
      'nova-tentativa',
      ['PENDING', 1, RETRY_AT, 1, null, null],
      [attempt, ...stepA, ...slept, ...answered, ['STEP_STARTED', 'b'], ['ATTEMPT_FAILED', undefined, failed('Error', RETRY_AT)]],
    );
    insert(
      'dead-letter',
      ['DEAD_LETTER', 1, T0, 1, null, null],
      [
        attempt,
        ...stepA,
        ...slept,
        ...answered,
        ['STEP_STARTED', 'b'],
        ['ATTEMPT_FAILED', undefined, failed('PermanentError', null)],
        ['WORKFLOW_DEAD_LETTERED'],
      ],
    );
    insert(
      'concluida',
      ['COMPLETED', 1, T0, 1, null, null],
      [attempt, ...stepA, ...slept, ...answered, ['STEP_STARTED', 'b'], ['STEP_COMPLETED', 'b', '8'], ['WORKFLOW_COMPLETED', undefined, '16']],
    );
  });

  /** O código de quem usa a biblioteca, como já era: sem declarar versão. */
  function undeclared(onStep: (key: string) => void = () => {}) {
    return workflow('pedido', async ({ step, sleep, waitForSignal }) => {
      const a = await step('a', () => {
        onStep('a');
        return 7;
      });
      await sleep('pausa', 0);
      const answer = await waitForSignal<number>('aprovacao');
      const b = await step('b', () => {
        onStep('b');
        return 8;
      });
      return a + b + (answer.received ? answer.value : 0);
    });
  }

  it('todas as execuções passam a ser da versão 1, e nada mais muda', () => {
    const read = (workflowColumn: string) => [
      db
        .prepare(`
          SELECT id, ${workflowColumn} AS workflow, created_at, status, attempts, next_attempt_at, lease_token,
            lease_expires_at, wait_key
          FROM executions ORDER BY id
        `)
        .all(),
      db.prepare('SELECT * FROM events ORDER BY execution_id, seq').all(),
    ];
    const before = read('workflow_name');

    createSqliteStore(db);

    expect(read('workflow')).toEqual(before);
    expect(db.prepare('SELECT DISTINCT workflow_version FROM executions').pluck().all()).toEqual([1]);
    expect(db.pragma('user_version', { simple: true })).toBe(SCHEMA_VERSION);
  });

  it('cada execução continua de onde parou, na hora certa e sem mudar o código do workflow', async () => {
    const store = createSqliteStore(db, { now: clock.now });
    const executed: string[] = [];
    const pedido = undeclared((key) => executed.push(`${key} em ${clock.now() - T0}`));
    const worker = createWorker(store, [pedido], { sleep: clock.sleep });
    for (const id of ['na-fila', 'em-espera', 'a-espera-de-sinal']) sendSignal(store, id, 'aprovacao', 1);
    store.requeue('dead-letter');
    const drain = async () => {
      while ((await worker.runOnce()) !== 'idle');
      return db
        .prepare<[], string>("SELECT id FROM executions WHERE status = 'PENDING' ORDER BY id")
        .pluck()
        .all();
    };

    await expect(drain()).resolves.toEqual(['em-andamento', 'em-espera', 'nova-tentativa']);
    clock.freeze(LEASE_END - T0);
    await expect(drain()).resolves.toEqual(['em-espera', 'nova-tentativa']);
    clock.freeze(WAKE_AT - LEASE_END);
    await expect(drain()).resolves.toEqual(['nova-tentativa']);
    clock.freeze(RETRY_AT - WAKE_AT);
    await expect(drain()).resolves.toEqual([]);

    // `a` só roda na execução que nunca tinha começado.
    expect(executed.filter((entry) => entry.startsWith('a '))).toEqual(['a em 0']);
    expect(executed.filter((entry) => entry.startsWith('b '))).toEqual([
      ...Array(3).fill('b em 0'),
      'b em 30000',
      'b em 40000',
      'b em 50000',
    ]);
    for (const id of db.prepare<[], string>('SELECT id FROM executions').pluck().all()) {
      await expect(runExecution(store, pedido, id)).resolves.toBe(16);
    }
  });

  it('nenhuma delas é entregue a um worker que só conhece a versão nova', async () => {
    const store = createSqliteStore(db, { now: clock.now });
    store.requeue('dead-letter');
    clock.freeze(RETRY_AT);

    const onlyNew = createWorker(store, [workflow('pedido', async () => 'novo', { version: 2 })]);

    await expect(onlyNew.runOnce()).resolves.toBe('idle');
  });
});

describe('worker da versão 3 com o banco aberto durante a migração', () => {
  let directory: string;
  let old: SqliteDatabase;
  let current: SqliteDatabase;

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'dee-migrations-'));
    old = openDatabase(join(directory, 'test.db'));
    old.exec(SCHEMA_V3);
    old.exec(`
      INSERT INTO executions (id, workflow_name, created_at, attempts, lease_token, lease_expires_at)
        VALUES ('em-andamento', 'pedido', 0, 1, 1, 30000);
      INSERT INTO events VALUES
        ('em-andamento', 1, 'WORKFLOW_STARTED', NULL, NULL, 0),
        ('em-andamento', 2, 'ATTEMPT_STARTED', NULL, '{"attempt":1,"leaseToken":1}', 0);
    `);
    current = openDatabase(join(directory, 'test.db'));
  });

  afterEach(() => {
    old.close();
    current.close();
    rmSync(directory, { recursive: true });
  });

  it('não pega mais nenhuma execução nem cria outra: os comandos dele falham em vez de ignorar a versão', () => {
    // Cópias dos comandos publicados na versão 3, preparados antes da migração.
    const selectAvailable = old.prepare<[{ now: number; workflowNames: string }]>(`
      SELECT * FROM executions
      WHERE status = 'PENDING'
        AND next_attempt_at <= @now
        AND (lease_expires_at IS NULL OR lease_expires_at <= @now)
        AND workflow_name IN (SELECT value FROM json_each(@workflowNames))
      ORDER BY next_attempt_at, rowid
      LIMIT 1
    `);
    const insertExecution = old.prepare(
      'INSERT INTO executions (id, workflow_name, created_at, next_attempt_at) VALUES (?, ?, ?, ?)',
    );
    const filter = { now: 0, workflowNames: '["pedido"]' };
    expect(selectAvailable.get(filter)).toBeUndefined();

    const store = createSqliteStore(current, { now: () => 0 });
    startExecution(store, workflow('pedido', async () => {}, { version: 2 }), undefined, { executionId: 'nova' });

    expect(() => selectAvailable.get(filter)).toThrow(/no such column: workflow_name/);
    expect(() => insertExecution.run('do-antigo', 'pedido', 0, 0)).toThrow(/no column named workflow_name/);
  });

  it('termina a execução que já estava com ele', () => {
    const extendLease = old.prepare(`
      UPDATE executions SET lease_expires_at = ?
      WHERE id = ? AND lease_token = ? AND lease_expires_at IS NOT NULL
    `);
    const insertEvent = old.prepare(
      'INSERT INTO events (execution_id, seq, type, step_key, payload, created_at) VALUES (?, ?, ?, ?, ?, ?)',
    );
    const markCompleted = old.prepare(
      "UPDATE executions SET status = 'COMPLETED', lease_expires_at = NULL WHERE id = ?",
    );

    const store = createSqliteStore(current, { now: () => 0 });

    expect(extendLease.run(60_000, 'em-andamento', 1).changes).toBe(1);
    insertEvent.run('em-andamento', 3, 'WORKFLOW_COMPLETED', null, '"ok"', 0);
    markCompleted.run('em-andamento');
    expect(store.loadExecution('em-andamento')?.events.at(-1)).toEqual({ type: 'WORKFLOW_COMPLETED', payload: '"ok"' });
  });
});

describe('banco da versão 4', () => {
  const T0 = 1_000_000;
  const LEASE_END = T0 + 30_000;
  const NEVER = Number.MAX_SAFE_INTEGER;
  const DAY = 24 * 60 * 60 * 1000;

  let clock: ManualClock;

  beforeEach(() => {
    clock = new ManualClock();
    expect(clock.now()).toBe(T0);
    db.exec(SCHEMA_V4);

    const insertExecution = db.prepare(`
      INSERT INTO executions
        (id, workflow, workflow_version, created_at, status, attempts, next_attempt_at, lease_token, lease_expires_at, wait_key)
      VALUES (?, 'pedido', ?, ${T0 - DAY}, ?, ?, ?, ?, ?, ?)
    `);
    const insertEvent = db.prepare('INSERT INTO events VALUES (?, ?, ?, ?, ?, ?)');
    type OldEvent = readonly [type: string, stepKey?: string | undefined, payload?: string];
    const insert = (id: string, state: readonly unknown[], events: readonly OldEvent[]) => {
      insertExecution.run(id, ...state);
      for (const [index, [type, stepKey, payload]] of [['WORKFLOW_STARTED'] as OldEvent, ...events].entries()) {
        insertEvent.run(id, index + 1, type, stepKey ?? null, payload ?? null, T0);
      }
    };
    const attempt: OldEvent = ['ATTEMPT_STARTED', undefined, '{"attempt":1,"leaseToken":1}'];
    const waiting: OldEvent = ['WAIT_STARTED', 'aprovacao', '{"kind":"signal","until":null}'];
    const answered: OldEvent = ['WAIT_COMPLETED', 'aprovacao', '{"received":true,"value":7}'];

    insert('na-fila', [1, 'PENDING', 0, T0, 0, null, null], []);
    insert('em-andamento', [1, 'PENDING', 1, T0, 1, LEASE_END, null], [attempt, waiting, answered, ['STEP_STARTED', 'a']]);
    insert('a-espera', [1, 'PENDING', 0, NEVER, 1, null, 'aprovacao'], [attempt, waiting, ['ATTEMPT_SUSPENDED']]);
    insert(
      'dead-letter',
      [1, 'DEAD_LETTER', 1, T0, 1, null, null],
      [
        attempt,
        ['ATTEMPT_FAILED', undefined, '{"attempt":1,"error":{"name":"Error","message":"da versão 4"},"retryAt":null}'],
        ['WORKFLOW_DEAD_LETTERED'],
      ],
    );
    for (const [id, version] of [['concluida', 1], ['concluida-v2', 2]] as const) {
      insert(
        id,
        [version, 'COMPLETED', 1, T0, 1, null, null],
        [attempt, waiting, answered, ['STEP_STARTED', 'a'], ['STEP_COMPLETED', 'a', '1'], ['WORKFLOW_COMPLETED', undefined, '8']],
      );
    }
    db.exec(`
      INSERT INTO signals VALUES
        ('em-andamento', 'aprovacao', '7', ${T0}), ('concluida', 'aprovacao', '7', ${T0}), ('dead-letter', 'extra', NULL, ${T0})
    `);
  });

  const pedido = workflow('pedido', async ({ step, waitForSignal }) => {
    const answer = await waitForSignal<number>('aprovacao');
    return (answer.received ? answer.value : 0) + (await step('a', () => 1));
  });

  it('nada muda nas execuções, no histórico nem nos sinais, e nenhuma nasce limpa', () => {
    const read = () => [
      db
        .prepare(`
          SELECT id, workflow, workflow_version, created_at, status, attempts, next_attempt_at, lease_token,
            lease_expires_at, wait_key
          FROM executions ORDER BY rowid
        `)
        .all(),
      db.prepare('SELECT * FROM events ORDER BY execution_id, seq').all(),
      db.prepare('SELECT * FROM signals ORDER BY rowid').all(),
    ];
    const before = read();

    createSqliteStore(db);

    expect(read()).toEqual(before);
    expect(db.prepare('SELECT DISTINCT purged_at FROM executions').pluck().all()).toEqual([null]);
    expect(db.pragma('user_version', { simple: true })).toBe(5);
  });

  it('cada execução continua de onde parou', async () => {
    const store = createSqliteStore(db, { now: clock.now });
    const worker = createWorker(store, [pedido], { sleep: clock.sleep });
    store.requeue('dead-letter');
    for (const id of ['na-fila', 'a-espera', 'dead-letter']) sendSignal(store, id, 'aprovacao', 7);
    clock.freeze(LEASE_END - T0);

    while ((await worker.runOnce()) !== 'idle');

    for (const id of ['na-fila', 'em-andamento', 'a-espera', 'dead-letter', 'concluida']) {
      await expect(runExecution(store, pedido, id)).resolves.toBe(8);
    }
  });

  it('a limpeza alcança as que já estavam concluídas, e só elas', async () => {
    const store = createSqliteStore(db, { now: clock.now });
    clock.freeze(DAY + 1);

    await expect(purgeHistory(store, { olderThanMs: DAY })).resolves.toEqual({ purged: 2 });

    expect(db.prepare('SELECT id FROM executions WHERE purged_at IS NOT NULL').pluck().all()).toEqual([
      'concluida',
      'concluida-v2',
    ]);
    expect(db.prepare('SELECT DISTINCT execution_id FROM events ORDER BY 1').pluck().all()).toEqual([
      'a-espera',
      'dead-letter',
      'em-andamento',
      'na-fila',
    ]);
    expect(db.prepare('SELECT execution_id FROM signals ORDER BY 1').pluck().all()).toEqual(['dead-letter', 'em-andamento']);
  });
});

describe('processo da versão 4 com o banco aberto durante a limpeza', () => {
  let directory: string;
  let old: SqliteDatabase;
  let current: SqliteDatabase;
  /** Cópia do que a versão 4 usa para rodar uma execução sem worker, com os comandos preparados antes da migração. */
  let oldStore: ExecutionStore;

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'dee-migrations-'));
    old = openDatabase(join(directory, 'test.db'));
    old.exec(SCHEMA_V4);
    old.exec(`
      INSERT INTO executions (id, workflow, created_at, status) VALUES ('exec-1', 'pedido', 0, 'COMPLETED');
      INSERT INTO events VALUES
        ('exec-1', 1, 'WORKFLOW_STARTED', NULL, NULL, 0),
        ('exec-1', 2, 'STEP_STARTED', 'cobrar', NULL, 0),
        ('exec-1', 3, 'STEP_COMPLETED', 'cobrar', '"recibo"', 0),
        ('exec-1', 4, 'WORKFLOW_COMPLETED', NULL, '"recibo"', 0);
      INSERT INTO signals VALUES ('exec-1', 'aprovacao', 'true', 0);
    `);
    const selectExecution = old.prepare<[string], Record<string, unknown>>('SELECT * FROM executions WHERE id = ?');
    const selectEvents = old.prepare<[string], EventRow>(
      'SELECT type, step_key, payload FROM events WHERE execution_id = ? ORDER BY seq',
    );
    const insertEvent = old.prepare(
      'INSERT INTO events (execution_id, seq, type, step_key, payload, created_at) VALUES (?, ?, ?, ?, ?, ?)',
    );
    oldStore = {
      now: () => 1,
      loadExecution(id) {
        const execution = selectExecution.get(id);
        if (execution === undefined) return undefined;
        return {
          workflowName: String(execution['workflow']),
          workflowVersion: Number(execution['workflow_version']),
          // A versão 4 não conhece esta coluna, então não tem como avisar o núcleo.
          purgedAt: null,
          events: selectEvents.all(id).map(toEvent),
        };
      },
      appendEvent(id, seq, event) {
        const stepKey = 'stepKey' in event ? event.stepKey : null;
        const payload = 'payload' in event ? event.payload : null;
        old.transaction(() => insertEvent.run(id, seq, event.type, stepKey, payload, 1)).immediate();
      },
    } as ExecutionStore;
    current = openDatabase(join(directory, 'test.db'));
  });

  afterEach(() => {
    old.close();
    current.close();
    rmSync(directory, { recursive: true });
  });

  it('não recomeça uma execução limpa: o banco recusa o STEP_STARTED antes de o passo rodar', async () => {
    const charge = vi.fn(() => 'recibo');
    const pedido = workflow('pedido', ({ step }) => step('cobrar', charge));
    await expect(runExecution(oldStore, pedido, 'exec-1')).resolves.toBe('recibo');

    await purgeHistory(createSqliteStore(current, { now: () => 1 }), { olderThanMs: 0 });

    // Para a versão 4, é um histórico vazio de uma execução que ela não sabe que foi limpa.
    expect(oldStore.loadExecution('exec-1')?.events).toEqual([]);
    await expect(runExecution(oldStore, pedido, 'exec-1')).rejects.toThrow(/histórico desta execução foi apagado/);
    expect(charge).not.toHaveBeenCalled();
    expect(current.prepare('SELECT count(*) FROM events').pluck().get()).toBe(0);
  });

  it('também não grava uma espera nem a conclusão de um workflow sem passos', async () => {
    await purgeHistory(createSqliteStore(current, { now: () => 1 }), { olderThanMs: 0 });

    const waits = workflow('pedido', ({ sleep }) => sleep('pausa', 1_000));
    const empty = workflow('pedido', async () => 'outro resultado');

    await expect(runExecution(oldStore, waits, 'exec-1')).rejects.toThrow(/histórico desta execução foi apagado/);
    await expect(runExecution(oldStore, empty, 'exec-1')).rejects.toThrow(/histórico desta execução foi apagado/);
    expect(current.prepare('SELECT count(*) FROM events').pluck().get()).toBe(0);
  });

  it('não consegue criar outra execução com o mesmo ID', async () => {
    const insertExecution = old.prepare(
      'INSERT INTO executions (id, workflow, workflow_version, created_at, next_attempt_at) VALUES (?, ?, ?, ?, ?)',
    );

    await purgeHistory(createSqliteStore(current, { now: () => 1 }), { olderThanMs: 0 });

    expect(() => insertExecution.run('exec-1', 'pedido', 1, 1, 1)).toThrow(/UNIQUE/);
  });
});

describe('proteções que a versão 5 acrescentou', () => {
  const EVENT = "INSERT INTO events (execution_id, seq, type, created_at) VALUES ('limpa', 1, 'STEP_STARTED', 0)";
  const SIGNAL = "INSERT INTO signals (execution_id, signal_key, created_at) VALUES ('limpa', 'a', 0)";
  const count = (table: string, id: string) =>
    db.prepare(`SELECT count(*) FROM ${table} WHERE ${table === 'executions' ? 'id' : 'execution_id'} = ?`).pluck().get(id);
  const purgedAt = (id: string) => db.prepare('SELECT purged_at FROM executions WHERE id = ?').pluck().get(id);

  beforeEach(async () => {
    const store = createSqliteStore(db, { now: () => 1_000 });
    const pedido = workflow('pedido', ({ step }) => step('a', () => 1));
    for (const id of ['limpa', 'concluida', 'pendente', 'morta']) {
      startExecution(store, pedido, undefined, { executionId: id });
      sendSignal(store, id, 'aprovacao', true);
    }
    await runExecution(store, pedido, 'limpa');
    db.exec(`
      UPDATE executions SET purged_at = 2000 WHERE id = 'limpa';
      DELETE FROM events WHERE execution_id = 'limpa';
      DELETE FROM signals WHERE execution_id = 'limpa';
      UPDATE executions SET status = 'DEAD_LETTER' WHERE id = 'morta';
    `);
    await runExecution(store, pedido, 'concluida');
  });

  it.each(['pendente', 'morta'])('o banco recusa marcar como limpa uma execução %s', (id) => {
    expect(() => db.prepare('UPDATE executions SET purged_at = 1 WHERE id = ?').run(id)).toThrow(/CHECK/);
    expect(purgedAt(id)).toBeNull();
  });

  it.each(['PENDING', 'DEAD_LETTER'])('o banco recusa levar uma execução limpa para %s', (status) => {
    expect(() => db.prepare("UPDATE executions SET status = ? WHERE id = 'limpa'").run(status)).toThrow(/CHECK/);
  });

  it.each(['concluida', 'pendente', 'morta'])('o banco recusa apagar o histórico e os sinais de uma execução %s', (id) => {
    for (const table of ['events', 'signals']) {
      const before = count(table, id);
      expect(before).toBeGreaterThan(0);

      expect(() => db.prepare(`DELETE FROM ${table} WHERE execution_id = ?`).run(id)).toThrow(/append-only/);
      expect(count(table, id)).toBe(before);
    }
  });

  it('o banco recusa apagar eventos e sinais sem execução, o que só existe se alguém desligar a chave estrangeira', () => {
    db.pragma('foreign_keys = OFF');
    db.exec(EVENT.replace('limpa', 'orfa'));
    db.exec(SIGNAL.replace('limpa', 'orfa'));

    expect(() => db.exec("DELETE FROM events WHERE execution_id = 'orfa'")).toThrow(/append-only/);
    expect(() => db.exec("DELETE FROM signals WHERE execution_id = 'orfa'")).toThrow(/append-only/);
  });

  it.each([
    ['um evento', EVENT],
    ['um evento com INSERT OR REPLACE', EVENT.replace('INSERT', 'INSERT OR REPLACE')],
    ['um evento com INSERT OR IGNORE', EVENT.replace('INSERT', 'INSERT OR IGNORE')],
    ['um sinal', SIGNAL],
    ['um sinal com INSERT OR REPLACE', SIGNAL.replace('INSERT', 'INSERT OR REPLACE')],
  ])('o banco recusa gravar %s em uma execução limpa', (_name, sql) => {
    expect(() => db.exec(sql)).toThrow(/histórico desta execução foi apagado/);
    expect([count('events', 'limpa'), count('signals', 'limpa')]).toEqual([0, 0]);
  });

  it.each([
    ['desfazer', 'NULL'],
    ['trocar', '3000'],
  ])('o banco recusa %s a marca de limpeza', (_name, value) => {
    expect(() => db.exec(`UPDATE executions SET purged_at = ${value} WHERE id = 'limpa'`)).toThrow(/não pode ser desfeita/);
    expect(purgedAt('limpa')).toBe(2_000);
  });

  // Antes da limpeza, a chave estrangeira também impede. Aqui interessa a execução que já não tem histórico.
  it.each([
    ['apagar', "DELETE FROM executions WHERE id = 'limpa'"],
    [
      'substituir',
      "INSERT OR REPLACE INTO executions (id, workflow, workflow_version, created_at) VALUES ('limpa', 'pedido', 1, 0)",
    ],
    ['trocar o ID de', "UPDATE executions SET id = 'outra' WHERE id = 'limpa'"],
    ['trocar com OR REPLACE o ID de', "UPDATE OR REPLACE executions SET id = 'limpa' WHERE id = 'concluida'"],
  ])('o banco recusa %s uma execução limpa, o que deixaria o ID livre', (_name, sql) => {
    expect(() => db.exec(sql)).toThrow(/guarda o ID/);
    expect(count('executions', 'limpa')).toBe(1);
    expect(purgedAt('limpa')).toBe(2_000);
  });
});

describe('proteções que a versão 4 acrescentou', () => {
  it.each([0, -1])('o banco recusa a versão %d de um workflow', (version) => {
    const store = createSqliteStore(db);

    expect(() =>
      store.createExecution({ id: 'exec-1', workflowName: 'pedido', workflowVersion: version, input: null }),
    ).toThrow(/CHECK/);
    expect(store.loadExecution('exec-1')).toBeUndefined();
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
