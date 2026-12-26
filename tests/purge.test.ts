import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { purgeHistory } from '../src/core/purge.js';
import { runExecution, startExecution } from '../src/core/run.js';
import { sendSignal } from '../src/core/signal.js';
import { type Workflow, workflow } from '../src/core/workflow.js';
import { openDatabase, type SqliteDatabase } from '../src/store/database.js';
import { createSqliteStore, type SqliteStore } from '../src/store/sqlite-store.js';
import type { Lease } from '../src/worker/queue.js';
import { seed } from './bench/database.js';
import { ManualClock } from './support/clock.js';

const DAY = 24 * 60 * 60 * 1_000;
const LEASE_MS = 30_000;
const failure = { name: 'Error', message: 'API fora do ar' };

let directory: string;
let connections: SqliteDatabase[];
let clock: ManualClock;
let db: SqliteDatabase;
let store: SqliteStore;

function open(busyTimeoutMs = 0): SqliteDatabase {
  const connection = openDatabase(join(directory, 'test.db'), { busyTimeoutMs });
  connections.push(connection);
  return connection;
}

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'dee-purge-'));
  connections = [];
  clock = new ManualClock();
  db = open();
  store = createSqliteStore(db, { now: clock.now });
});

afterEach(() => {
  for (const connection of connections) connection.close();
  rmSync(directory, { recursive: true });
});

const charge = vi.fn(() => 'recibo');
const pedido = workflow('pedido', ({ step }, _input: string) => step('cobrar', charge));

beforeEach(() => {
  charge.mockClear();
});

/** Cria uma execução e a leva até o fim, sem worker. */
async function complete(id: string): Promise<void> {
  startExecution(store, pedido, 'teclado', { executionId: id });
  await runExecution(store, pedido, id);
}

function acquire(): Lease {
  const lease = store.acquire({ workflows: [pedido], leaseMs: LEASE_MS, maxAttempts: 10 });
  if (lease === undefined) throw new Error('Nenhuma execução disponível.');
  return lease;
}

const readAll = () =>
  ['executions', 'events', 'signals'].map((table) => db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all());
const purgedIds = () => db.prepare('SELECT id FROM executions WHERE purged_at IS NOT NULL ORDER BY rowid').pluck().all();
const countOf = (table: string) => db.prepare(`SELECT count(*) FROM ${table}`).pluck().get();

/**
 * Roda `between` logo depois da primeira consulta que contém `fragment`, em um armazenamento criado para isto. É como outro
 * processo que age entre dois comandos do motor.
 */
function interceptQuery(fragment: string, method: 'get' | 'all', between: () => void): SqliteStore {
  const connection = open();
  const prepare = connection.prepare.bind(connection);
  let pending = true;
  let matches = 0;
  vi.spyOn(connection, 'prepare').mockImplementation(((sql: string) => {
    const statement = prepare(sql);
    if (!sql.includes(fragment)) return statement;
    matches++;
    const query = statement[method].bind(statement) as (...args: unknown[]) => unknown;
    statement[method] = ((...args: unknown[]) => {
      const result = query(...args);
      if (pending) {
        pending = false;
        between();
      }
      return result;
    }) as never;
    return statement;
  }) as typeof connection.prepare);
  const intercepted = createSqliteStore(connection, { now: clock.now });
  expect(matches).toBe(1);
  return intercepted;
}

