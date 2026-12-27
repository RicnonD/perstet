import { mkdtempSync, rmSync } from 'node:fs';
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
import { type Evidence, readEvidence, type SignalEntry } from './evidence.js';
import { Insister } from './insister.js';
import { createPedido, type PedidoInput, SIGNAL_KEY, type Version } from './pedido.js';
import { type PoolMember, type PoolOptions, ProcessPool } from './pool.js';
import type { PurgerChildConfig } from './purger-child.js';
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
  /** Workers que o teste matou. */
  readonly kills: number;
  /** Limpezas que morreram antes do fim, mortas pelo teste ou por si mesmas. */
  readonly purgeKills: number;
  readonly drainSeconds: number;
}

export const WORKERS = 5;
export const LEASE_MS = 600;
export const PURGERS = 2;
/** Curto, para que quase tudo seja limpo ainda durante o teste. O que terminar por último fica inteiro. */
export const PURGE_OLDER_THAN_MS = 1_500;
/** Execuções à espera de um worker, por versão. Mantém todos ocupados sem acumular trabalho para o fim. */
const BACKLOG: Readonly<Record<Version, number>> = { 1: 2 * WORKERS, 2: WORKERS };
/** O que cada worker registra antes da atualização: ninguém conhece a versão 2, e as execuções dela ficam na fila. */
const BEFORE_DEPLOY: readonly Version[] = [1];
/** E depois. O primeiro nunca é atualizado, e os dois últimos já não têm o código antigo. */
const AFTER_DEPLOY: readonly (readonly Version[])[] = [[1], [1, 2], [2, 1], [2], [2]];
/** Quando a atualização acontece, em fração da duração do teste. */
const DEPLOY_AT = 0.25;
/** Quanto alguns prazos aumentam, para que um sinal ainda acorde alguém em uma máquina lenta (ADR 0006). */
const LONG_DEADLINE_MS = 30_000;
const DRAIN_LIMIT_MS = 30_000;
const TICK_MS = 20;
const PROGRESS_INTERVAL_MS = 10_000;

/**
 * Roda workers em processos próprios, mata um deles a todo momento e confere o que sobrou. No meio do caminho, simula uma
 * atualização: quase todos os workers são trocados por outros, que conhecem outras versões do workflow. Enquanto isso, outros
 * processos apagam o histórico do que terminou, e também são mortos.
 */
