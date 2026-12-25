import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runExecution, startExecution } from '../src/core/run.js';
import { sendSignal } from '../src/core/signal.js';
import { type Workflow, workflow } from '../src/core/workflow.js';
import { openDatabase, type SqliteDatabase } from '../src/store/database.js';
import { createSqliteStore, type SqliteStore } from '../src/store/sqlite-store.js';
import { createWorker, type Worker } from '../src/worker/worker.js';
import { ManualClock } from './support/clock.js';
import { readHistory } from './support/history.js';

const LEASE_MS = 30_000;
const DAY = 24 * 60 * 60 * 1_000;

let clock: ManualClock;
let db: SqliteDatabase;
let store: SqliteStore;

beforeEach(() => {
  clock = new ManualClock();
  db = openDatabase(':memory:');
  store = createSqliteStore(db, { now: clock.now });
});

afterEach(() => {
  db.close();
});

function worker(...workflows: readonly Workflow<never, unknown>[]): Worker {
  return createWorker(store, workflows, { leaseMs: LEASE_MS, sleep: clock.sleep, random: () => 1 });
}

function row(id: string): Record<string, unknown> {
  return db.prepare('SELECT * FROM executions WHERE id = ?').get(id) as Record<string, unknown>;
}

/** Duas versões com passos incompatíveis. Cada uma devolve o próprio nome. */
const v1 = workflow('pedido', async ({ step }) => {
  await step('reservar', () => {});
  await step('cobrar', () => {});
  return 'v1';
});
const v2 = workflow(
  'pedido',
  async ({ step }) => {
    await step('conferir', () => {});
    await step('cobrar', () => {});
    return 'v2';
  },
  { version: 2 },
);

describe('declaração', () => {
  it('sem versão declarada, vale a 1', () => {
    expect(v1).toMatchObject({ name: 'pedido', version: 1 });
    expect(workflow('pedido', async () => {}, {})).toMatchObject({ version: 1 });
    expect(v2).toMatchObject({ name: 'pedido', version: 2 });
  });

  it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 53, '2', null])('recusa a versão %s', (version) => {
    expect(() => workflow('pedido', async () => {}, { version: version as number })).toThrow(
      expect.objectContaining({ name: 'RangeError', message: expect.stringContaining('"pedido"') }),
    );
  });
});

describe('sem worker', () => {
  it('a execução guarda a versão em que nasceu', () => {
    startExecution(store, v1, undefined, { executionId: 'antiga' });
    startExecution(store, v2, undefined, { executionId: 'nova' });

    expect(store.loadExecution('antiga')).toMatchObject({ workflowName: 'pedido', workflowVersion: 1 });
    expect(store.loadExecution('nova')).toMatchObject({ workflowName: 'pedido', workflowVersion: 2 });
  });

  it('um ID já usado é recusado também em outra versão, e a execução continua na sua', () => {
    startExecution(store, v1, undefined, { executionId: 'exec-1' });

    expect(() => startExecution(store, v2, undefined, { executionId: 'exec-1' })).toThrow(
      expect.objectContaining({ name: 'ExecutionAlreadyExistsError' }),
    );
    expect(store.loadExecution('exec-1')?.workflowVersion).toBe(1);
  });

  it('runExecution recusa outra versão antes de rodar ou gravar qualquer coisa', async () => {
    startExecution(store, v1, undefined, { executionId: 'exec-1' });
    const body = vi.fn(async () => {});

    await expect(runExecution(store, workflow('pedido', body, { version: 2 }), 'exec-1')).rejects.toThrow(
      expect.objectContaining({
        name: 'WorkflowMismatchError',
        expected: 'pedido',
        actual: 'pedido',
        expectedVersion: 1,
        actualVersion: 2,
        message: expect.stringMatching(/versão 1.*versão 2/),
      }),
    );
    expect(body).not.toHaveBeenCalled();
    expect(readHistory(store, 'exec-1')).toEqual(['WORKFLOW_STARTED']);
  });

  it('runExecution não devolve o resultado de uma versão como se fosse o de outra', async () => {
    startExecution(store, v1, undefined, { executionId: 'exec-1' });
    await runExecution(store, v1, 'exec-1');

    await expect(runExecution(store, v2, 'exec-1')).rejects.toThrow(
      expect.objectContaining({ name: 'WorkflowMismatchError', expectedVersion: 1, actualVersion: 2 }),
    );
    await expect(runExecution(store, v1, 'exec-1')).resolves.toBe('v1');
  });
});