describe('o que sai e o que fica', () => {
  it('apaga os eventos e os sinais, e da execução só muda a hora da limpeza', async () => {
    await complete('limpa');
    startExecution(store, pedido, 'mouse', { executionId: 'outra' });
    for (const id of ['limpa', 'outra']) db.prepare("INSERT INTO signals VALUES (?, 'aviso', '1', 0)").run(id);
    const [executions, events, signals] = readAll() as Record<string, unknown>[][];
    clock.freeze(5);

    await expect(purgeHistory(store, { olderThanMs: 0 })).resolves.toEqual({ purged: 1 });

    expect(readAll()).toEqual([
      executions?.map((row) => (row['id'] === 'limpa' ? { ...row, purged_at: clock.now() } : row)),
      events?.filter((row) => row['execution_id'] === 'outra'),
      signals?.filter((row) => row['execution_id'] === 'outra'),
    ]);
  });

  it('só alcança quem terminou há mais tempo que o prazo, sem incluir o instante exato', async () => {
    await complete('exec-1');

    clock.freeze(DAY);
    await expect(purgeHistory(store, { olderThanMs: DAY })).resolves.toEqual({ purged: 0 });
    expect(countOf('events')).toBe(4);

    clock.freeze(1);
    await expect(purgeHistory(store, { olderThanMs: DAY })).resolves.toEqual({ purged: 1 });
    expect(countOf('events')).toBe(0);
  });

  it('conta o prazo do fim da execução, e não do começo', async () => {
    startExecution(store, pedido, 'teclado', { executionId: 'demorada' });
    clock.freeze(10 * DAY);
    await runExecution(store, pedido, 'demorada');
    clock.freeze(DAY);

    await expect(purgeHistory(store, { olderThanMs: 5 * DAY })).resolves.toEqual({ purged: 0 });

    clock.freeze(5 * DAY);
    await expect(purgeHistory(store, { olderThanMs: 5 * DAY })).resolves.toEqual({ purged: 1 });
  });

  it('não toca em nenhuma execução que ainda pode andar, por mais antiga que seja', async () => {
    const start = (id: string) => startExecution(store, pedido, 'teclado', { executionId: id });
    start('morta');
    acquire().deadLetter(failure);
    start('devolvida');
    acquire().deadLetter(failure);
    store.requeue('devolvida');
    acquire().retryIn(100 * DAY, failure);
    start('a-espera');
    const { store: held } = acquire();
    held.appendEvent('a-espera', 3, { type: 'WAIT_STARTED', stepKey: 'a', payload: '{"kind":"signal","until":null}' });
    held.settleWait('a-espera', 4, 'a', { kind: 'signal', until: null });
    sendSignal(store, 'a-espera', 'outra-chave', 1);
    start('lease-vencido');
    acquire();
    clock.freeze(100 * DAY - 1);
    start('com-lease');
    db.exec(`UPDATE executions SET lease_expires_at = ${clock.now() + LEASE_MS}, lease_token = 1 WHERE id = 'com-lease'`);
    start('na-fila');
    const before = readAll();
    clock.freeze(1);

    await expect(purgeHistory(store, { olderThanMs: 0 })).resolves.toEqual({ purged: 0 });

    expect(readAll()).toEqual(before);
  });

  it('não apaga uma execução marcada como concluída sem o evento que diz quando', async () => {
    startExecution(store, pedido, 'teclado', { executionId: 'estranha' });
    db.exec("UPDATE executions SET status = 'COMPLETED'");
    clock.freeze(DAY);

    await expect(purgeHistory(store, { olderThanMs: 0 })).resolves.toEqual({ purged: 0 });
    expect(countOf('events')).toBe(1);
  });

  it.each([Number.NaN, -1, Infinity, -Infinity, '30' as unknown as number, undefined as unknown as number])(
    'recusa o prazo %s, sem apagar nada',
    async (olderThanMs) => {
      await complete('exec-1');
      clock.freeze(DAY);

      await expect(purgeHistory(store, { olderThanMs })).rejects.toThrow(RangeError);
      expect(countOf('events')).toBe(4);
    },
  );
});

