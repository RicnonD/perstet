import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { SignalTooLateError } from '../../src/core/errors.js';
import { startExecution } from '../../src/core/run.js';
import { sendSignal } from '../../src/core/signal.js';
import type { ExecutionStore } from '../../src/core/store.js';
import { openDatabase, type SqliteDatabase } from '../../src/store/database.js';
import { createSqliteStore } from '../../src/store/sqlite-store.js';
import { compileTests } from '../support/compile.js';
import type { ChaosChildConfig } from './chaos-child.js';
import {
  type Evidence,
  type JournalEntry,
  readEvidence,
  readJournal,
  type SignalEntry,
  type WorkerExit,
} from './evidence.js';
import { createPedido, type PedidoInput, SIGNAL_KEY } from './pedido.js';
import { ChildProcesses, type RunningChild } from './processes.js';
import { createRandom, type Random } from './random.js';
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
/** Execuções à espera de um worker. Mantém todos ocupados sem acumular trabalho para o fim. */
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
    // Quem está suspenso não ocupa um worker, então não conta como trabalho à espera.
    const countReady = db
      .prepare<[], number>("SELECT count(*) FROM executions WHERE status = 'PENDING' AND wait_key IS NULL")
      .pluck();
    const pedido = createPedido(() => {});
    const approver = new Approver(db, store, orders);

    const inputs: PedidoInput[] = [];
    const fillQueue = () => {
      for (let ready = countReady.get() ?? 0; ready < BACKLOG; ready++) {
        const input = {
          id: `pedido-${inputs.length + 1}`,
          valor: Math.floor(orders.between(1, 1_000)),
          esperas: {
            separacaoMs: Math.floor(orders.between(0, 300)),
            // Longo o bastante para um worker ocupado chegar antes do prazo depois de um sinal.
            prazoMs: Math.floor(orders.between(300, 1_500)),
          },
        };
        startExecution(store, pedido, input, { executionId: input.id });
        inputs.push(input);
        approver.plan(input.id);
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
      approver.tick();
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
      approver.tick();
    }
    const drainSeconds = (performance.now() - drainStartedAt) / 1_000;
    await workers.stop();

    const evidence = readEvidence(db, inputs, [...workers.readJournals(), ...approver.journal], workers.exits);
    return { ...verify(evidence), evidence, kills, drainSeconds };
  } finally {
    // Vale também em caso de erro. Primeiro os processos, porque o Windows não apaga arquivos abertos.
    await workers.stop();
    db?.close();
    rmSync(directory, { recursive: true, maxRetries: 10, retryDelay: 100 });
    compiled.remove();
  }
}

interface SignalPlan {
  /** Quando enviar, em relação à espera: assim que ela começar ou a esta distância do prazo. */
  readonly when: 'on-wait' | number;
  /** Se envia duas vezes. */
  readonly repeated: boolean;
}

/** Quem aprova os pedidos: envia sinais de fora dos workers e anota a resposta do motor. */
class Approver {
  readonly journal: SignalEntry[] = [];
  readonly #store: ExecutionStore;
  readonly #random: Random;
  readonly #selectWaiting: () => { readonly id: string; readonly until: number }[];
  readonly #plans = new Map<string, SignalPlan>();
  #scheduled: { readonly executionId: string; readonly at: number; readonly repeated: boolean }[] = [];

  constructor(db: SqliteDatabase, store: ExecutionStore, random: Random) {
    this.#store = store;
    this.#random = random;
    const select = db.prepare<[string], { id: string; until: number }>(
      'SELECT id, next_attempt_at AS until FROM executions WHERE wait_key = ?',
    );
    this.#selectWaiting = () => select.all(SIGNAL_KEY);
  }

  /**
   * Sorteia o que fazer com um pedido novo. Um em cada cinco fica sem resposta. Todos os sorteios saem aqui, e não na
   * hora do envio, para que a semente os repita qualquer que seja a velocidade dos workers.
   */
  plan(executionId: string): void {
    const draw = this.#random.next();
    const deadlineOffset = Math.floor(this.#random.between(-40, 20));
    const repeated = this.#random.chance(1 / 3);
    if (draw < 0.25) this.#send(executionId, repeated);
    else if (draw < 0.6) this.#plans.set(executionId, { when: 'on-wait', repeated });
    else if (draw < 0.8) this.#plans.set(executionId, { when: deadlineOffset, repeated });
  }

  tick(): void {
    for (const { id, until } of this.#selectWaiting()) {
      const plan = this.#plans.get(id);
      if (plan === undefined) continue;
      this.#plans.delete(id);
      if (plan.when === 'on-wait') this.#send(id, plan.repeated);
      else this.#scheduled.push({ executionId: id, at: until + plan.when, repeated: plan.repeated });
    }
    const now = Date.now();
    const due = this.#scheduled.filter(({ at }) => at <= now);
    this.#scheduled = this.#scheduled.filter(({ at }) => at > now);
    for (const { executionId, repeated } of due) this.#send(executionId, repeated);
  }

  /** Cada envio leva um valor diferente, para que se note se o segundo valer. */
  #send(executionId: string, repeated: boolean): void {
    this.#sendOnce(executionId);
    if (repeated) this.#sendOnce(executionId);
  }

  #sendOnce(executionId: string): void {
    const value = this.journal.length + 1;
    const sentAt = Date.now();
    let outcome: SignalEntry['outcome'];
    try {
      outcome = sendSignal(this.#store, executionId, SIGNAL_KEY, value);
    } catch (error) {
      if (!(error instanceof SignalTooLateError)) throw error;
      outcome = 'late';
    }
    this.journal.push({ type: 'signal', executionId, key: SIGNAL_KEY, value, outcome, sentAt, answeredAt: Date.now() });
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
