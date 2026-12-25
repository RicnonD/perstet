import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runExecution, startExecution } from '../src/core/run.js';
import { sendSignal } from '../src/core/signal.js';
import type { ExecutionStore } from '../src/core/store.js';
import { type Workflow, type WorkflowContext, workflow } from '../src/core/workflow.js';
import { openDatabase, type SqliteDatabase } from '../src/store/database.js';
import { createSqliteStore, type SqliteStore } from '../src/store/sqlite-store.js';
import { ManualClock, settle } from './support/clock.js';
import { readHistory } from './support/history.js';

const executionId = 'exec-1';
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

/** Registra a execução e devolve uma função que roda uma rodada, sem worker. */
function start<Output>(body: (context: WorkflowContext) => Promise<Output>, on: ExecutionStore = store) {
  const pedido: Workflow<undefined, Output> = workflow('pedido', body);
  startExecution(store, pedido, undefined, { executionId });
  return () => runExecution(on, pedido, executionId);
}

const history = () => readHistory(store, executionId);
const suspended = (waitKey: string, until: number | null) =>
  expect.objectContaining({ name: 'ExecutionSuspendedError', executionId, waitKey, until });
const snapshot = () => [db.prepare('SELECT * FROM executions').all(), db.prepare('SELECT * FROM events').all()];