describe('uma execução limpa', () => {
  let before: unknown[][];

  beforeEach(async () => {
    startExecution(store, pedido, 'teclado', { executionId: 'exec-1' });
    sendSignal(store, 'exec-1', 'aprovacao', 'sim');
    await runExecution(store, pedido, 'exec-1');
    expect(sendSignal(store, 'exec-1', 'aprovacao', 'sim')).toBe('duplicate');
    clock.freeze(1);
    await purgeHistory(store, { olderThanMs: 0 });
    charge.mockClear();
    before = readAll();
  });

  afterEach(() => {
    expect(charge).not.toHaveBeenCalled();
    expect(readAll()).toEqual(before);
  });

  it('não roda de novo: runExecution diz que o histórico foi apagado, e quando', async () => {
    const purged = { name: 'HistoryPurgedError', executionId: 'exec-1', purgedAt: clock.now() };
    clock.freeze(DAY);

    await expect(runExecution(store, pedido, 'exec-1')).rejects.toThrow(expect.objectContaining(purged));
    await expect(runExecution(store, pedido, 'exec-1')).rejects.toThrow('1970-01-01T00:16:40.001Z');
  });

  it('não roda nem o código fora dos passos, que a recusa do banco não alcança', async () => {
    const body = vi.fn(async () => 'recibo');

    await expect(runExecution(store, workflow('pedido', body), 'exec-1')).rejects.toThrow(
      expect.objectContaining({ name: 'HistoryPurgedError' }),
    );
    expect(body).not.toHaveBeenCalled();
  });

  it.each([
    ['outro workflow', workflow('estorno', async () => charge())],
    ['outra versão', workflow('pedido', async () => charge(), { version: 2 })],
  ])('usada com %s, o erro é o de sempre: a conferência vem antes', async (_name, other) => {
    await expect(runExecution(store, other, 'exec-1')).rejects.toThrow(
      expect.objectContaining({ name: 'WorkflowMismatchError' }),
    );
  });

  it.each(['aprovacao', 'nova'])('recusa o sinal "%s" por atraso, mesmo que ele já tenha sido aceito um dia', (key) => {
    expect(() => sendSignal(store, 'exec-1', key, 'sim')).toThrow(
      expect.objectContaining({ name: 'SignalTooLateError', executionId: 'exec-1', signalKey: key }),
    );
  });

  it('continua dona do ID', () => {
    expect(() => startExecution(store, pedido, 'teclado', { executionId: 'exec-1' })).toThrow(
      expect.objectContaining({ name: 'ExecutionAlreadyExistsError' }),
    );
  });

  it('não volta à fila', () => {
    expect(() => store.requeue('exec-1')).toThrow(expect.objectContaining({ name: 'NotDeadLetteredError' }));
    expect(store.acquire({ workflows: [pedido], leaseMs: LEASE_MS, maxAttempts: 10 })).toBeUndefined();
  });

  it('não é limpa outra vez', async () => {
    clock.freeze(DAY);

    await expect(purgeHistory(store, { olderThanMs: 0 })).resolves.toEqual({ purged: 0 });
  });
});

describe('limpeza no meio do trabalho de outro processo', () => {
  const purgeFromOutside = () => {
    clock.freeze(1);
    // Um lote basta, e ele termina antes da primeira pausa.
    void purgeHistory(createSqliteStore(open(), { now: clock.now }), { olderThanMs: 0 });
    expect(purgedIds()).toEqual(['exec-1']);
  };

  it('entre a leitura da execução e a dos eventos: a leitura é toda do mesmo instante', async () => {
    await complete('exec-1');
    charge.mockClear();
    const reader = interceptQuery('SELECT * FROM executions WHERE id = ?', 'get', purgeFromOutside);

    // Com o histórico vazio de uma execução "não limpa", o workflow recomeçaria.
    await expect(runExecution(reader, pedido, 'exec-1')).resolves.toBe('recibo');
    await expect(runExecution(reader, pedido, 'exec-1')).rejects.toThrow(
      expect.objectContaining({ name: 'HistoryPurgedError' }),
    );
    expect(charge).not.toHaveBeenCalled();
  });

  it.each<[string, Workflow<string, unknown>]>([
    ['um passo', workflow('pedido', ({ step }) => step('cobrar', charge))],
    ['uma espera', workflow('pedido', ({ sleep }) => sleep('pausa', 1_000))],
  ])('com uma rodada sem worker prestes a gravar %s: nada é gravado', async (_name, definition) => {
    startExecution(store, pedido, 'teclado', { executionId: 'exec-1' });
    const history = store.loadExecution('exec-1');
    await runExecution(store, pedido, 'exec-1');
    charge.mockClear();
    purgeFromOutside();

    const late = { ...store, loadExecution: () => history };

    await expect(runExecution(late, definition, 'exec-1')).rejects.toThrow(
      expect.objectContaining({ name: 'HistoryPurgedError', executionId: 'exec-1', purgedAt: clock.now() }),
    );
    expect(charge).not.toHaveBeenCalled();
    expect(countOf('events')).toBe(0);
  });

  it('com uma rodada parada em uma espera já gravada: ela também não é suspensa de novo', async () => {
    const longo = workflow('pedido', ({ sleep }, _input: string) => sleep('pausa', 1_000));
    startExecution(store, longo, 'teclado', { executionId: 'exec-1' });
    await expect(runExecution(store, longo, 'exec-1')).rejects.toThrow(/suspensa/);
    const history = store.loadExecution('exec-1');
    clock.freeze(1_000);
    await runExecution(store, longo, 'exec-1');
    purgeFromOutside();
    const before = readAll();
    // O relógio atrasado faz a espera parecer em andamento.
    clock.freeze(-500);

    await expect(runExecution({ ...store, loadExecution: () => history }, longo, 'exec-1')).rejects.toThrow(
      expect.objectContaining({ name: 'HistoryPurgedError' }),
    );
    expect(readAll()).toEqual(before);
  });
});

