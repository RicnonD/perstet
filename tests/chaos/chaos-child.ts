import { setTimeout as sleep } from 'node:timers/promises';
import { openDatabase } from '../../src/store/database.js';
import { createSqliteStore } from '../../src/store/sqlite-store.js';
import { createWorker } from '../../src/worker/worker.js';
import { Journal } from './evidence.js';
import { observe } from './observe.js';
import { createPedido, type StepCall, type Version, type WaitCall } from './pedido.js';
import { runAsChild } from './processes.js';
import { createRandom } from './random.js';
import { INJECTED_ERROR } from './verify.js';

export interface ChaosChildConfig {
  readonly databasePath: string;
  readonly journalPath: string;
  readonly seed: string;
  /** As versões do workflow que este worker registra. */
  readonly versions: readonly Version[];
  readonly leaseMs: number;
  /** Duração máxima de cada metade de um passo, antes e depois do efeito. */
  readonly maxPauseMs: number;
  /**
   * Chance de o processo travar por mais tempo que o lease, logo depois do efeito de um passo ou entre gravar uma espera e
   * suspender a execução.
   */
  readonly stallRate: number;
  /** Chance de o passo falhar depois do efeito. */
  readonly failureRate: number;
}

class InjectedError extends Error {
  override readonly name = INJECTED_ERROR;
}

/** Um worker de verdade, que processa a fila até ser morto. */
runAsChild(async (config: ChaosChildConfig) => {
  const { leaseMs, maxPauseMs, stallRate, failureRate } = config;
  const random = createRandom(config.seed);
  const db = openDatabase(config.databasePath);
  const journal = new Journal(config.journalPath);
  // Volta logo depois de o lease vencer, enquanto o novo dono ainda trabalha: é quando ele mais poderia atrapalhar.
  const maybeStall = () => {
    if (random.chance(stallRate)) freeze(random.between(leaseMs, 1.5 * leaseMs));
  };
  const observer = observe(db, createSqliteStore(db), journal, (moment, write) => {
    if (moment !== 'before' || !write.startsWith('settleWait')) return;
    // Alarga a janela entre gravar a espera e suspender, para que quedas e sinais caiam dentro dela.
    freeze(random.between(0, maxPauseMs / 2));
    maybeStall();
  });

  const effect = async (call: StepCall) => {
    const started = observer.startedStep(call.executionId);
    await sleep(random.between(0, maxPauseMs));
    observer.recordEffect(call, started);
    await sleep(random.between(0, maxPauseMs));
    maybeStall();
    if (random.chance(failureRate)) throw new InjectedError('falha provocada pelo teste');
  };
  const onWait = (call: WaitCall) => journal.write({ type: 'wait', ...call, at: Date.now() });
  const workflows = config.versions.map((version) => createPedido(effect, onWait, version));

  const worker = createWorker(observer.queue, workflows, {
    leaseMs,
    baseDelayMs: 50,
    pollIntervalMs: 20,
    random: random.next,
    onError(error) {
      const { name, message, code } = error as Error & { readonly code?: unknown };
      // Os erros do driver têm todos o mesmo nome. O que os distingue é o código.
      journal.write({ type: 'warning', name: typeof code === 'string' ? code : name, message });
    },
  });
  await worker.run(new AbortController().signal);
});

/** Trava o event loop: nenhuma renovação do lease acontece, como em uma máquina suspensa ou sobrecarregada. */
function freeze(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}
