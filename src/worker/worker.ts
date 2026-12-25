import { setImmediate as nextTurn, setTimeout as systemSleep } from 'node:timers/promises';
import { ExecutionSuspendedError, LeaseLostError, StoreBusyError } from '../core/errors.js';
import { runExecution } from '../core/run.js';
import type { ExecutionStore } from '../core/store.js';
import type { Workflow } from '../core/workflow.js';
import { type BackoffPolicy, backoffDelay } from './backoff.js';
import { describeFailure, isPermanent, isUnavailable } from './failure.js';
import type { ExecutionQueue, Lease } from './queue.js';

export interface WorkerOptions extends Partial<BackoffPolicy> {
  /**
   * Prazo do lease, renovado a cada terço. É também o tempo até outro worker assumir depois de uma queda. Um passo
   * síncrono que trava o event loop por mais que isso perde a execução. Padrão: 30 s.
   */
  readonly leaseMs?: number;
  /**
   * Tempo sem gravar nenhum evento até a rodada ser abandonada e contar como falha. É conferido a cada renovação,
   * então pode passar do valor em até um terço de `leaseMs`. Padrão: 10 min.
   */
  readonly stallTimeoutMs?: number;
  /** Tentativas seguidas sem concluir nenhum passo antes de ir para `DEAD_LETTER`. Padrão: 10. */
  readonly maxAttempts?: number;
  /** Intervalo entre consultas à fila quando não há trabalho. Padrão: 1 s. */
  readonly pollIntervalMs?: number;
  /**
   * Recebe os problemas que não são falhas de uma execução: banco ocupado, lease perdido, erro ao consultar a
   * fila. Falhas de execução ficam no histórico. Padrão: `console.error`.
   */
  readonly onError?: (error: unknown) => void;
  /** Espera injetável. Deve rejeitar quando o sinal é cancelado. Padrão: `setTimeout` de `node:timers/promises`. */
  readonly sleep?: (ms: number, signal?: AbortSignal) => Promise<unknown>;
  /** Sorteio do backoff, de 0 a 1. Padrão: `Math.random`. */
  readonly random?: () => number;
}

/**
 * - `suspended`: a execução chegou a uma espera e volta à fila no prazo ou no sinal. Também não é uma falha.
 * - `abandoned`: o worker perdeu o acesso à execução. Ela não falhou, e a tentativa não conta.
 */
export type RunOutcome = 'idle' | 'completed' | 'suspended' | 'retry-scheduled' | 'dead-lettered' | 'abandoned';

export interface Worker {
  /** Pega no máximo uma execução da fila e a roda até o fim, até uma espera ou até falhar. */
  runOnce(): Promise<RunOutcome>;

  /**
   * Processa a fila, uma execução por vez, até o sinal ser cancelado. A promise resolve depois que a execução em
   * andamento termina: só então feche a conexão com o banco.
   */
  run(signal: AbortSignal): Promise<void>;
}

/** A rodada ficou tempo demais sem gravar nada. Um passo que nunca termina é o caso típico. */
class StalledExecutionError extends Error {
  override readonly name = 'StalledExecutionError';

  constructor(stallTimeoutMs: number) {
    super(`Nenhum evento gravado em ${stallTimeoutMs} ms. A rodada foi abandonada.`);
  }
}

/** O JSON da lista separa as duas partes sem ambiguidade, qualquer que seja o nome. */
function versionKey(name: string, version: number): string {
  return JSON.stringify([name, version]);
}

/**
 * Cria um worker que roda as execuções dos `workflows` informados. Para mais paralelismo, crie mais workers, no
 * mesmo processo ou em outros, cada um com sua conexão.
 *
 * Informe todas as versões que ainda têm execuções. As de uma versão que nenhum worker conhece ficam na fila, sem gastar
 * tentativas, até que um a conheça.
 */
