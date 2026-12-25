import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { startExecution } from '../../src/core/run.js';
import { openDatabase, type SqliteDatabase } from '../../src/store/database.js';
import { createSqliteStore } from '../../src/store/sqlite-store.js';
import { compileTests } from '../support/compile.js';
import type { ChaosChildConfig } from './chaos-child.js';
import { type Evidence, type JournalEntry, readEvidence, readJournal, type WorkerExit } from './evidence.js';
import { createPedido, type PedidoInput } from './pedido.js';
import { ChildProcesses, type RunningChild } from './processes.js';
import { createRandom } from './random.js';
import { isExpectedExit, type Verdict, verify } from './verify.js';

export interface ChaosOptions {
  readonly seed: string;
  /** Por quanto tempo criar execuções e matar workers. Depois disso, a fila ainda precisa esvaziar. */
  readonly seconds: number;
  /** Interrompe o teste. */
  readonly signal: AbortSignal;
  readonly onProgress: (message: string) => void;
}

export interface ChaosResult extends Verdict {
  readonly evidence: Evidence;
  readonly kills: number;
  readonly drainSeconds: number;
}

export const WORKERS = 5;
export const LEASE_MS = 600;
/** Execuções à espera na fila. Mantém todos os workers ocupados sem acumular trabalho para o fim. */
const BACKLOG = 2 * WORKERS;
const DRAIN_LIMIT_MS = 30_000;
const TICK_MS = 20;
const PROGRESS_INTERVAL_MS = 10_000;

/** Roda workers em processos próprios, mata um deles a todo momento e confere o que sobrou. */
export async function runChaos({ seed, seconds, signal, onProgress }: ChaosOptions): Promise<ChaosResult> {
  // Sequências separadas: o ritmo de uma não muda os sorteios da outra.
  const orders = createRandom(`${seed}/pedidos`);
  const crashes = createRandom(`${seed}/quedas`);
  const compiled = compileTests();
  const directory = mkdtempSync(join(tmpdir(), 'dee-chaos-'));
  const workers = new WorkerPool(compiled.pathOf('tests/chaos/chaos-child.ts'), directory, seed);
  let db: SqliteDatabase | undefined;

  try {
    db = openDatabase(workers.databasePath);
    const store = createSqliteStore(db);
    const countPending = db.prepare<[], number>("SELECT count(*) FROM executions WHERE status = 'PENDING'").pluck();
    const pedido = createPedido(() => {});

    const inputs: PedidoInput[] = [];
    const fillQueue = () => {
      for (let pending = countPending.get() ?? 0; pending < BACKLOG; pending++) {
        const input = { id: `pedido-${inputs.length + 1}`, valor: Math.floor(orders.between(1, 1_000)) };
        startExecution(store, pedido, input, { executionId: input.id });
        inputs.push(input);
      }
    };

    fillQueue();
    workers.start();

    const startedAt = performance.now();
    const elapsedMs = () => performance.now() - startedAt;
    const nextKillDelay = () => crashes.between(200, 700);
    let nextKillAt = nextKillDelay();
    let nextProgressAt = PROGRESS_INTERVAL_MS;
    let kills = 0;
    // Um worker que cai sozinho já reprovou o teste: não adianta insistir até o fim do prazo.
    while (elapsedMs() < seconds * 1_000 && workers.exits.every(isExpectedExit)) {
      await sleep(TICK_MS, undefined, { signal });
      fillQueue();
      if (elapsedMs() >= nextKillAt) {
        if (workers.kill(Math.floor(crashes.between(0, WORKERS)))) kills++;
        nextKillAt = elapsedMs() + nextKillDelay();
      }
      if (elapsedMs() >= nextProgressAt) {
        onProgress(`${Math.round(elapsedMs() / 1_000)} s: ${inputs.length} execuções criadas, ${kills} workers mortos`);
        nextProgressAt += PROGRESS_INTERVAL_MS;
      }
    }

    const drainStartedAt = performance.now();
    while ((countPending.get() ?? 0) > 0 && performance.now() - drainStartedAt < DRAIN_LIMIT_MS) {
      await sleep(TICK_MS, undefined, { signal });
    }
    const drainSeconds = (performance.now() - drainStartedAt) / 1_000;
    await workers.stop();

    const evidence = readEvidence(db, inputs, workers.readJournals(), workers.exits);
    return { ...verify(evidence), evidence, kills, drainSeconds };
  } finally {
    // Vale também em caso de erro. Primeiro os processos, porque o Windows não apaga arquivos abertos.
    await workers.stop();
    db?.close();
    rmSync(directory, { recursive: true, maxRetries: 10, retryDelay: 100 });
    compiled.remove();
  }
}

/** Mantém `WORKERS` processos no ar: cada um que sai, por qualquer motivo, é substituído por outro. */
class WorkerPool {
  readonly databasePath: string;
  readonly exits: WorkerExit[] = [];
  readonly #scriptPath: string;
  readonly #directory: string;
  readonly #seed: string;
  readonly #children = new ChildProcesses();
  readonly #running: RunningChild[] = [];
  readonly #journalPaths: string[] = [];
  #stopping = false;

  constructor(scriptPath: string, directory: string, seed: string) {
    this.#scriptPath = scriptPath;
    this.#directory = directory;
    this.#seed = seed;
    this.databasePath = join(directory, 'chaos.db');
  }

  start(): void {
    for (let slot = 0; slot < WORKERS; slot++) this.#startWorker(slot);
  }

  /** Devolve `false` se o processo já tinha terminado. */
  kill(slot: number): boolean {
    return this.#running[slot]?.process.kill('SIGKILL') ?? false;
  }

  async stop(): Promise<void> {
    this.#stopping = true;
    await this.#children.killAll();
  }

  /** Um worker morto antes de abrir o log não deixa arquivo. Se faltar algum efeito, o verificador percebe. */
  readJournals(): JournalEntry[] {
    return this.#journalPaths.filter((path) => existsSync(path)).flatMap(readJournal);
  }

  #startWorker(slot: number): void {
    const worker = this.#journalPaths.length + 1;
    const journalPath = join(this.#directory, `worker-${worker}.ndjson`);
    this.#journalPaths.push(journalPath);

    const child = this.#children.start(this.#scriptPath, {
      databasePath: this.databasePath,
      journalPath,
      seed: `${this.#seed}/${worker}`,
      leaseMs: LEASE_MS,
      maxPauseMs: 30,
      stallRate: 0.02,
      failureRate: 0.03,
    } satisfies ChaosChildConfig);
    this.#running[slot] = child;
    void child.exited.then((exit) => {
      this.exits.push({ ...exit, worker, killed: child.process.killed });
      if (!this.#stopping) this.#startWorker(slot);
    });
  }
}
