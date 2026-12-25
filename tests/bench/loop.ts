import { setImmediate as nextTurn } from 'node:timers/promises';
import { isBusy } from '../../src/store/database.js';
import type { RunOutcome, Worker } from '../../src/worker/worker.js';

export interface LoopResult {
  readonly outcomes: Record<RunOutcome, number>;
  /** Vezes em que nem a consulta à fila conseguiu o banco. */
  readonly busyErrors: number;
}

/**
 * Processa a fila até `isOver`. Chama `runOnce` em vez de `run` para que o `pollIntervalMs` nunca entre na conta: se a
 * fila esvaziar, o laço para e diz isso, em vez de dormir.
 */
export async function processUntil(worker: Pick<Worker, 'runOnce'>, isOver: () => boolean): Promise<LoopResult> {
  const outcomes: LoopResult['outcomes'] = {
    completed: 0,
    idle: 0,
    suspended: 0,
    'retry-scheduled': 0,
    'dead-lettered': 0,
    abandoned: 0,
  };
  let busyErrors = 0;
  while (!isOver() && outcomes.idle === 0) {
    try {
      outcomes[await worker.runOnce()]++;
    } catch (error) {
      if (!isBusy(error)) throw error;
      busyErrors++;
    }
    // Com passos vazios, `runOnce` só usa microtarefas. Sem ceder a vez, nem a morte do processo pai seria percebida.
    await nextTurn();
  }
  return { outcomes, busyErrors };
}
