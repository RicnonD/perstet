import { statSync } from 'node:fs';
import Database from 'better-sqlite3';
import type { ExecutionEvent } from '../core/store.js';
import type { AttemptFailed, Failure } from '../worker/queue.js';
import type { SqliteDatabase } from './database.js';
import { SCHEMA_VERSION } from './schema.js';
import { type EventRow, toEvent } from './sqlite-store.js';

export interface ExecutionSummary {
  readonly id: string;
  readonly workflowName: string;
  /** `PENDING` inclui a execução em andamento: quem diz se ela tem dono é `leaseExpiresAt`. */
  readonly status: 'PENDING' | 'COMPLETED' | 'DEAD_LETTER';
  readonly createdAt: number;
  readonly nextAttemptAt: number;
  /** `null` se nenhum worker está com a execução. */
  readonly leaseExpiresAt: number | null;
}

export interface TimelineEntry {
  readonly seq: number;
  readonly at: number;
  readonly event: ExecutionEvent;
}

export interface ExecutionDetails extends ExecutionSummary {
  readonly timeline: readonly TimelineEntry[];
}

export interface DeadLetter {
  readonly id: string;
  readonly workflowName: string;
  readonly failedAt: number;
  /** A falha que tirou a execução da fila. */
  readonly failure: Failure;
}

/** Consulta um banco do motor sem alterá-lo (ADR 0007). Quem abre deve fechar. */
export interface ExecutionReader {
  /** Todas as execuções, na ordem em que foram criadas. */
  listExecutions(): ExecutionSummary[];
  findExecution(executionId: string): ExecutionDetails | undefined;
  /** As execuções em `DEAD_LETTER`, começando pela que espera há mais tempo. */
  listDeadLetters(): DeadLetter[];
  close(): void;
}

/** O caminho não leva a um banco que este motor saiba ler. */
export class UnreadableDatabaseError extends Error {
  override readonly name = 'UnreadableDatabaseError';
}

const SUMMARY_COLUMNS = `
  id, workflow_name AS workflowName, status, created_at AS createdAt, next_attempt_at AS nextAttemptAt,
  lease_expires_at AS leaseExpiresAt
`;

/**
 * Abre um banco existente só para leitura. Ao contrário de `openDatabase` com `createSqliteStore`, não cria o
 * arquivo, não ativa o WAL e não migra o schema.
 *
 * @throws {UnreadableDatabaseError} se não há um banco deste motor em `path`, ou se o schema é de outra versão.
 */
export function openReader(path: string): ExecutionReader {
  // Também recusa '' e ':memory:', que o SQLite trataria como um banco novo.
  const file = statSync(path, { throwIfNoEntry: false });
  if (file === undefined) throw new UnreadableDatabaseError(`Não existe um banco em "${path}".`);
  if (!file.isFile()) throw new UnreadableDatabaseError(`"${path}" não é um arquivo.`);

  const db = new Database(path, { readonly: true });
  try {
    assertEngineSchema(db, path);
    return createReader(db);
  } catch (error) {
    db.close();
    throw error;
  }
}

function assertEngineSchema(db: SqliteDatabase, path: string): void {
  const foreign = `"${path}" não é um banco deste motor.`;
  let tables: number;
  try {
    tables = db
      .prepare<[], number>(
        "SELECT count(*) FROM sqlite_schema WHERE type = 'table' AND name IN ('executions', 'events')",
      )
      .pluck()
      .get() as number;
  } catch (error) {
    if (!(error instanceof Database.SqliteError) || error.code !== 'SQLITE_NOTADB') throw error;
    throw new UnreadableDatabaseError(foreign, { cause: error });
  }
  // Só o número não basta: outro programa também pode usar `user_version`.
  if (tables !== 2) throw new UnreadableDatabaseError(foreign);

  const version = db.pragma('user_version', { simple: true }) as number;
  if (version === SCHEMA_VERSION) return;
  const advice =
    version < SCHEMA_VERSION ? 'Um worker desta versão atualiza o banco ao abri-lo.' : 'Atualize o motor.';
  throw new UnreadableDatabaseError(
    `"${path}" está na versão ${version} do schema, e esta consulta lê a ${SCHEMA_VERSION}. ${advice}`,
  );
}

function createReader(db: SqliteDatabase): ExecutionReader {
  const selectExecutions = db.prepare<[], ExecutionSummary>(`SELECT ${SUMMARY_COLUMNS} FROM executions ORDER BY rowid`);
  const selectExecution = db.prepare<[string], ExecutionSummary>(
    `SELECT ${SUMMARY_COLUMNS} FROM executions WHERE id = ?`,
  );
  const selectEvents = db.prepare<[string], EventRow & { readonly seq: number; readonly created_at: number }>(
    'SELECT seq, type, step_key, payload, created_at FROM events WHERE execution_id = ? ORDER BY seq',
  );
  const selectDeadLetters = db.prepare<[], Omit<DeadLetter, 'failure'> & { readonly payload: string }>(`
    SELECT executions.id, workflow_name AS workflowName, failed.created_at AS failedAt, failed.payload
    FROM executions JOIN events AS failed ON failed.execution_id = executions.id
    WHERE status = 'DEAD_LETTER' AND failed.seq = (
      SELECT max(seq) FROM events WHERE execution_id = executions.id AND type = 'ATTEMPT_FAILED'
    )
    ORDER BY failed.created_at, executions.rowid
  `);

  // Em uma transação, para que o estado e o histórico sejam do mesmo instante.
  const findExecution = db.transaction((executionId: string): ExecutionDetails | undefined => {
    const execution = selectExecution.get(executionId);
    if (execution === undefined) return undefined;
    const timeline = selectEvents
      .all(executionId)
      .map((row) => ({ seq: row.seq, at: row.created_at, event: toEvent(row) }));
    return { ...execution, timeline };
  });

  return {
    listExecutions: () => selectExecutions.all(),
    findExecution: (executionId) => findExecution(executionId),
    listDeadLetters: () =>
      selectDeadLetters
        .all()
        .map(({ payload, ...execution }) => ({ ...execution, failure: (JSON.parse(payload) as AttemptFailed).error })),
    close: () => {
      db.close();
    },
  };
}
