import type { ExecutionEvent } from '../../src/core/store.js';
import type { SqliteDatabase } from '../../src/store/database.js';
import type { ExecutionQueue } from '../../src/worker/queue.js';
import type { EffectEntry, Journal } from './evidence.js';
import type { StepCall } from './pedido.js';

/** O `STEP_STARTED` que autorizou uma chamada do passo. */
export interface StartedStep {
  readonly token: number;
  readonly startedSeq: number;
}

export interface Observer {
  /** A mesma fila, com cada lease anotado no log externo. */
  readonly queue: ExecutionQueue;
  /**
   * Chame na primeira linha do passo, antes de qualquer `await`: depois disso, este processo pode já ter perdido o
   * lease e começado outra execução.
   */
  startedStep(executionId: string): StartedStep;
  /** Registra o efeito no log externo, com o que o banco dizia naquele instante. */
  recordEffect(call: StepCall, started: StartedStep): void;
}

export type AppendListener = (moment: 'before' | 'after', event: ExecutionEvent) => void;

/** Envolve o armazenamento por fora, sem nenhum gancho em `src/`. */
export function observe(
  db: SqliteDatabase,
  queue: ExecutionQueue,
  journal: Journal,
  onAppend: AppendListener = () => {},
): Observer {
  // Uma única consulta, para que as respostas sejam do mesmo instante.
  const selectOwner = db.prepare<[string, string], Snapshot>(`
    SELECT lease_token AS ownerToken, lease_expires_at AS leaseExpiresAt, EXISTS (
      SELECT 1 FROM events WHERE execution_id = executions.id AND type = 'STEP_COMPLETED' AND step_key = ?
    ) AS alreadyCompleted
    FROM executions WHERE id = ?
  `);
  const isHeld = db
    .prepare<[string, number], number>(
      'SELECT count(*) FROM executions WHERE id = ? AND lease_token = ? AND lease_expires_at IS NOT NULL',
    )
    .pluck();
  const startedSteps = new Map<string, StartedStep>();

  return {
    queue: {
      requeue: (executionId) => queue.requeue(executionId),
      acquire(options) {
        const lease = queue.acquire(options);
        if (lease === undefined) return undefined;
        const { executionId, token } = lease;
        return {
          ...lease,
          store: {
            ...lease.store,
            appendEvent(id, seq, event) {
              onAppend('before', event);
              lease.store.appendEvent(id, seq, event);
              if (event.type === 'STEP_STARTED') startedSteps.set(id, { token, startedSeq: seq });
              onAppend('after', event);
            },
          },
          retryIn(delayMs, failure) {
            lease.retryIn(delayMs, failure);
            journal.write({ type: 'failed', executionId, token });
          },
          deadLetter(failure) {
            lease.deadLetter(failure);
            journal.write({ type: 'failed', executionId, token });
          },
          release() {
            // Anotado antes: se o processo morrer logo depois da devolução, ela não pode parecer uma sobreposição.
            journal.write({ type: 'release', executionId, token, held: isHeld.get(executionId, token) === 1 });
            lease.release();
          },
        };
      },
    },
    startedStep(executionId) {
      const started = startedSteps.get(executionId);
      if (started === undefined) throw new Error(`Um passo de "${executionId}" rodou sem STEP_STARTED.`);
      return started;
    },
    recordEffect(call, started) {
      const snapshot = selectOwner.get(call.stepKey, call.executionId) as Snapshot;
      journal.write({
        type: 'effect',
        ...call,
        ...started,
        ...snapshot,
        alreadyCompleted: Boolean(snapshot.alreadyCompleted),
      });
    },
  };
}

type Snapshot = Pick<EffectEntry, 'ownerToken' | 'leaseExpiresAt'> & { readonly alreadyCompleted: number };