describe('sleep', () => {
  it('suspende a rodada até a hora gravada e então continua, sem repetir os passos', async () => {
    const before = vi.fn();
    const after = vi.fn();
    const round = start(async ({ step, sleep }) => {
      await step('antes', before);
      await sleep('pausa', 3 * DAY);
      await step('depois', after);
      return 'pronto';
    });
    const until = clock.now() + 3 * DAY;

    await expect(round()).rejects.toThrow(suspended('pausa', until));
    const waiting = ['WORKFLOW_STARTED', 'STEP_STARTED antes', 'STEP_COMPLETED antes', 'WAIT_STARTED pausa'];
    expect(history()).toEqual(waiting);
    const stored = snapshot();

    // O prazo é o da primeira vez: rodar de novo no meio da espera não o empurra nem grava nada.
    clock.freeze(3 * DAY - 1);
    await expect(round()).rejects.toThrow(suspended('pausa', until));
    expect(snapshot()).toEqual(stored);
    expect(after).not.toHaveBeenCalled();

    clock.freeze(1);
    await expect(round()).resolves.toBe('pronto');
    expect(history()).toEqual([
      ...waiting,
      'WAIT_COMPLETED pausa',
      'STEP_STARTED depois',
      'STEP_COMPLETED depois',
      'WORKFLOW_COMPLETED',
    ]);
    expect(before).toHaveBeenCalledTimes(1);
    expect(after).toHaveBeenCalledTimes(1);
  });

  it('a suspensão não passa por catch nem por finally do workflow', async () => {
    const reached: string[] = [];
    const round = start(async ({ step, sleep }) => {
      try {
        await sleep('pausa', DAY);
        reached.push('depois');
      } catch {
        reached.push('catch');
      } finally {
        reached.push('finally');
      }
      await step('fim', () => {});
    });

    await expect(round()).rejects.toThrow(suspended('pausa', clock.now() + DAY));
    await settle();
    expect(reached).toEqual([]);

    clock.freeze(DAY);
    await round();
    expect(reached).toEqual(['depois', 'finally']);
  });

  it('se o processo cair antes de suspender, a hora gravada continua valendo', async () => {
    let crash = true;
    const crashing: ExecutionStore = {
      ...store,
      settleWait(...args) {
        if (crash) throw new Error('queda');
        return store.settleWait(...args);
      },
    };
    const round = start(({ sleep }) => sleep('pausa', DAY), crashing);
    const until = clock.now() + DAY;
    await expect(round()).rejects.toThrow('queda');
    expect(history()).toEqual(['WORKFLOW_STARTED', 'WAIT_STARTED pausa']);
    crash = false;

    clock.freeze(DAY - 1);
    await expect(round()).rejects.toThrow(suspended('pausa', until));
    clock.freeze(1);
    await expect(round()).resolves.toBeUndefined();
  });

  it('uma espera concluída não volta atrás, mesmo que o relógio volte', async () => {
    let crash = true;
    const round = start(async ({ step, sleep }) => {
      await sleep('pausa', DAY);
      await step('depois', () => {
        if (crash) throw new Error('queda');
      });
      return 'pronto';
    });
    await expect(round()).rejects.toThrow(suspended('pausa', clock.now() + DAY));
    clock.freeze(DAY);
    await expect(round()).rejects.toThrow('queda');
    crash = false;

    clock.freeze(-DAY);

    await expect(round()).resolves.toBe('pronto');
    expect(history().filter((event) => event.startsWith('WAIT_'))).toEqual(['WAIT_STARTED pausa', 'WAIT_COMPLETED pausa']);
  });

  it('se o relógio voltar antes da conferência, dorme de novo até a hora gravada', async () => {
    const round = start(({ sleep }) => sleep('pausa', DAY));
    const until = clock.now() + DAY;
    await expect(round()).rejects.toThrow(suspended('pausa', until));

    clock.freeze(-DAY);
    await expect(round()).rejects.toThrow(suspended('pausa', until));
    clock.freeze(2 * DAY);
    await expect(round()).resolves.toBeUndefined();
  });

  it('com zero, só registra a espera e segue na mesma rodada', async () => {
    const round = start(async ({ sleep }) => {
      await sleep('pausa', 0);
      return 'pronto';
    });

    await expect(round()).resolves.toBe('pronto');
    expect(history()).toEqual(['WORKFLOW_STARTED', 'WAIT_STARTED pausa', 'WAIT_COMPLETED pausa', 'WORKFLOW_COMPLETED']);
  });

  it('uma fração de milissegundo é arredondada para cima, para nunca acordar antes', async () => {
    const round = start(({ sleep }) => sleep('pausa', 0.1));

    await expect(round()).rejects.toThrow(suspended('pausa', clock.now() + 1));
  });

  it('mudar a duração no código não muda uma espera que já começou', async () => {
    let duration = DAY;
    const round = start(({ sleep }) => sleep('pausa', duration));
    const until = clock.now() + DAY;
    await expect(round()).rejects.toThrow(suspended('pausa', until));

    duration = 30 * DAY;

    await expect(round()).rejects.toThrow(suspended('pausa', until));
  });

  it.each([Number.NaN, -1, Number.POSITIVE_INFINITY, 1e300, '3 dias' as unknown as number])(
    'recusa a duração %s como erro permanente, sem gravar nada',
    async (duration) => {
      const viaSleep = start(({ sleep }) => sleep('pausa', duration));
      await expect(viaSleep()).rejects.toThrow(
        expect.objectContaining({ name: 'PermanentError', message: expect.stringContaining('"pausa"') }),
      );
      expect(history()).toEqual(['WORKFLOW_STARTED']);

      const viaSignal = workflow('pedido', ({ waitForSignal }) => waitForSignal('pausa', { timeoutMs: duration }));
      await expect(runExecution(store, viaSignal, executionId)).rejects.toThrow(
        expect.objectContaining({ name: 'PermanentError' }),
      );
      expect(history()).toEqual(['WORKFLOW_STARTED']);
    },
  );
});