export function createWorker(
  queue: ExecutionQueue,
  // `never` aceita workflows com qualquer entrada: ela vem do banco, e não de quem cria o worker.
  workflows: readonly Workflow<never, unknown>[],
  options: WorkerOptions = {},
): Worker {
  const {
    leaseMs = 30_000,
    stallTimeoutMs = 600_000,
    maxAttempts = 10,
    baseDelayMs = 2_000,
    maxDelayMs = 300_000,
    pollIntervalMs = 1_000,
    onError = console.error,
    sleep = (ms, signal) => systemSleep(ms, undefined, { signal }),
    random = Math.random,
  } = options;

  const workflowsByVersion = new Map<string, Workflow<never, unknown>>();
  for (const workflow of workflows) {
    const key = versionKey(workflow.name, workflow.version);
    if (workflowsByVersion.has(key)) {
      throw new Error(`Há dois workflows com o nome "${workflow.name}" na versão ${workflow.version}.`);
    }
    workflowsByVersion.set(key, workflow);
  }
  const acquireOptions = { workflows: [...workflowsByVersion.values()], leaseMs, maxAttempts };

  async function runOnce(): Promise<RunOutcome> {
    const lease = queue.acquire(acquireOptions);
    if (lease === undefined) return 'idle';

    const finished = new AbortController();
    let progressed = false;
    const store: ExecutionStore = {
      ...lease.store,
      appendEvent(executionId, seq, event) {
        lease.store.appendEvent(executionId, seq, event);
        progressed = true;
      },
      settleWait(...args) {
        const completion = lease.store.settleWait(...args);
        progressed = true;
        return completion;
      },
    };
    const takeProgress = () => {
      const result = progressed;
      progressed = false;
      return result;
    };

    try {
      const key = versionKey(lease.workflowName, lease.workflowVersion);
      const workflow = workflowsByVersion.get(key) as Workflow<never, unknown>;
      // Se a supervisão vencer, a rodada segue em segundo plano, mas o lease já não é dela e nada mais é gravado.
      await Promise.race([
        runExecution(store, workflow, lease.executionId),
        supervise(lease, takeProgress, finished.signal),
      ]);
      return 'completed';
    } catch (error) {
      // O ID é conferido porque um passo pode rodar outra execução e propagar a suspensão dela: isso é uma falha do passo.
      if (error instanceof ExecutionSuspendedError && error.executionId === lease.executionId) return 'suspended';
      return await settleFailure(lease, error);
    } finally {
      finished.abort();
    }
  }

  /** Renova o lease periodicamente. Só termina por erro: lease perdido, rodada parada ou `signal` cancelado. */
  async function supervise(lease: Lease, takeProgress: () => boolean, signal: AbortSignal): Promise<never> {
    let silentMs = 0;
    for (;;) {
      const waitMs = Math.min(leaseMs / 3, stallTimeoutMs - silentMs);
      await sleep(waitMs, signal);
      // Soma as esperas em vez de comparar horários: um ajuste no relógio do sistema não derruba a rodada.
      silentMs = takeProgress() ? 0 : silentMs + waitMs;
      if (silentMs >= stallTimeoutMs) throw new StalledExecutionError(stallTimeoutMs);
      try {
        lease.renew();
      } catch (error) {
        if (error instanceof LeaseLostError) throw error;
        // Não conseguir renovar não prova que o lease foi perdido: a próxima renovação ou gravação dirá.
        onError(error);
      }
    }
  }

  async function settleFailure(lease: Lease, error: unknown): Promise<RunOutcome> {
    try {
      if (isUnavailable(error, lease.executionId)) {
        onError(error);
        await retryWhileBusy(() => lease.release());
        return 'abandoned';
      }

      const failure = describeFailure(error);
      return await retryWhileBusy(() => {
        const attempt = lease.currentAttempt();
        if (isPermanent(error) || attempt >= maxAttempts) {
          lease.deadLetter(failure);
          return 'dead-lettered';
        }
        lease.retryIn(backoffDelay(attempt, { baseDelayMs, maxDelayMs }, random), failure);
        return 'retry-scheduled';
      });
    } catch (settleError) {
      if (!(settleError instanceof LeaseLostError)) throw settleError;
      onError(settleError);
      return 'abandoned';
    }
  }

  /**
   * Insiste enquanto o banco estiver ocupado. Desistir deixaria o lease vencer, e a execução perderia uma tentativa
   * por um problema que não é dela. Se outro worker assumir durante a espera, `operation` lança `LeaseLostError`.
   */
  async function retryWhileBusy<T>(operation: () => T): Promise<T> {
    for (;;) {
      try {
        return operation();
      } catch (error) {
        if (!(error instanceof StoreBusyError)) throw error;
        onError(error);
        await sleep(pollIntervalMs);
      }
    }
  }

  async function run(signal: AbortSignal): Promise<void> {
    while (!signal.aborted) {
      let outcome: RunOutcome;
      try {
        outcome = await runOnce();
      } catch (error) {
        onError(error);
        outcome = 'idle';
      }
      // `abandoned` também espera: a execução pode voltar à fila na hora, e o motivo ainda estar lá.
      if (outcome === 'idle' || outcome === 'abandoned') await sleep(pollIntervalMs, signal).catch(() => {});
      // Passos síncronos só usam promises já resolvidas, que não deixam o event loop andar. Sem esta volta, uma fila
      // sempre cheia impediria o processo de receber um SIGINT ou de disparar um timer.
      else await nextTurn();
    }
  }

  return { runOnce, run };
}