export async function runChaos({ seed, seconds, signal, onProgress }: ChaosOptions): Promise<ChaosResult> {
  // Sequências separadas: o ritmo de uma não muda os sorteios da outra.
  const orders = { 1: createRandom(`${seed}/pedidos/1`), 2: createRandom(`${seed}/pedidos/2`) };
  const crashes = createRandom(`${seed}/quedas`);
  const purgeCrashes = createRandom(`${seed}/limpezas`);
  const compiled = compileTests();
  const directory = mkdtempSync(join(tmpdir(), 'dee-chaos-'));
  const setup = { directory, databasePath: join(directory, 'chaos.db'), seed };
  const workers = new WorkerPool({ ...setup, scriptPath: compiled.pathOf('tests/chaos/chaos-child.ts') });
  const purgers = new PurgerPool({ ...setup, scriptPath: compiled.pathOf('tests/chaos/purger-child.ts') });
  // As limpezas param primeiro, para que sobrem execuções inteiras.
  const stop = async () => {
    await purgers.stop();
    await workers.stop();
  };
  let db: SqliteDatabase | undefined;

  try {
    // Quem cria os pedidos e manda os sinais não está em teste: espera pela trava quanto for preciso.
    db = openDatabase(setup.databasePath, { busyTimeoutMs: 60_000 });
    const store = createSqliteStore(db);
    const countPending = db.prepare<[], number>("SELECT count(*) FROM executions WHERE status = 'PENDING'").pluck();
    // Quem está suspenso não ocupa um worker, então não conta como trabalho à espera.
    const countReady = db
      .prepare<[Version], number>(
        "SELECT count(*) FROM executions WHERE status = 'PENDING' AND wait_key IS NULL AND workflow_version = ?",
      )
      .pluck();
    const approver = new Approver(db, store);

    const inputs = new Map<string, PedidoInput>();
    const insister = new Insister(db, store, inputs, createRandom(`${seed}/insistencias`));
    const queues = ([1, 2] as const).map((version) => {
      const pedido = createPedido(() => {}, () => {}, version);
      const random = orders[version];
      let created = 0;
      return () => {
        for (let ready = countReady.get(version) ?? 0; ready < BACKLOG[version]; ready++) {
          const valor = Math.floor(random.between(1, 1_000));
          const separacaoMs = Math.floor(random.between(0, 300));
          // Longo o bastante para um worker ocupado chegar antes do prazo depois de um sinal.
          const prazoMs = Math.floor(random.between(300, 1_500));
          const plan = drawSignalPlan(random);
          const input = {
            id: `pedido-v${version}-${++created}`,
            versao: version,
            valor,
            esperas: { separacaoMs, prazoMs: plan?.longDeadline ? prazoMs + LONG_DEADLINE_MS : prazoMs },
          };
          startExecution(store, pedido, input, { executionId: input.id });
          inputs.set(input.id, input);
          if (plan !== undefined) approver.follow(input.id, plan);
        }
      };
    });
    const fillQueue = () => {
      for (const fill of queues) fill();
    };

    fillQueue();
    workers.start();
    purgers.start();

    const startedAt = performance.now();
    const elapsedMs = () => performance.now() - startedAt;
    const nextKillDelay = () => crashes.between(200, 700);
    let nextKillAt = nextKillDelay();
    const nextPurgeKillDelay = () => purgeCrashes.between(1_000, 3_000);
    let nextPurgeKillAt = nextPurgeKillDelay();
    let nextProgressAt = PROGRESS_INTERVAL_MS;
    let kills = 0;
    // Um processo que cai sozinho já reprovou o teste: não adianta insistir até o fim do prazo.
    while (elapsedMs() < seconds * 1_000 && [...workers.exits, ...purgers.exits].every(isExpectedExit)) {
      await sleep(TICK_MS, undefined, { signal });
      fillQueue();
      approver.tick();
      await insister.tick();
      if (!workers.deployed && elapsedMs() >= DEPLOY_AT * seconds * 1_000) {
        kills += workers.deploy();
        onProgress(`${Math.round(elapsedMs() / 1_000)} s: workers atualizados, com a versão 2 do workflow`);
      }
      if (elapsedMs() >= nextKillAt) {
        if (workers.kill(Math.floor(crashes.between(0, WORKERS)))) kills++;
        nextKillAt = elapsedMs() + nextKillDelay();
      }
      if (elapsedMs() >= nextPurgeKillAt) {
        purgers.kill(Math.floor(purgeCrashes.between(0, PURGERS)));
        nextPurgeKillAt = elapsedMs() + nextPurgeKillDelay();
      }
      if (elapsedMs() >= nextProgressAt) {
        onProgress(`${Math.round(elapsedMs() / 1_000)} s: ${inputs.size} execuções criadas, ${kills} workers mortos`);
        nextProgressAt += PROGRESS_INTERVAL_MS;
      }
    }

    const drainStartedAt = performance.now();
    while ((countPending.get() ?? 0) > 0 && performance.now() - drainStartedAt < DRAIN_LIMIT_MS) {
      await sleep(TICK_MS, undefined, { signal });
      approver.tick();
      await insister.tick();
    }
    const drainSeconds = (performance.now() - drainStartedAt) / 1_000;
    await stop();

    const journal = [...workers.journal, ...purgers.journal, ...approver.journal, ...insister.journal];
    const evidence = readEvidence(db, [...inputs.values()], journal, [...workers.exits, ...purgers.exits]);
    return { ...verify(evidence), evidence, kills, purgeKills: purgers.deaths, drainSeconds };
  } finally {
    // Vale também em caso de erro. Primeiro os processos, porque o Windows não apaga arquivos abertos.
    await stop();
    db?.close();
    rmSync(directory, { recursive: true, maxRetries: 10, retryDelay: 100 });
    compiled.remove();
  }
}

interface SignalPlan {
  /** Quando enviar: já, assim que a espera começar ou a esta distância do prazo dela. */
  readonly when: 'now' | 'on-wait' | number;
  /** Se envia duas vezes. */
  readonly repeated: boolean;
  /** Se o prazo é longo. Só para quem recebe o sinal assim que a espera começa: ninguém chega a esperar tanto. */
  readonly longDeadline: boolean;
}

