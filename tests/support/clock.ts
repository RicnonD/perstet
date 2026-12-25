interface Sleeper {
  readonly wakeAt: number;
  readonly wake: () => void;
}

/** Relógio que só anda quando o teste manda. Fornece o `now` do armazenamento e o `sleep` do worker. */
export class ManualClock {
  #now = 1_000_000;
  readonly #sleepers = new Set<Sleeper>();

  readonly now = (): number => this.#now;

  readonly sleep = (ms: number, signal?: AbortSignal): Promise<void> =>
    new Promise((resolve, reject) => {
      if (signal?.aborted) return reject(signal.reason);
      const cancel = () => {
        this.#sleepers.delete(sleeper);
        reject(signal?.reason);
      };
      const wake = () => {
        this.#sleepers.delete(sleeper);
        signal?.removeEventListener('abort', cancel);
        resolve();
      };
      const sleeper: Sleeper = { wakeAt: this.#now + ms, wake };
      this.#sleepers.add(sleeper);
      signal?.addEventListener('abort', cancel, { once: true });
    });

  /** Quantas esperas estão pendentes. Zero depois do fim do worker prova que nenhum timer vazou. */
  get pending(): number {
    return this.#sleepers.size;
  }

  /**
   * Avança o tempo, acordando cada espera na sua hora e deixando o código reagir antes da próxima.
   *
   * Entre duas execuções, o worker cede uma volta do event loop, e o núcleo cede outra em cada espera do workflow. As
   * voltas daqui precisam cobrir o que um teste põe na fila para o mesmo instante.
   */
  async advance(ms: number): Promise<void> {
    const target = this.#now + ms;
    for (;;) {
      for (let turn = 0; turn < 20; turn++) await settle();
      const next = [...this.#sleepers].sort((a, b) => a.wakeAt - b.wakeAt)[0];
      if (next === undefined || next.wakeAt > target) break;
      this.#now = next.wakeAt;
      next.wake();
    }
    this.#now = target;
  }

  /** Avança o tempo sem acordar ninguém, como quando a máquina é suspensa ou o event loop trava. */
  freeze(ms: number): void {
    this.#now += ms;
  }
}

/** Espera todo o código já agendado rodar. Uma volta do event loop esvazia a fila de microtasks. */
export function settle(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}