describe('worker com mais de uma versão', () => {
  it('cada execução termina na versão em que nasceu, mesmo com a nova já no ar', async () => {
    startExecution(store, v1, undefined, { executionId: 'antiga' });
    startExecution(store, v2, undefined, { executionId: 'nova' });
    const both = worker(v2, v1);

    await expect(both.runOnce()).resolves.toBe('completed');
    await expect(both.runOnce()).resolves.toBe('completed');

    await expect(runExecution(store, v1, 'antiga')).resolves.toBe('v1');
    await expect(runExecution(store, v2, 'nova')).resolves.toBe('v2');
  });

  it('uma execução que dormiu durante a atualização acorda no código antigo', async () => {
    const body = (last: string) => async ({ step, sleep }: Parameters<Workflow<unknown, unknown>['fn']>[0]) => {
      await step('reservar', () => {});
      await sleep('prazo', 3 * DAY);
      return step(last, () => last);
    };
    const before = workflow('pedido', body('enviar'));
    const after = workflow('pedido', body('despachar'), { version: 2 });
    startExecution(store, before, undefined, { executionId: 'exec-1' });
    await expect(worker(before).runOnce()).resolves.toBe('suspended');

    clock.freeze(3 * DAY);
    await expect(worker(after, before).runOnce()).resolves.toBe('completed');

    await expect(runExecution(store, before, 'exec-1')).resolves.toBe('enviar');
  });

  it('recusa a mesma versão duas vezes, e diz qual', () => {
    expect(() => worker(v1, v2, workflow('pedido', async () => {}, { version: 2 }))).toThrow(/"pedido".*versão 2/);
    expect(() => worker(v1, v1)).toThrow(/"pedido".*versão 1/);
  });

  it('aceita o mesmo código em duas versões, quando a mudança não afeta quem está em andamento', async () => {
    const body = async () => 'igual';
    startExecution(store, workflow('pedido', body), undefined, { executionId: 'exec-1' });

    await expect(worker(workflow('pedido', body), workflow('pedido', body, { version: 2 })).runOnce()).resolves.toBe(
      'completed',
    );
  });

  it('versões de workflows diferentes não se confundem', async () => {
    const outro = workflow('estorno', async () => 'estorno', { version: 1 });
    startExecution(store, v1, undefined, { executionId: 'exec-1' });

    // Conhece `pedido` e conhece uma versão 1, mas não a versão 1 de `pedido`.
    await expect(worker(v2, outro).runOnce()).resolves.toBe('idle');
  });

  it('pode conhecer milhares de versões e nomes', async () => {
    const versions = Array.from({ length: 2_000 }, (_, index) =>
      workflow(`w${index % 40}`, async () => index, { version: index + 1 }),
    );
    const last = versions.at(-1) as Workflow<unknown, number>;
    startExecution(store, last, undefined, { executionId: 'exec-1' });

    await expect(worker(...versions).runOnce()).resolves.toBe('completed');
    await expect(runExecution(store, last, 'exec-1')).resolves.toBe(1_999);
  });
});