/**
 * Sorteia o que fazer com um pedido novo. Um em cada cinco fica sem resposta. Todos os sorteios saem aqui, e não na hora do
 * envio, para que a semente os repita qualquer que seja a velocidade dos workers.
 */
function drawSignalPlan(random: Random): SignalPlan | undefined {
  const draw = random.next();
  const deadlineOffset = Math.floor(random.between(-40, 20));
  const repeated = random.chance(1 / 3);
  if (draw < 0.25) return { when: 'now', repeated, longDeadline: false };
  if (draw < 0.6) return { when: 'on-wait', repeated, longDeadline: draw < 0.4 };
  if (draw < 0.8) return { when: deadlineOffset, repeated, longDeadline: false };
  return undefined;
}

/** Quem aprova os pedidos: envia sinais de fora dos workers e anota a resposta do motor. */
class Approver {
  readonly journal: SignalEntry[] = [];
  readonly #store: ExecutionStore;
  readonly #selectWaiting: () => { readonly id: string; readonly until: number }[];
  readonly #plans = new Map<string, SignalPlan>();
  #scheduled: { readonly executionId: string; readonly at: number; readonly repeated: boolean }[] = [];

  constructor(db: SqliteDatabase, store: ExecutionStore) {
    this.#store = store;
    const select = db.prepare<[string], { id: string; until: number }>(
      'SELECT id, next_attempt_at AS until FROM executions WHERE wait_key = ?',
    );
    this.#selectWaiting = () => select.all(SIGNAL_KEY);
  }

  /** Cuida de um pedido recém-criado. */
  follow(executionId: string, plan: SignalPlan): void {
    if (plan.when === 'now') this.#send(executionId, plan.repeated);
    else this.#plans.set(executionId, plan);
  }

  tick(): void {
    for (const { id, until } of this.#selectWaiting()) {
      const plan = this.#plans.get(id);
      if (plan === undefined) continue;
      this.#plans.delete(id);
      if (typeof plan.when === 'string') this.#send(id, plan.repeated);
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

interface PoolSetup extends Pick<PoolOptions, 'scriptPath' | 'directory'> {
  readonly databasePath: string;
  readonly seed: string;
}

/** Os workers e as versões que cada um registra. */
class WorkerPool extends ProcessPool {
  readonly #setup: PoolSetup;
  #deployed = false;

  constructor(setup: PoolSetup) {
    super({ ...setup, name: 'worker', size: WORKERS });
    this.#setup = setup;
  }

  get deployed(): boolean {
    return this.#deployed;
  }

  /** Mata os workers que mudam de versão. Os substitutos já nascem atualizados. Devolve quantos matou. */
  deploy(): number {
    this.#deployed = true;
    return AFTER_DEPLOY.filter((versions, slot) => versions.join() !== BEFORE_DEPLOY.join() && this.kill(slot)).length;
  }

  protected override configOf({ number, slot, journalPath }: PoolMember): ChaosChildConfig {
    return {
      databasePath: this.#setup.databasePath,
      journalPath,
      seed: `${this.#setup.seed}/${number}`,
      versions: this.#deployed ? (AFTER_DEPLOY[slot] ?? BEFORE_DEPLOY) : BEFORE_DEPLOY,
      leaseMs: LEASE_MS,
      maxPauseMs: 30,
      stallRate: 0.02,
      failureRate: 0.03,
    };
  }
}

/** As limpezas do histórico, que disputam entre si as mesmas execuções. */
class PurgerPool extends ProcessPool {
  readonly #setup: PoolSetup;

  constructor(setup: PoolSetup) {
    super({ ...setup, name: 'limpeza', size: PURGERS });
    this.#setup = setup;
  }

  protected override configOf({ number, journalPath }: PoolMember): PurgerChildConfig {
    return {
      databasePath: this.#setup.databasePath,
      journalPath,
      seed: `${this.#setup.seed}/limpezas/${number}`,
      purger: number,
      olderThanMs: PURGE_OLDER_THAN_MS,
      maxPauseMs: 500,
    };
  }
}
