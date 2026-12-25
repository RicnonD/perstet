import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startExecution } from '../src/core/run.js';
import { sendSignal } from '../src/core/signal.js';
import { openDatabase, type SqliteDatabase } from '../src/store/database.js';
import { createSqliteStore } from '../src/store/sqlite-store.js';
import type { CrashChildConfig } from './chaos/crash-child.js';
import { type JournalEntry, readEvidence, readJournal, type SignalEntry } from './chaos/evidence.js';
import { createPedido, SIGNAL_KEY } from './chaos/pedido.js';
import { ChildProcesses } from './chaos/processes.js';
import { verify } from './chaos/verify.js';
import { type CompiledTests, compileTests } from './support/compile.js';
import { readHistory } from './support/history.js';

const NOW = 1_000_000;
const LEASE_MS = 30_000;
const SEPARACAO_MS = 100_000;
const PRAZO_MS = 200_000;
const APPROVAL = 42;
const input = { id: 'p1', valor: 5, esperas: { separacaoMs: SEPARACAO_MS, prazoMs: PRAZO_MS } };
/** Um filho que se mata sai assim. No Windows não há sinais, e o código 1 é o mesmo de um erro comum. */
const KILLED = process.platform === 'win32' ? { code: 1, signal: null } : { code: null, signal: 'SIGKILL' };
const FINISHED = { code: 0, signal: null, stderr: '' };

let compiled: CompiledTests;
let directory: string;
let children: ChildProcesses;
const connections: SqliteDatabase[] = [];

beforeAll(() => {
  compiled = compileTests();
  directory = mkdtempSync(join(tmpdir(), 'dee-crash-wait-'));
  children = new ChildProcesses();
});

afterAll(async () => {
  await children?.killAll();
  for (const connection of connections) connection.close();
  if (directory !== undefined) rmSync(directory, { recursive: true, maxRetries: 10, retryDelay: 100 });
  compiled?.remove();
});

interface Row {
  readonly status: string;
  readonly wait_key: string | null;
  readonly attempts: number;
  readonly next_attempt_at: number;
  readonly lease_expires_at: number | null;
}

/** Um pedido em um banco próprio, em que cada rodada é um processo com o relógio parado. */
function createScenario(name: string) {
  const databasePath = join(directory, `${name}.db`);
  const db = openDatabase(databasePath);
  connections.push(db);
  const store = createSqliteStore(db, { now: () => NOW });
  startExecution(store, createPedido(() => {}), input, { executionId: input.id });
  const journal: JournalEntry[] = [];
  let processes = 0;

  return {
    db,
    row: () => db.prepare('SELECT * FROM executions').get() as Row,
    history: () => readHistory(store, input.id),
    async run(now: number, config: Pick<CrashChildConfig, 'crashAt' | 'approve'> = {}) {
      const journalPath = join(directory, `${name}-${++processes}.ndjson`);
      const child = children.start(compiled.pathOf('tests/chaos/crash-child.ts'), {
        ...config,
        databasePath,
        journalPath,
        now,
        leaseMs: LEASE_MS,
      } satisfies CrashChildConfig);
      const exit = await child.exited;
      const entries = readJournal(journalPath);
      journal.push(...entries);
      return { exit, entries };
    },
    /** Envia deste processo, com o relógio em `now`. */
    approve(now: number) {
      const outcome = sendSignal(createSqliteStore(db, { now: () => now }), input.id, SIGNAL_KEY, APPROVAL);
      this.record(now, outcome);
      return outcome;
    },
    record(now: number, outcome: SignalEntry['outcome']) {
      journal.push({
        type: 'signal',
        executionId: input.id,
        key: SIGNAL_KEY,
        value: APPROVAL,
        outcome,
        sentAt: now,
        answeredAt: now,
      });
    },
    verdict: () => verify(readEvidence(db, [input], journal)),
  };
}

const started = ['WORKFLOW_STARTED', 'ATTEMPT_STARTED', 'STEP_STARTED reservar', 'STEP_COMPLETED reservar'];
const asleep = [...started, 'WAIT_STARTED separacao', 'ATTEMPT_SUSPENDED'];
const awake = [...asleep, 'ATTEMPT_STARTED'];

