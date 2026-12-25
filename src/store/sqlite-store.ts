import Database from 'better-sqlite3';
import { ExecutionAlreadyExistsError, HistoryConflictError } from '../core/errors.js';
import type { Payload } from '../core/serialization.js';
import type { ExecutionEvent, ExecutionStore, NewExecution } from '../core/store.js';
import type { SqliteDatabase } from './database.js';
import { migrate } from './schema.js';

export interface SqliteStoreOptions {
  /** Relógio usado em `created_at`, em milissegundos. Padrão: `Date.now`. */
  readonly now?: () => number;
}

interface EventRow {
  readonly type: string;
  /** Só é NULL nos eventos de workflow, em que não é lido. */
  readonly step_key: string;
  readonly payload: Payload;
}

/**
 * Cria o armazenamento de execuções sobre uma conexão aberta por `openDatabase`, aplicando o schema.
 *
 * Quem chama continua dono da conexão e deve fechá-la.
 */
export function createSqliteStore(db: SqliteDatabase, options: SqliteStoreOptions = {}): ExecutionStore {
  const now = options.now ?? Date.now;
  migrate(db);

  const insertExecution = db.prepare('INSERT INTO executions (id, workflow_name, created_at) VALUES (?, ?, ?)');
  const selectWorkflowName = db
    .prepare<[string], string>('SELECT workflow_name FROM executions WHERE id = ?')
    .pluck();
  const insertEvent = db.prepare(
    'INSERT INTO events (execution_id, seq, type, step_key, payload, created_at) VALUES (?, ?, ?, ?, ?, ?)',
  );
  const selectEvents = db.prepare<[string], EventRow>(
    'SELECT type, step_key, payload FROM events WHERE execution_id = ? ORDER BY seq',
  );

  function appendEvent(executionId: string, seq: number, event: ExecutionEvent): void {
    const stepKey = 'stepKey' in event ? event.stepKey : null;
    const payload = 'payload' in event ? event.payload : null;
    try {
      insertEvent.run(executionId, seq, event.type, stepKey, payload, now());
    } catch (error) {
      if (isUniqueViolation(error)) throw new HistoryConflictError(executionId, { cause: error });
      throw error;
    }
  }

  const createExecution = db.transaction(({ id, workflowName, input }: NewExecution) => {
    try {
      insertExecution.run(id, workflowName, now());
    } catch (error) {
      if (isUniqueViolation(error)) throw new ExecutionAlreadyExistsError(id);
      throw error;
    }
    appendEvent(id, 1, { type: 'WORKFLOW_STARTED', payload: input });
  });

  return {
    createExecution: (execution) => createExecution.immediate(execution),
    loadExecution(executionId) {
      const workflowName = selectWorkflowName.get(executionId);
      if (workflowName === undefined) return undefined;
      return { workflowName, events: selectEvents.all(executionId).map(toEvent) };
    },
    appendEvent,
  };
}

function toEvent({ type, step_key: stepKey, payload }: EventRow): ExecutionEvent {
  switch (type) {
    case 'WORKFLOW_STARTED':
    case 'WORKFLOW_COMPLETED':
      return { type, payload };
    case 'STEP_STARTED':
      return { type, stepKey };
    case 'STEP_COMPLETED':
      return { type, stepKey, payload };
    default:
      throw new Error(`Tipo de evento desconhecido no histórico: "${type}".`);
  }
}

function isUniqueViolation(error: unknown): boolean {
  return (
    error instanceof Database.SqliteError &&
    (error.code === 'SQLITE_CONSTRAINT_PRIMARYKEY' || error.code === 'SQLITE_CONSTRAINT_UNIQUE')
  );
}