describe('waitForSignal', () => {
  it('suspende sem prazo e retoma com o valor enviado', async () => {
    const round = start(({ waitForSignal }) => waitForSignal<{ ok: boolean }>('aprovacao'));
    await expect(round()).rejects.toThrow(suspended('aprovacao', null));
    clock.freeze(1_000 * DAY);
    await expect(round()).rejects.toThrow(suspended('aprovacao', null));

    expect(sendSignal(store, executionId, 'aprovacao', { ok: true })).toBe('accepted');

    await expect(round()).resolves.toEqual({ received: true, value: { ok: true } });
    expect(history()).toEqual([
      'WORKFLOW_STARTED',
      'WAIT_STARTED aprovacao',
      'WAIT_COMPLETED aprovacao',
      'WORKFLOW_COMPLETED',
    ]);
  });

  it('um sinal que chegou antes da espera é entregue sem suspender', async () => {
    const round = start(({ waitForSignal }) => waitForSignal('aprovacao'));
    sendSignal(store, executionId, 'aprovacao', 'adiantado');

    await expect(round()).resolves.toEqual({ received: true, value: 'adiantado' });
  });

  it('um sinal que chega entre o começo da espera e a suspensão não se perde', async () => {
    const racing: ExecutionStore = {
      ...store,
      appendEvent(id, seq, event) {
        store.appendEvent(id, seq, event);
        if (event.type === 'WAIT_STARTED') sendSignal(store, executionId, 'aprovacao', 'na brecha');
      },
    };
    const round = start(({ waitForSignal }) => waitForSignal('aprovacao', { timeoutMs: DAY }), racing);

    await expect(round()).resolves.toEqual({ received: true, value: 'na brecha' });
  });

  it('avisa que o prazo acabou, só a partir da hora marcada', async () => {
    const round = start(({ waitForSignal }) => waitForSignal('aprovacao', { timeoutMs: DAY }));
    const until = clock.now() + DAY;
    await expect(round()).rejects.toThrow(suspended('aprovacao', until));

    clock.freeze(DAY - 1);
    await expect(round()).rejects.toThrow(suspended('aprovacao', until));
    clock.freeze(1);

    await expect(round()).resolves.toEqual({ received: false });
  });

  it('com prazo zero, só confere se o sinal já chegou', async () => {
    const round = start(async ({ waitForSignal }) => [
      await waitForSignal('chegou', { timeoutMs: 0 }),
      await waitForSignal('faltou', { timeoutMs: 0 }),
    ]);
    sendSignal(store, executionId, 'chegou', 1);

    await expect(round()).resolves.toEqual([{ received: true, value: 1 }, { received: false }]);
  });

  it('um sinal aceito antes do prazo vale, mesmo que o workflow só volte depois dele', async () => {
    const round = start(({ waitForSignal }) => waitForSignal('aprovacao', { timeoutMs: DAY }));
    await expect(round()).rejects.toThrow(/aprovacao/);
    clock.freeze(DAY - 1);
    sendSignal(store, executionId, 'aprovacao', 'no último instante');

    clock.freeze(5 * DAY);

    await expect(round()).resolves.toEqual({ received: true, value: 'no último instante' });
  });

  it.each([[null], [undefined], [0], [''], [{ __proto__: null, a: [1, { b: 'ç"\\' }] }]])(
    'entrega o valor %j igual na primeira vez e no replay',
    async (value) => {
      const seen: unknown[] = [];
      let crash = true;
      const round = start(async ({ step, waitForSignal }) => {
        seen.push(await waitForSignal('aprovacao'));
        await step('depois', () => {
          if (crash) throw new Error('queda');
        });
      });
      sendSignal(store, executionId, 'aprovacao', value);
      await expect(round()).rejects.toThrow('queda');
      crash = false;
      await round();

      const expected = value === undefined ? { received: true } : { received: true, value: structuredClone(value) };
      expect(seen).toStrictEqual([expected, expected]);
    },
  );

  it('cada espera recebe o sinal da sua chave, em qualquer ordem de chegada', async () => {
    const round = start(async ({ waitForSignal }) => [await waitForSignal('a'), await waitForSignal('b')]);
    sendSignal(store, executionId, 'b', 'de b');
    await expect(round()).rejects.toThrow(suspended('a', null));
    sendSignal(store, executionId, 'a', 'de a');

    await expect(round()).resolves.toEqual([
      { received: true, value: 'de a' },
      { received: true, value: 'de b' },
    ]);
  });
});