describe('lotes', () => {
  /** Execuções concluídas, com 9 eventos cada uma, em um banco sem espera pelo disco. */
  async function fill(history: number): Promise<void> {
    db.pragma('synchronous = OFF');
    await seed(db, { history, queue: 0 });
    // `seed` usa o relógio do sistema.
    clock.freeze(Date.now() + DAY);
  }

  it('apaga em várias transações curtas, e cada uma continua de onde a anterior parou', async () => {
    await fill(250);
    const steps = [];
    let cursor: number | undefined;
    do {
      const { purged, next } = store.purgeBatch(clock.now(), cursor);
      steps.push([purged, next]);
      cursor = next;
    } while (cursor !== undefined);

    expect(steps).toEqual([
      [100, 100],
      [100, 200],
      [50, undefined],
    ]);
    expect([countOf('events'), countOf('executions')]).toEqual([0, 250]);
  });

  it('não volta ao começo a cada lote nem alcança o que termina durante a limpeza', async () => {
    await fill(250);
    const start = clock.now();
    const calls: unknown[] = [];

    await purgeHistory(
      {
        now: clock.now,
        purgeBatch(finishedBefore, cursor) {
          calls.push([finishedBefore, cursor]);
          clock.freeze(1);
          return store.purgeBatch(finishedBefore, cursor);
        },
      },
      { olderThanMs: 10 },
    );

    expect(calls).toEqual([
      [start - 10, undefined],
      [start - 10, 100],
      [start - 10, 200],
    ]);
  });

  it('um histórico longo fecha o lote antes: o que prende o banco são as linhas apagadas', async () => {
    const appendMany = db.prepare(`
      WITH RECURSIVE positions (seq) AS (SELECT 5 UNION ALL SELECT seq + 1 FROM positions WHERE seq < 604)
      INSERT INTO events (execution_id, seq, type, step_key, created_at)
      SELECT ?, seq, 'STEP_STARTED', 'cobrar', 0 FROM positions
    `);
    for (const id of ['a', 'b', 'c']) {
      await complete(id);
      appendMany.run(id);
    }
    clock.freeze(1);

    const first = store.purgeBatch(clock.now());

    expect(first).toEqual({ purged: 2, next: 2 });
    expect(purgedIds()).toEqual(['a', 'b']);
    expect(store.purgeBatch(clock.now(), first.next)).toEqual({ purged: 1, next: undefined });
  });

  it('quem não sai não prende a limpeza: trechos inteiros sem nada a apagar são pulados sem abrir transação', async () => {
    await fill(1);
    db.exec("UPDATE executions SET status = 'PENDING'");
    await seed(db, { history: 0, queue: 2_500 });
    await complete('ultima');
    clock.freeze(1);

    const other = open();
    other.exec('BEGIN IMMEDIATE');
    // Com a escrita reservada por outra conexão, abrir uma transação falharia na hora.
    expect(store.purgeBatch(clock.now())).toEqual({ purged: 0, next: 1_000 });
    expect(store.purgeBatch(clock.now(), 1_000)).toEqual({ purged: 0, next: 2_000 });
    other.exec('COMMIT');

    await expect(purgeHistory(store, { olderThanMs: 0 })).resolves.toEqual({ purged: 1 });
    expect(purgedIds()).toEqual(['ultima']);
  });

  it('procura só no trecho da vez, em vez de percorrer a tabela a cada lote', async () => {
    await fill(500);
    const prepare = vi.spyOn(db, 'prepare');
    createSqliteStore(db, { now: clock.now });
    const queries = prepare.mock.calls.map(([sql]) => sql).filter((sql) => /SELECT rowid, id FROM executions/.test(sql));
    prepare.mockRestore();
    expect(queries).toHaveLength(1);

    for (const statistics of ['', 'ANALYZE']) {
      db.exec(statistics);
      const plan = db
        .prepare<unknown[], { readonly detail: string }>(`EXPLAIN QUERY PLAN ${queries[0]}`)
        .all({ after: 0, until: 100, finishedBefore: 0 })
        .map(({ detail }) => detail);
      expect(plan).toContain('SEARCH executions USING INTEGER PRIMARY KEY (rowid>? AND rowid<?)');
      expect(plan.join()).not.toMatch(/SCAN|TEMP B-TREE/);
    }
  });

  it('deixa o processo respirar entre os lotes', async () => {
    await fill(250);
    const purgedAtEachTurn: unknown[] = [];
    const observer = setInterval(() => purgedAtEachTurn.push(purgedIds().length), 1);

    await purgeHistory(store, { olderThanMs: 0 }).finally(() => clearInterval(observer));

    expect([...new Set(purgedAtEachTurn)].slice(0, 2)).toEqual([100, 200]);
    expect(purgedIds()).toHaveLength(250);
  });
});

