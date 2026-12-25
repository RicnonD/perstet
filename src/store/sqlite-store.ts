import Database from 'better-sqlite3';
import {
  ExecutionAlreadyExistsError,
  ExecutionNotFoundError,
  HistoryConflictError,
  LeaseLostError,
  NotDeadLetteredError,
  StoreBusyError,
} from '../core/errors.js';
import type { Payload } from '../core/serialization.js';
import type { ExecutionEvent, ExecutionStore } from '../core/store.js';
import type {
  AcquireOptions,
  AttemptFailed,
  AttemptStarted,
  ExecutionQueue,
  Failure,
  Lease,
} from '../worker/queue.js';
import { isBusy, type SqliteDatabase } from './database.js';
import { migrate } from './schema.js';

export interface SqliteStoreOptions {
  /** Relógio usado em `created_at`, no lease e no backoff, em milissegundos. Padrão: `Date.now`. */
  readonly now?: () => number;
}

/** O histórico e a fila ficam no mesmo banco, porque cada gravação confere o lease na mesma transação. */
export interface SqliteStore extends ExecutionStore, ExecutionQueue {}

export interface EventRow {
  readonly type: string;
  /** Só é NULL nos eventos sem passo, em que não é lido. */
  readonly step_key: string;
  readonly payload: Payload;
}

interface ExecutionRow {
  readonly id: string;
  readonly workflow_name: string;
  readonly attempts: number;
  readonly lease_token: number;
  readonly lease_expires_at: number | null;
}

/**
 * Cria o armazenamento de execuções sobre uma conexão aberta por `openDatabase`, aplicando o schema.
 *
 * Quem chama continua dono da conexão e deve fechá-la.
 */