describe('não determinismo e chaves', () => {
  type Call = (context: WorkflowContext) => Promise<unknown>;
  const calls = {
    step: (key: string): Call => ({ step }) => step(key, () => {}),
    sleep: (key: string): Call => ({ sleep }) => sleep(key, 0),
    signal: (key: string): Call => ({ waitForSignal }) => waitForSignal(key, { timeoutMs: 0 }),
  };
  const sequence = (...steps: readonly Call[]) =>
    workflow('pedido', async (context: WorkflowContext) => {
      for (const call of steps) await call(context);
    });

  /** Execução com a espera por tempo, o passo e a espera por sinal gravados, e um passo interrompido no fim. */
  async function interrupted(): Promise<string[]> {
    const original = sequence(calls.sleep('a'), calls.step('b'), calls.signal('c'), ({ step }) =>
      step('d', () => {
        throw new Error('queda');
      }),
    );
    startExecution(store, original, undefined, { executionId });
    await expect(runExecution(store, original, executionId)).rejects.toThrow('queda');
    return history();
  }

  it.each<[string, readonly Call[], object]>([
    ['uma espera renomeada', [calls.sleep('x')], { position: 1, expected: 'a', actual: 'x' }],
    ['uma espera removida', [calls.step('b')], { position: 1, expected: 'a', actual: 'b' }],
    [
      'uma espera por tempo que virou passo',
      [calls.step('a')],
      { position: 1, expected: 'a', actual: 'a', expectedKind: 'sleep', actualKind: 'step' },
    ],
    [
      'um passo que virou espera por sinal',
      [calls.sleep('a'), calls.signal('b')],
      { position: 2, expected: 'b', actual: 'b', expectedKind: 'step', actualKind: 'signal' },
    ],
    [
      'uma espera por sinal que virou espera por tempo',
      [calls.sleep('a'), calls.step('b'), calls.sleep('c')],
      { position: 3, expected: 'c', actual: 'c', expectedKind: 'signal', actualKind: 'sleep' },
    ],
    [
      'uma espera removida do fim',
      [calls.sleep('a'), calls.step('b')],
      { position: 3, expected: 'c', actual: undefined, expectedKind: 'signal', actualKind: undefined },
    ],
  ])('falha com %s, sem gravar nada', async (_name, steps, error) => {
    const before = await interrupted();

    await expect(runExecution(store, sequence(...steps), executionId)).rejects.toThrow(
      expect.objectContaining({ name: 'NonDeterminismError', ...error }),
    );
    expect(history()).toEqual(before);
  });

  it('uma espera ainda aberta também não pode mudar de nome', async () => {
    const round = start(({ sleep }) => sleep('pausa', DAY));
    await expect(round()).rejects.toThrow(/pausa/);
    const before = snapshot();

    const renamed = workflow('pedido', ({ sleep }) => sleep('outra', DAY));
    await expect(runExecution(store, renamed, executionId)).rejects.toThrow(
      expect.objectContaining({ name: 'NonDeterminismError', expected: 'pausa', actual: 'outra' }),
    );
    expect(snapshot()).toEqual(before);
  });

  it('a mensagem diz de que tipo são a operação do histórico e a do código', async () => {
    await interrupted();

    await expect(runExecution(store, sequence(calls.step('a')), executionId)).rejects.toThrow(
      'a posição 1 do histórico é a espera "a", mas o workflow chamou o passo "a"',
    );
  });

  it.each([
    ['passo e espera por tempo', calls.step('a'), calls.sleep('a')],
    ['espera por tempo e espera por sinal', calls.sleep('a'), calls.signal('a')],
    ['espera por sinal e passo', calls.signal('a'), calls.step('a')],
    ['duas esperas por sinal', calls.signal('a'), calls.signal('a')],
  ])('passos e esperas dividem as chaves: %s', async (_name, first, second) => {
    const repeated = sequence(first, second);
    startExecution(store, repeated, undefined, { executionId });

    await expect(runExecution(store, repeated, executionId)).rejects.toThrow(
      expect.objectContaining({ name: 'DuplicateStepKeyError', stepKey: 'a' }),
    );
    expect(history()).toHaveLength(3);
  });
});

