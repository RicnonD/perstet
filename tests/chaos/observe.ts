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

/**
 * Chamado em volta de cada gravação da rodada. `write` é o evento e sua chave, como `STEP_COMPLETED cobrar`. Antes de uma
 * espera ser resolvida, não se sabe qual será o evento, e `write` é `settleWait` e a chave.
 */
export type WriteListener = (moment: 'before' | 'after', write: string) => void;

/** Envolve o armazenamento por fora, sem nenhum gancho em `src/`. */
export function observe(
  db: SqliteDatabase,
  queue: ExecutionQueue,
  journal: Journal,
  onWrite: WriteListener = () => {},
): Observer {
  // Uma única consulta, para que as respostas sejam do mesmo instante.
  const selectOwner = db.prepare<[string, string], Snapshot>(`
    SELECT lease_token AS ownerToken, lease_expires_at AS leaseExpiresAt, purged_at IS NOT NULL AS purged, EXISTS (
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
        const versions = options.workflows.map(({ version }) => version);
        journal.write({ type: 'acquired', executionId, token, versions, at: Date.now() });
        return {
          ...lease,
          store: {
            ...lease.store,
            appendEvent(id, seq, event) {
              const name = 'stepKey' in event ? `${event.type} ${event.stepKey}` : event.type;
              onWrite('before', name);
              lease.store.appendEvent(id, seq, event);
              if (event.type === 'STEP_STARTED') startedSteps.set(id, { token, startedSeq: seq });
              onWrite('after', name);
            },
            settleWait(id, seq, key, wait) {
              onWrite('before', `settleWait ${key}`);
              const completion = lease.store.settleWait(id, seq, key, wait);
              onWrite('after', completion === undefined ? 'ATTEMPT_SUSPENDED' : `WAIT_COMPLETED ${key}`);
              return completion;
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
        purged: Boolean(snapshot.purged),
      });
    },
  };
}

type Snapshot = Pick<EffectEntry, 'ownerToken' | 'leaseExpiresAt'> & {
  readonly alreadyCompleted: number;
  readonly purged: number;
};
