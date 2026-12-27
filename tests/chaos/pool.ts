import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { type JournalEntry, type ProcessExit, readJournal } from './evidence.js';
import { ChildProcesses, type RunningChild } from './processes.js';

export interface PoolOptions {
  /** Como `worker`. Cada processo ganha também um número, que nunca se repete. */
  readonly name: string;
  readonly size: number;
  readonly scriptPath: string;
  /** Onde ficam os logs, um por processo. */
  readonly directory: string;
}

export interface PoolMember {
  readonly number: number;
  readonly slot: number;
  readonly journalPath: string;
}

/** Mantém `size` processos no ar: cada um que sai, por qualquer motivo, é substituído por outro. */
export abstract class ProcessPool {
  readonly exits: ProcessExit[] = [];
  readonly #options: PoolOptions;
  readonly #children = new ChildProcesses();
  readonly #running: RunningChild[] = [];
  readonly #journals: JournalEntry[][] = [];
  #started = 0;
  #deaths = 0;
  #stopping = false;

  constructor(options: PoolOptions) {
    this.#options = options;
  }

  /** A configuração que um processo novo recebe na linha de comando. */
  protected abstract configOf(member: PoolMember): object;

  /** O que os processos que já saíram anotaram. */
  get journal(): JournalEntry[] {
    return this.#journals.flat();
  }

  /** Quantos processos morreram durante o teste, sem contar os que `stop` encerrou. */
  get deaths(): number {
    return this.#deaths;
  }

  start(): void {
    for (let slot = 0; slot < this.#options.size; slot++) this.#startProcess(slot);
  }

  /** Devolve `false` se o processo já tinha terminado. */
  kill(slot: number): boolean {
    return this.#running[slot]?.process.kill('SIGKILL') ?? false;
  }

  async stop(): Promise<void> {
    this.#stopping = true;
    await this.#children.killAll();
  }

  #startProcess(slot: number): void {
    const { name, scriptPath, directory } = this.#options;
    const number = ++this.#started;
    const journalPath = join(directory, `${name}-${number}.ndjson`);
    const child = this.#children.start(scriptPath, this.configOf({ number, slot, journalPath }));
    this.#running[slot] = child;
    void child.exited.then((exit) => {
      // Um processo morto antes de abrir o log não deixa arquivo. Se faltar alguma anotação, o verificador percebe.
      const entries = existsSync(journalPath) ? readJournal(journalPath) : [];
      this.#journals.push(entries);
      const crashed = entries.at(-1)?.type === 'crash';
      this.exits.push({ ...exit, name: `${name} ${number}`, killed: child.process.killed, crashed });
      if (this.#stopping) return;
      this.#deaths++;
      this.#startProcess(slot);
    });
  }
}