export function createSqliteStore(db: SqliteDatabase, options: SqliteStoreOptions = {}): SqliteStore {
  const now = options.now ?? Date.now;
  migrate(db);

  const insertExecution = db.prepare(
    'INSERT INTO executions (id, workflow_name, created_at, next_attempt_at) VALUES (?, ?, ?, ?)',
  );
  const selectExecution = db.prepare<[string], ExecutionRow>('SELECT * FROM executions WHERE id = ?');
  const insertEvent = db.prepare(
    'INSERT INTO events (execution_id, seq, type, step_key, payload, created_at) VALUES (?, ?, ?, ?, ?, ?)',
  );
  const selectEvents = db.prepare<[string], EventRow>(
    'SELECT type, step_key, payload FROM events WHERE execution_id = ? ORDER BY seq',
  );
  const selectNextSeq = db
    .prepare<[string], number>('SELECT max(seq) + 1 FROM events WHERE execution_id = ?')
    .pluck();

  // Entre as que esperam desde a mesma hora, o rowid mantém a ordem de criação.
  const selectAvailable = db.prepare<[{ now: number; workflowNames: string }], ExecutionRow>(`
    SELECT * FROM executions
    WHERE status = 'PENDING'
      AND next_attempt_at <= @now
      AND (lease_expires_at IS NULL OR lease_expires_at <= @now)
      AND workflow_name IN (SELECT value FROM json_each(@workflowNames))
    ORDER BY next_attempt_at, rowid
    LIMIT 1
  `);
  const grantLease = db.prepare<[number, string], ExecutionRow>(`
    UPDATE executions SET attempts = attempts + 1, lease_token = lease_token + 1, lease_expires_at = ?
    WHERE id = ? RETURNING *
  `);
  const extendLease = db.prepare(`
    UPDATE executions SET lease_expires_at = ?
    WHERE id = ? AND lease_token = ? AND lease_expires_at IS NOT NULL
  `);
  const returnToQueue = db.prepare(`
    UPDATE executions SET attempts = attempts - 1, lease_expires_at = NULL
    WHERE id = ? AND lease_token = ? AND lease_expires_at IS NOT NULL
  `);
  const scheduleAttempt = db.prepare(
    'UPDATE executions SET next_attempt_at = ?, lease_expires_at = NULL WHERE id = ?',
  );
  // Com um worker, a tentativa em andamento vira a primeira do próximo passo. Sem worker, não há tentativa.
  const restartAttempts = db.prepare('UPDATE executions SET attempts = (lease_expires_at IS NOT NULL) WHERE id = ?');
  const markCompleted = db.prepare(
    "UPDATE executions SET status = 'COMPLETED', lease_expires_at = NULL WHERE id = ?",
  );
  const markDeadLetter = db.prepare(
    "UPDATE executions SET status = 'DEAD_LETTER', lease_expires_at = NULL WHERE id = ?",
  );
  const leaveDeadLetter = db.prepare(`
    UPDATE executions SET status = 'PENDING', attempts = 0, next_attempt_at = ?
    WHERE id = ? AND status = 'DEAD_LETTER'
  `);

  /** Roda `operation` em `BEGIN IMMEDIATE`: o que ela lê não muda até o commit. */
  function write<T>(executionId: string, operation: () => T): T {
    try {
      return db.transaction(operation).immediate();
    } catch (error) {
      if (isBusy(error)) throw new StoreBusyError(executionId, { cause: error });
      throw error;
    }
  }

  /** Grava o evento e seu reflexo no estado da fila. Quem chama já conferiu o lease, na mesma transação. */
  function append(executionId: string, seq: number, event: ExecutionEvent): void {
    const stepKey = 'stepKey' in event ? event.stepKey : null;
    const payload = 'payload' in event ? event.payload : null;
    try {
      insertEvent.run(executionId, seq, event.type, stepKey, payload, now());
    } catch (error) {
      if (isUniqueViolation(error)) throw new HistoryConflictError(executionId, { cause: error });
      throw error;
    }
    if (event.type === 'STEP_COMPLETED') restartAttempts.run(executionId);
    if (event.type === 'WORKFLOW_COMPLETED') markCompleted.run(executionId);
  }

  function appendNext(executionId: string, event: ExecutionEvent): void {
    append(executionId, selectNextSeq.get(executionId) ?? 1, event);
  }

  function currentAttempt(executionId: string): number {
    return selectExecution.get(executionId)?.attempts ?? 0;
  }

  function recordFailure(executionId: string, error: Failure, retryAt: number | null): void {
    const failed: AttemptFailed = { attempt: currentAttempt(executionId), error, retryAt };
    appendNext(executionId, { type: 'ATTEMPT_FAILED', payload: JSON.stringify(failed) });
  }

  function moveToDeadLetter(executionId: string, failure: Failure): void {
    recordFailure(executionId, failure, null);
    appendNext(executionId, { type: 'WORKFLOW_DEAD_LETTERED' });
    markDeadLetter.run(executionId);
  }

  const history: ExecutionStore = {
    createExecution({ id, workflowName, input }) {
      write(id, () => {
        const createdAt = now();
        try {
          insertExecution.run(id, workflowName, createdAt, createdAt);
        } catch (error) {
          if (isUniqueViolation(error)) throw new ExecutionAlreadyExistsError(id);
          throw error;
        }
        append(id, 1, { type: 'WORKFLOW_STARTED', payload: input });
      });
    },
    loadExecution(executionId) {
      const execution = selectExecution.get(executionId);
      if (execution === undefined) return undefined;
      return { workflowName: execution.workflow_name, events: selectEvents.all(executionId).map(toEvent) };
    },
    appendEvent(executionId, seq, event) {
      write(executionId, () => {
        const owned = (selectExecution.get(executionId)?.lease_expires_at ?? null) !== null;
        if (owned) throw new LeaseLostError(executionId);
        append(executionId, seq, event);
      });
    },
  };

  function createLease(execution: ExecutionRow, leaseMs: number): Lease {
    const { id, workflow_name: workflowName, lease_token: token } = execution;

    /** Confere o token e estende o prazo. Vem antes de cada gravação, na mesma transação. */
    const hold = (): void => {
      if (extendLease.run(now() + leaseMs, id, token).changes === 0) throw new LeaseLostError(id);
    };
    const writeHolding = (operation: () => void): void =>
      write(id, () => {
        hold();
        operation();
      });

    return {
      executionId: id,
      workflowName,
      token,
      store: {
        ...history,
        appendEvent(executionId, seq, event) {
          // Os tokens são por execução: o de outra pode ter o mesmo número.
          if (executionId !== id) throw new LeaseLostError(executionId);
          writeHolding(() => append(id, seq, event));
        },
      },
      currentAttempt: () => currentAttempt(id),
      renew: () => writeHolding(() => {}),
      retryIn: (delayMs, failure) =>
        writeHolding(() => {
          const retryAt = now() + delayMs;
          recordFailure(id, failure, retryAt);
          scheduleAttempt.run(retryAt, id);
        }),
      deadLetter: (failure) => writeHolding(() => moveToDeadLetter(id, failure)),
      release: () => {
        write(id, () => returnToQueue.run(id, token));
      },
    };
  }

  const acquire = db.transaction(({ workflowNames, leaseMs, maxAttempts }: AcquireOptions): Lease | undefined => {
    const filter = { now: now(), workflowNames: JSON.stringify(workflowNames) };
    for (;;) {
      const available = selectAvailable.get(filter);
      if (available === undefined) return undefined;

      const { id, attempts, lease_expires_at: expiredAt } = available;
      if (expiredAt !== null) {
        const failure = { name: 'LeaseExpiredError', message: 'O worker parou de renovar o lease antes de terminar.' };
        if (attempts >= maxAttempts) {
          moveToDeadLetter(id, failure);
          continue;
        }
        recordFailure(id, failure, filter.now);
      }

      const granted = grantLease.get(filter.now + leaseMs, id) as ExecutionRow;
      const started: AttemptStarted = { attempt: granted.attempts, leaseToken: granted.lease_token };
      appendNext(id, { type: 'ATTEMPT_STARTED', payload: JSON.stringify(started) });
      return createLease(granted, leaseMs);
    }
  });

  return {
    ...history,
    acquire: (acquireOptions) => acquire.immediate(acquireOptions),
    requeue(executionId) {
      write(executionId, () => {
        if (selectExecution.get(executionId) === undefined) throw new ExecutionNotFoundError(executionId);
        if (leaveDeadLetter.run(now(), executionId).changes === 0) throw new NotDeadLetteredError(executionId);
        appendNext(executionId, { type: 'WORKFLOW_REQUEUED' });
      });
    },
  };
}

export function toEvent({ type, step_key: stepKey, payload }: EventRow): ExecutionEvent {
  switch (type) {
    case 'WORKFLOW_STARTED':
    case 'WORKFLOW_COMPLETED':
    case 'ATTEMPT_STARTED':
    case 'ATTEMPT_FAILED':
      return { type, payload };
    case 'STEP_STARTED':
      return { type, stepKey };
    case 'STEP_COMPLETED':
      return { type, stepKey, payload };
    case 'WORKFLOW_DEAD_LETTERED':
    case 'WORKFLOW_REQUEUED':
      return { type };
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