describe('versão desconhecida', () => {
  it('fica na fila sem gastar tentativa até aparecer um worker que a conheça', async () => {
    startExecution(store, v2, undefined, { executionId: 'nova' });
    const before = row('nova');
    const old = worker(v1);

    for (let round = 0; round < 50; round++) {
      await expect(old.runOnce()).resolves.toBe('idle');
      clock.freeze(LEASE_MS);
    }

    expect(row('nova')).toEqual(before);
    expect(readHistory(store, 'nova')).toEqual(['WORKFLOW_STARTED']);
    await expect(worker(v2).runOnce()).resolves.toBe('completed');
  });

  it('não impede o worker de seguir com as que conhece', async () => {
    startExecution(store, v2, undefined, { executionId: 'nova' });
    clock.freeze(1);
    startExecution(store, v1, undefined, { executionId: 'antiga' });

    await expect(worker(v1).runOnce()).resolves.toBe('completed');
    expect(row('antiga').status).toBe('COMPLETED');
    expect(row('nova').status).toBe('PENDING');
  });

  it('um worker não assume a execução abandonada por outro que conhecia a versão, nem no limite de tentativas', async () => {
    startExecution(store, v1, undefined, { executionId: 'exec-1' });
    store.acquire({ workflows: [v1], leaseMs: LEASE_MS, maxAttempts: 1 });
    clock.freeze(LEASE_MS);
    const before = row('exec-1');

    expect(store.acquire({ workflows: [v2], leaseMs: LEASE_MS, maxAttempts: 1 })).toBeUndefined();
    expect(row('exec-1')).toEqual(before);

    await expect(worker(v1).runOnce()).resolves.toBe('completed');
  });

  it('um sinal é aceito e entregue quando o worker certo aparece', async () => {
    const waiting = workflow('pedido', ({ waitForSignal }) => waitForSignal('aprovacao'));
    startExecution(store, waiting, undefined, { executionId: 'exec-1' });
    await expect(worker(waiting).runOnce()).resolves.toBe('suspended');

    expect(sendSignal(store, 'exec-1', 'aprovacao', 'sim')).toBe('accepted');
    await expect(worker(v2).runOnce()).resolves.toBe('idle');
    await expect(worker(waiting).runOnce()).resolves.toBe('completed');

    await expect(runExecution(store, waiting, 'exec-1')).resolves.toEqual({ received: true, value: 'sim' });
  });

  it('o replay manual devolve à fila na mesma versão, que pode ter sido corrigida', async () => {
    const charge = vi.fn((): string => {
      throw new Error('defeito no passo');
    });
    const steps = (fn: () => string) =>
      workflow('pedido', async ({ step }) => {
        await step('reservar', () => {});
        return step('cobrar', fn);
      });
    startExecution(store, steps(charge), undefined, { executionId: 'exec-1' });
    const broken = createWorker(store, [steps(charge)], { maxAttempts: 1, sleep: clock.sleep });
    await expect(broken.runOnce()).resolves.toBe('dead-lettered');

    store.requeue('exec-1');
    await expect(worker(v2).runOnce()).resolves.toBe('idle');
    const fixed = steps(() => 'cobrado');
    await expect(worker(v2, fixed).runOnce()).resolves.toBe('completed');

    await expect(runExecution(store, fixed, 'exec-1')).resolves.toBe('cobrado');
  });
});

describe('ordem entre versões', () => {
  /** Roda a fila até o fim e devolve os IDs na ordem em que foram pegos. */
  async function drain(...workflows: readonly Workflow<never, unknown>[]): Promise<string[]> {
    const only = worker(...workflows);
    while ((await only.runOnce()) !== 'idle') clock.freeze(1);
    const byAcquisition = db.prepare<[], string>(
      "SELECT execution_id FROM events WHERE type = 'ATTEMPT_STARTED' ORDER BY rowid",
    );
    return byAcquisition.pluck().all();
  }

  it('com fila nas duas, vale a mais antiga, qualquer que seja a versão', async () => {
    for (const [id, version] of [['a', v2], ['b', v1], ['c', v1], ['d', v2], ['e', v1]] as const) {
      startExecution(store, version, undefined, { executionId: id });
      clock.freeze(1);
    }

    await expect(drain(v1, v2)).resolves.toEqual(['a', 'b', 'c', 'd', 'e']);
  });

  it('a mais antiga é a que está pronta há mais tempo, e não a que foi criada antes', async () => {
    const waits = workflow('pedido', async ({ sleep }) => sleep('separacao', DAY));
    startExecution(store, waits, undefined, { executionId: 'criada-antes' });
    await worker(waits).runOnce();
    clock.freeze(1);
    startExecution(store, v2, undefined, { executionId: 'pronta-antes' });
    clock.freeze(DAY);

    // A primeira vez é a que chegou à espera.
    await expect(drain(waits, v2)).resolves.toEqual(['criada-antes', 'pronta-antes', 'criada-antes']);
  });

  it('no empate, vale a ordem de criação, e não a ordem em que o worker declara as versões', async () => {
    for (const [id, version] of [['a', v2], ['b', v1], ['c', v2], ['d', v1]] as const) {
      startExecution(store, version, undefined, { executionId: id });
    }

    await expect(drain(v1, v2)).resolves.toEqual(['a', 'b', 'c', 'd']);
  });

  it('uma versão muito movimentada não deixa a outra para trás', async () => {
    for (let index = 0; index < 5; index++) startExecution(store, v2, undefined, { executionId: `antes-${index}` });
    clock.freeze(1);
    startExecution(store, v1, undefined, { executionId: 'antiga' });
    const both = worker(v2, v1);

    // Entram duas execuções da versão nova para cada uma que sai: a fila dela só cresce.
    let rounds = 0;
    while (row('antiga').status === 'PENDING' && rounds < 100) {
      clock.freeze(1);
      for (const half of ['x', 'y']) startExecution(store, v2, undefined, { executionId: `depois-${rounds}-${half}` });
      await both.runOnce();
      rounds++;
    }

    expect(rounds).toBe(6);
  });
});

