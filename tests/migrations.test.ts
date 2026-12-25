import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runExecution } from '../src/core/run.js';
import { workflow } from '../src/core/workflow.js';
import { openDatabase, type SqliteDatabase } from '../src/store/database.js';
import { createSqliteStore } from '../src/store/sqlite-store.js';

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

describe('migração da versão 1 para a 2', () => {
  let db: SqliteDatabase;

  beforeEach(() => {
    db = openDatabase(':memory:');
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

  afterEach(() => {
    db.close();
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
    expect(db.pragma('user_version', { simple: true })).toBe(2);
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