describe('disputa pelo banco', () => {
  it('duas limpezas juntas terminam, e cada execução é contada uma vez só', async () => {
    db.pragma('synchronous = OFF');
    await seed(db, { history: 450, queue: 3 });
    clock.freeze(Date.now() + DAY);
    const stores = [open(5_000), open(5_000)].map((connection) => createSqliteStore(connection, { now: clock.now }));

    const results = await Promise.all(stores.map((each) => purgeHistory(each, { olderThanMs: 0 })));

    expect(results.map(({ purged }) => purged).reduce((total, purged) => total + purged)).toBe(450);
    // As duas trabalharam: a disputa aconteceu.
    expect(Math.min(...results.map(({ purged }) => purged))).toBeGreaterThan(0);
    expect(purgedIds()).toHaveLength(450);
    expect(countOf('events')).toBe(3);
  });

  it('o que mudou entre a procura e a gravação é conferido de novo', async () => {
    for (const id of ['ja-limpa', 'reaberta', 'concluida']) await complete(id);
    clock.freeze(1);
    const late = interceptQuery('SELECT rowid, id FROM executions', 'all', () => {
      db.exec(`
        UPDATE executions SET purged_at = 7 WHERE id = 'ja-limpa';
        DELETE FROM events WHERE execution_id = 'ja-limpa';
        UPDATE executions SET status = 'PENDING' WHERE id = 'reaberta';
      `);
    });

    await expect(purgeHistory(late, { olderThanMs: 0 })).resolves.toEqual({ purged: 1 });

    expect(db.prepare('SELECT id, purged_at FROM executions ORDER BY rowid').all()).toEqual([
      { id: 'ja-limpa', purged_at: 7 },
      { id: 'reaberta', purged_at: null },
      { id: 'concluida', purged_at: clock.now() },
    ]);
    expect(countOf('events')).toBe(4);
  });

  it('com o banco ocupado, para com StoreBusyError. O que já saiu fica, e rodar de novo termina', async () => {
    db.pragma('synchronous = OFF');
    await seed(db, { history: 150, queue: 0 });
    clock.freeze(Date.now() + DAY);
    const other = open();
    const purge = purgeHistory(store, { olderThanMs: 0 });
    // O primeiro lote termina antes de `purgeHistory` devolver a promise.
    expect(purgedIds()).toHaveLength(100);
    other.exec('BEGIN IMMEDIATE');

    await expect(purge).rejects.toThrow(
      expect.objectContaining({ name: 'StoreBusyError', executionId: undefined, message: expect.stringContaining('limpeza') }),
    );
    other.exec('COMMIT');

    expect(purgedIds()).toHaveLength(100);
    expect(countOf('events')).toBe(50 * 9);
    await expect(purgeHistory(store, { olderThanMs: 0 })).resolves.toEqual({ purged: 50 });
  });
});