describe('esperas fora de sequência', () => {
  const outOfOrder = (stepKey: string) => expect.objectContaining({ name: 'ConcurrentStepError', stepKey });

  it('um passo em paralelo com a espera falha na hora, e não quando ela terminar', async () => {
    const effect = vi.fn();
    const round = start(({ step, sleep }) => Promise.all([sleep('pausa', DAY), step('b', effect)]));

    await expect(round()).rejects.toThrow(outOfOrder('b'));
    expect(effect).not.toHaveBeenCalled();
    expect(history()).toEqual(['WORKFLOW_STARTED', 'WAIT_STARTED pausa']);
    clock.freeze(DAY);
    await expect(round()).rejects.toThrow(outOfOrder('b'));
  });

  it('duas esperas em paralelo também', async () => {
    const round = start(({ sleep, waitForSignal }) => Promise.race([sleep('a', DAY), waitForSignal('b')]));

    await expect(round()).rejects.toThrow(outOfOrder('b'));
  });

  it('uma espera dentro de um passo também', async () => {
    const round = start(({ step, sleep }) => step('a', () => sleep('b', DAY)));

    await expect(round()).rejects.toThrow(outOfOrder('b'));
    expect(history()).toEqual(['WORKFLOW_STARTED', 'STEP_STARTED a']);
  });

  it.each<[string, (context: WorkflowContext) => Promise<unknown>]>([
    [
      'sem await',
      async ({ sleep }) => {
        void sleep('pausa', DAY);
        return 'pronto';
      },
    ],
    ['que perdeu uma corrida', ({ sleep }) => Promise.race([sleep('pausa', DAY), Promise.resolve('pronto')])],
    [
      'por sinal, cujo erro foi capturado',
      async ({ step, waitForSignal }) => {
        const pending = waitForSignal('pausa');
        await step('b', () => {}).catch(() => {});
        await pending.catch(() => {});
      },
    ],
  ])('o workflow não pode terminar com uma espera pendente: %s', async (_name, body) => {
    const round = start(body);

    await expect(round()).rejects.toThrow(expect.objectContaining({ name: 'ConcurrentStepError' }));
    expect(history()).toEqual(['WORKFLOW_STARTED', 'WAIT_STARTED pausa']);
    expect(db.prepare('SELECT wait_key FROM executions').pluck().get()).toBeNull();
  });

  const effect = vi.fn();
  it.each<[string, (context: WorkflowContext) => Promise<unknown>]>([
    ['step', ({ step }) => step('b', effect)],
    ['sleep', ({ sleep }) => sleep('b', 0)],
    ['waitForSignal', ({ waitForSignal }) => waitForSignal('b', { timeoutMs: 0 })],
    ['o fim do workflow', async () => 'tarde demais'],
  ])('uma rodada já suspensa não grava mais nada: %s', async (name, late) => {
    let wake: (value: string) => void = () => {};
    const other = new Promise<string>((resolve) => {
      wake = resolve;
    });
    const outcome = vi.fn();
    const round = start(async (context) => {
      await Promise.race([context.sleep('pausa', DAY), other]);
      const result = late(context);
      await result.then(outcome, outcome);
      return result;
    });
    await expect(round()).rejects.toThrow(suspended('pausa', clock.now() + DAY));
    const stored = snapshot();

    wake('a rodada já foi suspensa');
    await settle();

    expect(outcome.mock.calls).toEqual([[name === 'o fim do workflow' ? 'tarde demais' : outOfOrder('b')]]);
    expect(effect).not.toHaveBeenCalled();
    expect(snapshot()).toEqual(stored);
  });
});

it('uma rodada atrasada não suspende uma execução que já andou', async () => {
  const round = start(async ({ step, sleep }) => {
    await sleep('pausa', DAY);
    await step('depois', () => {});
  });
  await expect(round()).rejects.toThrow(/pausa/);
  const late = store.loadExecution(executionId)?.events.length ?? 0;
  clock.freeze(DAY);
  await round();
  const before = snapshot();

  clock.freeze(-DAY);

  expect(() =>
    store.settleWait(executionId, late + 1, 'pausa', { kind: 'sleep', until: clock.now() + DAY }),
  ).toThrow(expect.objectContaining({ name: 'HistoryConflictError', executionId }));
  expect(snapshot()).toEqual(before);
});
