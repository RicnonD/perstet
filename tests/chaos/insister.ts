import { runExecution, startExecution } from '../../src/core/run.js';
import { sendSignal } from '../../src/core/signal.js';
import type { ExecutionStore } from '../../src/core/store.js';
import type { SqliteDatabase } from '../../src/store/database.js';
import type { InsistenceEntry, JournalEntry } from './evidence.js';
import { createPedido, type PedidoInput, SIGNAL_KEY, versionOf } from './pedido.js';
import type { Random } from './random.js';
import { isBusyWarning } from './verify.js';

const CALLS = ['runExecution', 'startExecution', 'sendSignal'] as const satisfies readonly InsistenceEntry['call'][];

/**
 * Quem não percebeu que a execução terminou: pede o resultado, cria outra com o mesmo ID ou manda um sinal. Metade das
 * vezes, para uma execução já limpa, e nas outras, para uma que a limpeza ainda vai alcançar.
 *
 * Só procura as concluídas. Uma execução em andamento rodaria aqui de verdade, sem lease, por fora dos workers.
 */
export class Insister {
  readonly journal: JournalEntry[] = [];
  readonly #store: ExecutionStore;
  readonly #inputs: ReadonlyMap<string, PedidoInput>;
  readonly #random: Random;
  readonly #selectFinished: (purged: boolean) => string[];
  readonly #isPurged: (executionId: string) => boolean;
  #nextAt = 0;

  constructor(db: SqliteDatabase, store: ExecutionStore, inputs: ReadonlyMap<string, PedidoInput>, random: Random) {
    this.#store = store;
    this.#inputs = inputs;
    this.#random = random;
    const select = db
      .prepare<[number], string>("SELECT id FROM executions WHERE status = 'COMPLETED' AND (purged_at IS NOT NULL) = ?")
      .pluck();
    this.#selectFinished = (purged) => select.all(Number(purged));
    const isPurged = db.prepare<[string], number>('SELECT purged_at IS NOT NULL FROM executions WHERE id = ?').pluck();
    this.#isPurged = (executionId) => isPurged.get(executionId) === 1;
  }

  async tick(): Promise<void> {
    if (performance.now() < this.#nextAt) return;
    const finished = this.#selectFinished(this.#random.chance(0.5));
    const executionId = finished[Math.floor(this.#random.between(0, finished.length))];
    const call = CALLS[Math.floor(this.#random.between(0, CALLS.length))] ?? CALLS[0];
    this.#nextAt = performance.now() + this.#random.between(20, 100);
    const input = this.#inputs.get(executionId ?? '');
    if (input !== undefined) await this.#insist(call, input);
  }

  async #insist(call: InsistenceEntry['call'], input: PedidoInput): Promise<void> {
    const executionId = input.id;
    const ran: string[] = [];
    const pedido = createPedido(({ stepKey }) => void ran.push(stepKey), ({ key }) => void ran.push(key), versionOf(input));
    const calls = {
      runExecution: () => runExecution(this.#store, pedido, executionId),
      // Com outro valor, para que se note se este pedido valer.
      startExecution: () => startExecution(this.#store, pedido, { ...input, valor: input.valor + 1 }, { executionId }),
      sendSignal: () => sendSignal(this.#store, executionId, SIGNAL_KEY, -1 - this.journal.length),
    };

    const purgedBefore = this.#isPurged(executionId);
    let answer: string;
    try {
      answer = String(await calls[call]());
    } catch (error) {
      const { name, message, code } = error as Error & { readonly code?: unknown };
      answer = typeof code === 'string' ? code : name;
      if (isBusyWarning(answer)) {
        // O motor nem chegou a responder.
        this.journal.push({ type: 'warning', name: answer, message });
        return;
      }
    }
    const purgedAfter = this.#isPurged(executionId);
    this.journal.push({ type: 'insistence', executionId, call, answer, purgedBefore, purgedAfter, ran });
  }
}