describe.concurrent('um processo morre em volta de uma espera, e outro retoma', () => {
  it.each([
    {
      name: 'antes de gravar a espera: ela só começa a contar na retomada',
      crashAt: 'before WAIT_STARTED separacao',
      history: started,
      heldLease: true,
      until: NOW + LEASE_MS + SEPARACAO_MS,
    },
    {
      name: 'com a espera gravada e antes de suspender: a hora gravada continua valendo',
      crashAt: 'after WAIT_STARTED separacao',
      history: [...started, 'WAIT_STARTED separacao'],
      heldLease: true,
      until: NOW + SEPARACAO_MS,
    },
    {
      name: 'dentro da transação que suspende, antes do commit: nada fica pela metade',
      crashAt: 'inside ATTEMPT_SUSPENDED',
      history: [...started, 'WAIT_STARTED separacao'],
      heldLease: true,
      until: NOW + SEPARACAO_MS,
    },
    {
      name: 'durante a espera: ninguém percebe, porque ela não depende de nenhum processo',
      crashAt: 'after ATTEMPT_SUSPENDED',
      history: asleep,
      heldLease: false,
      until: NOW + SEPARACAO_MS,
    },
  ])('$name', async ({ crashAt, history, heldLease, until }) => {
    const scenario = createScenario(crashAt.replaceAll(' ', '-'));

    const first = await scenario.run(NOW, { crashAt });
    expect(first.exit).toMatchObject(KILLED);
    expect(first.entries.at(-1)).toEqual({ type: 'crash', point: crashAt });
    expect(scenario.history()).toEqual(history);
    expect(scenario.row().lease_expires_at).toBe(heldLease ? NOW + LEASE_MS : null);

    // Sem lease para vencer, a execução já está na espera. Com ele, outro worker assume e a leva até lá.
    if (heldLease) expect((await scenario.run(NOW + LEASE_MS)).exit).toEqual(FINISHED);
    expect(scenario.row()).toMatchObject({
      status: 'PENDING',
      wait_key: 'separacao',
      attempts: 0,
      next_attempt_at: until,
      lease_expires_at: null,
    });

    expect((await scenario.run(until)).exit).toEqual(FINISHED);
    expect(scenario.row()).toMatchObject({ wait_key: SIGNAL_KEY, next_attempt_at: until + PRAZO_MS });
    expect(scenario.approve(until + 1)).toBe('accepted');
    expect((await scenario.run(until + 2)).exit).toEqual(FINISHED);

    expect(scenario.row().status).toBe('COMPLETED');
    const { violations, stats } = scenario.verdict();
    expect(violations).toEqual([]);
    expect(stats).toMatchObject({ completedSteps: 3, effects: 3, suspensions: 2, expiredLeases: heldLease ? 1 : 0 });
  });

  it.each([
    {
      name: 'dentro da transação que conclui a espera: a retomada a conclui de novo, e só uma vez',
      crashAt: 'inside WAIT_COMPLETED separacao',
      history: awake,
    },
    {
      name: 'logo depois de a espera terminar: ela não recomeça',
      crashAt: 'after WAIT_COMPLETED separacao',
      history: [...awake, 'WAIT_COMPLETED separacao'],
    },
  ])('$name', async ({ crashAt, history }) => {
    const scenario = createScenario(crashAt.replaceAll(' ', '-'));
    const until = NOW + SEPARACAO_MS;
    await scenario.run(NOW);
    expect(scenario.history()).toEqual(asleep);

    const crashed = await scenario.run(until, { crashAt });
    expect(crashed.exit).toMatchObject(KILLED);
    expect(scenario.history()).toEqual(history);

    // O prazo do sinal passa sem resposta desta vez.
    const resumed = until + LEASE_MS;
    expect((await scenario.run(resumed)).exit).toEqual(FINISHED);
    expect(scenario.row()).toMatchObject({ wait_key: SIGNAL_KEY, next_attempt_at: resumed + PRAZO_MS });
    expect((await scenario.run(resumed + PRAZO_MS)).exit).toEqual(FINISHED);

    expect(scenario.row().status).toBe('COMPLETED');
    const { violations, stats } = scenario.verdict();
    expect(violations).toEqual([]);
    expect(stats).toMatchObject({ completedSteps: 3, effects: 3, timeouts: 1, expiredLeases: 1 });
  });
});

describe.concurrent('quem envia o sinal morre', () => {
  async function waitForApproval(name: string) {
    const scenario = createScenario(name);
    await scenario.run(NOW);
    const askedAt = NOW + SEPARACAO_MS;
    await scenario.run(askedAt);
    expect(scenario.row()).toMatchObject({ wait_key: SIGNAL_KEY });
    return { scenario, askedAt };
  }
  const approve = { executionId: input.id, value: APPROVAL };
  const signals = (db: SqliteDatabase) => db.prepare('SELECT payload FROM signals').pluck().all();

  it('dentro da transação do envio: nem o sinal nem o despertar ficam gravados, e o reenvio é aceito', async () => {
    const { scenario, askedAt } = await waitForApproval('inside-signal');
    const before = scenario.row();

    const sender = await scenario.run(askedAt + 1, { approve, crashAt: 'inside signal' });

    expect(sender.exit).toMatchObject(KILLED);
    expect(sender.entries).toEqual([{ type: 'crash', point: 'inside signal' }]);
    expect(scenario.row()).toEqual(before);
    expect(signals(scenario.db)).toEqual([]);
    expect(scenario.approve(askedAt + 2)).toBe('accepted');
    await scenario.run(askedAt + 3);
    expect(scenario.verdict()).toMatchObject({ violations: [], stats: { executions: 1, wokenBySignal: 1 } });
  });

  it('logo depois do envio: o sinal é entregue, e o reenvio não muda nada', async () => {
    const { scenario, askedAt } = await waitForApproval('after-signal');

    const sender = await scenario.run(askedAt + 1, { approve, crashAt: 'after signal' });
    scenario.record(askedAt + 1, 'accepted');

    expect(sender.exit).toMatchObject(KILLED);
    expect(signals(scenario.db)).toEqual([String(APPROVAL)]);
    expect(scenario.approve(askedAt + 2)).toBe('duplicate');
    await scenario.run(askedAt + 3);
    expect(scenario.approve(askedAt + 4)).toBe('duplicate');
    expect(scenario.verdict()).toMatchObject({ violations: [], stats: { executions: 1, wokenBySignal: 1 } });
  });
});
