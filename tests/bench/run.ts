import { closeSync, copyFileSync, fsyncSync, mkdirSync, mkdtempSync, openSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { startExecution } from '../../src/core/run.js';
import { openDatabase } from '../../src/store/database.js';
import { createSqliteStore } from '../../src/store/sqlite-store.js';
import { ChildProcesses } from '../chaos/processes.js';
import { type CompiledTests, compileTests } from '../support/compile.js';
import type { BenchChildConfig } from './bench-child.js';
import { readMeasured, readTotals, seed } from './database.js';
import {
  type BenchResult,
  type CreationMetrics,
  type ReferenceMetrics,
  type RunMetrics,
  toMetrics,
} from './metrics.js';
import { Rendezvous, type Start } from './rendezvous.js';
import {
  CREATION_TEMPLATES,
  type CreationTemplateId,
  type Scenario,
  type ScenarioId,
  SCENARIOS,
  type TemplateId,
  TEMPLATES,
} from './scenarios.js';
import { percentile, perSecond } from './stats.js';
import { findCreationProblems, findRunProblems, type RunEvidence, type Totals } from './verify.js';
import { createWorkload } from './workload.js';

export const REPETITIONS = 5;
export const WARMUP_MS = 300;
export const WINDOW_MS = 800;
/** Medidas feitas neste processo: criação de execuções e referência do disco. */
const LOCAL_WARMUP_MS = 100;
const LOCAL_WINDOW_MS = 300;
/** Quanto esperar os workers abrirem o banco e, depois da janela, terminarem a execução em andamento. */
const CHILD_LIMIT_MS = 30_000;
const TICK_MS = 10;

export interface BenchOptions {
  /** Interrompe a medição. */
  readonly signal: AbortSignal;
  readonly onProgress: (message: string) => void;
}

/** A medição não vale: algo que devia ter acontecido não aconteceu. */
export class InvalidMeasurementError extends Error {
  override readonly name = 'InvalidMeasurementError';

  constructor(what: string, problems: readonly string[]) {
    super(`${what}:\n${problems.map((problem) => `  - ${problem}`).join('\n')}`);
  }
}

/** Roda todos os cenários `REPETITIONS` vezes e confere cada rodada no banco. */
export async function runBench({ signal, onProgress }: BenchOptions): Promise<BenchResult> {
  const compiled = compileTests();
  const bench = new Bench(compiled, signal);
  try {
    onProgress('Preparando os bancos...');
    await bench.prepareTemplates();

    const runs = emptyLists<ScenarioId, RunMetrics>(Object.keys(SCENARIOS) as ScenarioId[]);
    const creation = emptyLists<CreationTemplateId, CreationMetrics>(CREATION_TEMPLATES);
    const reference: ReferenceMetrics[] = [];
    const tasks: (() => Promise<unknown> | unknown)[] = [
      () => reference.push(bench.measureReference()),
      ...CREATION_TEMPLATES.map((id) => () => creation[id].push(bench.measureCreation(id))),
      ...(Object.keys(SCENARIOS) as ScenarioId[]).map((id) => async () => runs[id].push(await bench.run(id))),
    ];

    for (let repetition = 1; repetition <= REPETITIONS; repetition++) {
      onProgress(`Repetição ${repetition} de ${REPETITIONS}...`);
      // Todos os cenários a cada repetição, em ordem alternada: uma carga passageira na máquina, ou o aquecimento do
      // processador, não cai sempre sobre o mesmo cenário.
      for (const task of repetition % 2 === 1 ? tasks : tasks.toReversed()) {
        signal.throwIfAborted();
        await task();
      }
    }
    return { runs, creation, reference };
  } finally {
    // Vale também em caso de erro. Primeiro os processos, porque o Windows não apaga arquivos abertos.
    await bench.stop();
    compiled.remove();
  }
}

class Bench {
  readonly #scriptPath: string;
  readonly #directory: string;
  readonly #signal: AbortSignal;
  readonly #children = new ChildProcesses();
  readonly #totals = new Map<TemplateId, Totals>();

  constructor(compiled: CompiledTests, signal: AbortSignal) {
    this.#scriptPath = compiled.pathOf('tests/bench/bench-child.ts');
    // Junto do código compilado, no disco do projeto. A pasta temporária do sistema pode ficar na memória, em alguns
    // Linux, e aí o `synchronous = FULL` sairia de graça.
    this.#directory = compiled.pathOf('bancos');
    this.#signal = signal;
    mkdirSync(this.#directory);
  }

  async prepareTemplates(): Promise<void> {
    for (const id of Object.keys(TEMPLATES) as TemplateId[]) {
      const db = openDatabase(this.#templatePath(id));
      try {
        await seed(db, TEMPLATES[id]);
        this.#totals.set(id, readTotals(db));
      } finally {
        // Última conexão: o SQLite passa o WAL para o `.db`, que fica pronto para ser copiado sozinho.
        db.close();
      }
    }
  }

  async run(id: ScenarioId): Promise<RunMetrics> {
    const evidence = await this.#collect(SCENARIOS[id]);
    const problems = findRunProblems(evidence);
    if (problems.length > 0) throw new InvalidMeasurementError(`Cenário "${id}"`, problems);
    return toMetrics(evidence, WINDOW_MS);
  }

  /** `startExecution` neste processo, uma chamada por vez e sem nenhum worker rodando. */
  measureCreation(id: CreationTemplateId): CreationMetrics {
    return this.#withDirectory((directory) => {
      const { databasePath } = new Rendezvous(directory);
      this.#copyTemplate(id, databasePath);
      const db = openDatabase(databasePath);
      try {
        const store = createSqliteStore(db);
        const workload = createWorkload();
        const before = readTotals(db).executions;
        const { durations, warmupCount, rate } = timeRepeatedly(() => startExecution(store, workload, 1));
        const created = warmupCount + durations.length;
        const problems = findCreationProblems({ created, before, after: readTotals(db).executions });
        if (problems.length > 0) throw new InvalidMeasurementError(`Criação no banco "${id}"`, problems);
        return { perSecond: rate, p50: percentile(durations, 0.5), p99: percentile(durations, 0.99), created };
      } finally {
        db.close();
      }
    });
  }

  /** Transações mínimas, com a mesma configuração do motor: o teto que o disco impõe a quem confirma uma por vez. */
  measureReference(): ReferenceMetrics {
    return this.#withDirectory((directory) => {
      const db = openDatabase(new Rendezvous(directory).databasePath);
      try {
        db.exec('CREATE TABLE minimal (value INTEGER NOT NULL) STRICT');
        const insert = db.prepare('INSERT INTO minimal (value) VALUES (1)');
        const { durations, rate } = timeRepeatedly(() => insert.run());
        return { perSecond: rate, p50: percentile(durations, 0.5) };
      } finally {
        db.close();
      }
    });
  }

  async stop(): Promise<void> {
    await this.#children.killAll();
  }

  async #collect({ template, workers, stepMs }: Scenario): Promise<RunEvidence> {
    const directory = this.#createDirectory();
    try {
      const rendezvous = new Rendezvous(directory);
      this.#copyTemplate(template, rendezvous.databasePath);

      const numbers = Array.from({ length: workers }, (_, index) => index + 1);
      const exits: RunEvidence['exits'][number][] = [];
      for (const worker of numbers) {
        const config: BenchChildConfig = { directory, worker, stepMs };
        void this.#children.start(this.#scriptPath, config).exited.then((exit) => exits.push({ worker, ...exit }));
      }

      // Abrir os processos fica fora da medida: ninguém começa antes de todos estarem prontos.
      const allReady = () => numbers.every((worker) => rendezvous.isReady(worker));
      await this.#waitUntil(() => exits.length > 0 || allReady());
      let window: Start = { from: 0, until: 0 };
      if (exits.length === 0 && allReady()) {
        const from = Date.now() + WARMUP_MS;
        window = { from, until: from + WINDOW_MS };
        rendezvous.announceStart(window);
        await this.#waitUntil(() => exits.length === workers, WARMUP_MS + WINDOW_MS + CHILD_LIMIT_MS);
      }
      // Quem não terminou no prazo não aparece em `exits` ou aparece como morto: as duas coisas reprovam a rodada.
      await this.#children.killAll();

      const db = openDatabase(rendezvous.databasePath);
      try {
        return {
          workers,
          exits,
          reports: numbers.flatMap((worker) => rendezvous.readReport(worker) ?? []),
          before: this.#totals.get(template) as Totals,
          after: readTotals(db),
          measured: readMeasured(db, window),
        };
      } finally {
        db.close();
      }
    } finally {
      await this.#children.killAll();
      removeDirectory(directory);
    }
  }

  async #waitUntil(condition: () => boolean, limitMs = CHILD_LIMIT_MS): Promise<void> {
    const deadline = performance.now() + limitMs;
    while (!condition() && performance.now() < deadline) await sleep(TICK_MS, undefined, { signal: this.#signal });
  }

  #withDirectory<T>(operation: (directory: string) => T): T {
    const directory = this.#createDirectory();
    try {
      return operation(directory);
    } finally {
      removeDirectory(directory);
    }
  }

  #createDirectory(): string {
    return mkdtempSync(join(this.#directory, 'rodada-'));
  }

  #templatePath(id: TemplateId): string {
    return join(this.#directory, `${id}.db`);
  }

  /** Só volta com a cópia já no disco. Senão, a gravação dela disputaria com a rodada, e mais nos bancos grandes. */
  #copyTemplate(id: TemplateId, path: string): void {
    copyFileSync(this.#templatePath(id), path);
    const file = openSync(path, 'r+');
    try {
      fsyncSync(file);
    } finally {
      closeSync(file);
    }
  }
}

function removeDirectory(directory: string): void {
  rmSync(directory, { recursive: true, maxRetries: 10, retryDelay: 100 });
}

function emptyLists<Key extends string, Value>(keys: readonly Key[]): Record<Key, Value[]> {
  return Object.fromEntries(keys.map((key) => [key, [] as Value[]])) as Record<Key, Value[]>;
}

/** Repete `operation` durante o aquecimento e depois durante a janela, medindo cada chamada só na janela. */
function timeRepeatedly(operation: () => unknown): {
  readonly durations: readonly number[];
  readonly warmupCount: number;
  readonly rate: number;
} {
  let warmupCount = 0;
  const warmupEndsAt = performance.now() + LOCAL_WARMUP_MS;
  while (performance.now() < warmupEndsAt) {
    operation();
    warmupCount++;
  }
  const durations: number[] = [];
  const startedAt = performance.now();
  let now = startedAt;
  while (now - startedAt < LOCAL_WINDOW_MS) {
    operation();
    const finishedAt = performance.now();
    durations.push(finishedAt - now);
    now = finishedAt;
  }
  return { durations, warmupCount, rate: perSecond(durations.length, now - startedAt) };
}
