import { randomUUID } from 'node:crypto';
import { startExecution } from '../../src/core/run.js';
import type { SqliteDatabase } from '../../src/store/database.js';
import { createSqliteStore } from '../../src/store/sqlite-store.js';
import { createWorker } from '../../src/worker/worker.js';
import type { Template } from './scenarios.js';
import type { RunEvidence, Totals } from './verify.js';
import { createWorkload } from './workload.js';

/** Janela medida, em milissegundos desde 1970, como o `created_at` dos eventos. Inclui `from` e exclui `until`. */
export interface MeasuredWindow {
  readonly from: number;
  readonly until: number;
}

/**
 * Deixa no banco as execuções concluídas e as da fila que `template` pede. O motor cria uma de cada, de verdade, e as
 * outras são cópias com outro ID: rodar 30 mil pelo motor levaria mais de dois minutos.
 */
export async function seed(db: SqliteDatabase, { history, queue }: Template): Promise<void> {
  const store = createSqliteStore(db);
  const workload = createWorkload();
  if (history > 0) {
    const completed = startExecution(store, workload, 1);
    await createWorker(store, [workload]).runOnce();
    cloneExecution(db, completed, history - 1);
  }
  if (queue > 0) cloneExecution(db, startExecution(store, workload, 1), queue - 1);
}

/** Copia todas as colunas, sem citar os nomes, para que uma migração nova não quebre a medição. */
function cloneExecution(db: SqliteDatabase, id: string, count: number): void {
  const insertClones = (table: string, idColumn: string) => {
    const columns = (db.pragma(`table_info(${table})`) as { readonly name: string }[]).map(({ name }) => name);
    const values = columns.map((name) => (name === idColumn ? 'clones.id' : `original.${name}`));
    db.prepare(`
      INSERT INTO ${table} (${columns.join(', ')})
      SELECT ${values.join(', ')} FROM clones CROSS JOIN ${table} AS original WHERE original.${idColumn} = ?
    `).run(id);
  };

  db.transaction(() => {
    db.exec('CREATE TEMP TABLE clones (id TEXT NOT NULL)');
    // UUIDs, como os do motor: IDs em sequência deixariam os índices mais compactos do que na prática.
    const insertId = db.prepare('INSERT INTO clones (id) VALUES (?)');
    for (let index = 0; index < count; index++) insertId.run(randomUUID());
    insertClones('executions', 'id');
    insertClones('events', 'execution_id');
    db.exec('DROP TABLE clones');
  }).immediate();
}

export function readTotals(db: SqliteDatabase): Totals {
  return db
    .prepare<[], Totals>(`
      SELECT
        count(*) AS executions,
        count(*) FILTER (WHERE status = 'COMPLETED') AS completed,
        (SELECT count(*) FROM events WHERE type = 'STEP_COMPLETED') AS completedSteps,
        (SELECT count(*) FROM events WHERE type = 'ATTEMPT_FAILED') AS failedAttempts,
        count(lease_expires_at) AS leased
      FROM executions
    `)
    .get() as Totals;
}

/** O que terminou na janela, pelo horário que o próprio banco registrou. */
export function readMeasured(db: SqliteDatabase, { from, until }: MeasuredWindow): RunEvidence['measured'] {
  return db
    .prepare<[number, number], RunEvidence['measured']>(`
      SELECT
        count(*) FILTER (WHERE type = 'WORKFLOW_COMPLETED') AS executions,
        count(*) FILTER (WHERE type = 'STEP_COMPLETED') AS steps
      FROM events WHERE created_at >= ? AND created_at < ?
    `)
    .get(from, until) as RunEvidence['measured'];
}
