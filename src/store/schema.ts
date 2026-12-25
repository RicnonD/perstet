import type { SqliteDatabase } from './database.js';

/**
 * Migrações em ordem. O `user_version` do banco guarda quantas já foram aplicadas, então uma migração
 * publicada não muda mais: alterações no schema entram como um novo item no fim da lista.
 */
const MIGRATIONS: readonly string[] = [
  `
  CREATE TABLE executions (
    id            TEXT    NOT NULL PRIMARY KEY,
    workflow_name TEXT    NOT NULL,
    created_at    INTEGER NOT NULL
  ) STRICT;

  -- Histórico append-only. payload NULL representa undefined; o texto 'null' representa null.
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
  `,
];

/** Cria ou atualiza o schema. Se qualquer parte falhar, o banco fica como estava. */
export function migrate(db: SqliteDatabase): void {
  // IMMEDIATE: se dois processos abrirem um banco novo juntos, o segundo espera e lê a versão já atualizada.
  db.transaction(() => {
    const version = db.pragma('user_version', { simple: true }) as number;
    if (version > MIGRATIONS.length) {
      throw new Error(
        `O banco "${db.name}" está na versão ${version} do schema, mas este motor só conhece até a ${MIGRATIONS.length}.`,
      );
    }
    for (const migration of MIGRATIONS.slice(version)) db.exec(migration);
    db.pragma(`user_version = ${MIGRATIONS.length}`);
  }).immediate();
}