describe('consulta da fila', () => {
  const SEARCH = 'executions_ready (workflow=? AND workflow_version=? AND next_attempt_at<?)';

  /** O plano que o SQLite escolhe hoje para a consulta que `acquire` usa de verdade. */
  function planOfAcquire(): string {
    const prepare = vi.spyOn(db, 'prepare');
    createSqliteStore(db, { now: clock.now });
    const queries = prepare.mock.calls.map(([sql]) => sql).filter((sql) => sql.includes('json_each(@workflows)'));
    prepare.mockRestore();
    expect(queries).toHaveLength(1);

    const parameters = { now: clock.now(), workflows: JSON.stringify([{ name: 'pedido', version: 1 }]) };
    const plan = db.prepare<[typeof parameters], { readonly detail: string }>(`EXPLAIN QUERY PLAN ${queries[0]}`);
    return plan.all(parameters).map(({ detail }) => detail).join('\n');
  }

  function fillQueue(workflowVersion: number): void {
    const create = db.transaction(() => {
      for (let index = 0; index < 5_000; index++) {
        store.createExecution({ id: `fila-${index}`, workflowName: 'pedido', workflowVersion, input: null });
      }
    });
    create();
  }

  // Quem administra o banco pode rodar ANALYZE a qualquer hora. Se a fila inteira for de uma versão só, as estatísticas
  // dizem que o índice não separa nada, e o SQLite prefere percorrer a tabela uma vez por versão conhecida.
  const statistics = [['sem estatísticas', ''], ['depois de um ANALYZE', 'ANALYZE']] as const;

  it.each(statistics)('milhares de execuções de versão desconhecida na frente não são percorridas, %s', (_name, sql) => {
    fillQueue(2);
    clock.freeze(1);
    startExecution(store, v1, undefined, { executionId: 'antiga' });
    db.exec(sql);

    expect(planOfAcquire()).toContain(SEARCH);
    expect(planOfAcquire()).not.toContain('SCAN executions');
    expect(store.acquire({ workflows: [v1], leaseMs: LEASE_MS, maxAttempts: 10 })?.executionId).toBe('antiga');
  });

  it.each(statistics)('nem quando a fila só tem versões desconhecidas, %s', (_name, sql) => {
    fillQueue(2);
    db.exec(sql);

    expect(planOfAcquire()).toContain(SEARCH);
    expect(planOfAcquire()).not.toContain('SCAN executions');
    expect(store.acquire({ workflows: [v1], leaseMs: LEASE_MS, maxAttempts: 10 })).toBeUndefined();
  });

  it.each(statistics)('nem quando a fila inteira é da única versão conhecida, %s', (_name, sql) => {
    fillQueue(1);
    db.exec(sql);

    expect(planOfAcquire()).toContain(SEARCH);
    expect(planOfAcquire()).not.toContain('SCAN executions');
    expect(store.acquire({ workflows: [v1], leaseMs: LEASE_MS, maxAttempts: 10 })?.executionId).toBe('fila-0');
  });
});
