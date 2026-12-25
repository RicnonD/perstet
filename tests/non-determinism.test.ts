import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runExecution, startExecution } from '../src/core/run.js';
import type { ExecutionStore } from '../src/core/store.js';
import { type StepFunction, workflow } from '../src/core/workflow.js';
import { openDatabase, type SqliteDatabase } from '../src/store/database.js';
import { createSqliteStore } from '../src/store/sqlite-store.js';
import { readHistory } from './support/history.js';

const executionId = 'exec-1';

let db: SqliteDatabase;
let store: ExecutionStore;

beforeEach(() => {
  db = openDatabase(':memory:');
  store = createSqliteStore(db);
});

afterEach(() => {
  db.close();
});

/** Workflow que chama um passo por chave, na ordem dada. `effect` recebe a chave de cada passo executado. */
function sequence(keys: readonly string[], effect: (key: string) => void = () => {}) {
  return workflow('pedido', async ({ step }) => {
    for (const key of keys) await step(key, () => effect(key));
  });
}

/** Cria uma execução com os passos `a` e `b` concluídos e `c` interrompido. */
async function interruptAtC(): Promise<string[]> {
  const original = sequence(['a', 'b', 'c'], (key) => {
    if (key === 'c') throw new Error('queda');
  });
  startExecution(store, original, undefined, { executionId });
  await expect(runExecution(store, original, executionId)).rejects.toThrow('queda');
  return readHistory(store, executionId);
}

describe('histórico divergente', () => {
  it.each([
    ['passo concluído renomeado', ['x', 'b', 'c'], 1, 'a', 'x'],
    ['passos reordenados', ['b', 'a', 'c'], 1, 'a', 'b'],
    ['passo inserido no meio', ['a', 'x', 'b', 'c'], 2, 'b', 'x'],
    ['passo removido do meio', ['a', 'c'], 2, 'b', 'c'],
    ['passo interrompido renomeado', ['a', 'b', 'x'], 3, 'c', 'x'],
    ['passo removido do fim', ['a', 'b'], 3, 'c', undefined],
  ])('falha com %s, sem executar nem gravar nada', async (_name, keys, position, expected, actual) => {
    const before = await interruptAtC();
    const effect = vi.fn();

    await expect(runExecution(store, sequence(keys, effect), executionId)).rejects.toThrow(
      expect.objectContaining({ name: 'NonDeterminismError', position, expected, actual }),
    );
    expect(effect).not.toHaveBeenCalled();
    expect(readHistory(store, executionId)).toEqual(before);
  });

  it('a mensagem diz o que houve e como sair: versão nova, sem tirar a antiga', async () => {
    await interruptAtC();

    await expect(runExecution(store, sequence(['a', 'x']), executionId)).rejects.toThrow(
      'Não-determinismo na execução "exec-1": a posição 2 do histórico é o passo "b", mas o workflow chamou o passo "x". ' +
        'Declare uma versão nova e mantenha a antiga.',
    );
  });

  it('falha quando outro workflow tenta retomar a execução', async () => {
    const before = await interruptAtC();
    const body = vi.fn(async () => {});

    await expect(runExecution(store, workflow('estorno', body), executionId)).rejects.toThrow(
      expect.objectContaining({ name: 'WorkflowMismatchError', expected: 'pedido', actual: 'estorno' }),
    );
    expect(body).not.toHaveBeenCalled();
    expect(readHistory(store, executionId)).toEqual(before);
  });

  it('try/catch no workflow não esconde a divergência', async () => {
    const before = await interruptAtC();
    const swallow = workflow('pedido', async ({ step }) => {
      await step('x', () => {}).catch(() => {});
    });

    await expect(runExecution(store, swallow, executionId)).rejects.toThrow(
      expect.objectContaining({ name: 'NonDeterminismError' }),
    );
    expect(readHistory(store, executionId)).toEqual(before);
  });

  it('aceita passos novos depois de todo o histórico', async () => {
    await interruptAtC();
    const executed: string[] = [];

    await runExecution(store, sequence(['a', 'b', 'c', 'd'], (key) => executed.push(key)), executionId);

    expect(executed).toEqual(['c', 'd']);
  });
});

describe('chave repetida', () => {
  it('falha na primeira execução, sem executar a repetição', async () => {
    const effect = vi.fn();
    const repeated = sequence(['a', 'a'], effect);
    startExecution(store, repeated, undefined, { executionId });

    await expect(runExecution(store, repeated, executionId)).rejects.toThrow(
      expect.objectContaining({ name: 'DuplicateStepKeyError', stepKey: 'a' }),
    );
    expect(effect).toHaveBeenCalledTimes(1);
    expect(readHistory(store, executionId)).toEqual(['WORKFLOW_STARTED', 'STEP_STARTED a', 'STEP_COMPLETED a']);
  });

  it('falha também no replay', async () => {
    const before = await interruptAtC();

    await expect(runExecution(store, sequence(['a', 'a']), executionId)).rejects.toThrow(
      expect.objectContaining({ name: 'DuplicateStepKeyError', stepKey: 'a' }),
    );
    expect(readHistory(store, executionId)).toEqual(before);
  });
});

describe('passos fora de sequência', () => {
  const concurrentStep = expect.objectContaining({ name: 'ConcurrentStepError', stepKey: 'b' });
  const onlyA = ['WORKFLOW_STARTED', 'STEP_STARTED a', 'STEP_COMPLETED a'];

  /** Termina só depois de uma volta no event loop, como uma chamada de rede. */
  const slowly = () => new Promise<void>((resolve) => setImmediate(resolve));

  it('recusa passos em paralelo e espera o que já começou, para não perder seu resultado', async () => {
    const effectB = vi.fn();
    const parallel = workflow('pedido', async ({ step }) => {
      await Promise.all([step('a', slowly), step('b', effectB)]);
    });
    startExecution(store, parallel, undefined, { executionId });

    await expect(runExecution(store, parallel, executionId)).rejects.toThrow(concurrentStep);
    expect(effectB).not.toHaveBeenCalled();
    expect(readHistory(store, executionId)).toEqual(onlyA);

    // O passo `a` agora vem do histórico, mas o código continua errado e precisa continuar falhando.
    await expect(runExecution(store, parallel, executionId)).rejects.toThrow(concurrentStep);
    expect(effectB).not.toHaveBeenCalled();
    expect(readHistory(store, executionId)).toEqual(onlyA);
  });

  it('recusa um passo dentro de outro', async () => {
    const effectB = vi.fn();
    const nested = workflow('pedido', async ({ step }) => {
      await step('a', () => step('b', effectB));
    });
    startExecution(store, nested, undefined, { executionId });

    await expect(runExecution(store, nested, executionId)).rejects.toThrow(concurrentStep);
    expect(effectB).not.toHaveBeenCalled();
    expect(readHistory(store, executionId)).toEqual(['WORKFLOW_STARTED', 'STEP_STARTED a']);
  });

  it('recusa concluir o workflow com um passo sem await', async () => {
    const forgotten = workflow('pedido', async ({ step }) => {
      void step('a', slowly);
      return 'pronto';
    });
    startExecution(store, forgotten, undefined, { executionId });

    await expect(runExecution(store, forgotten, executionId)).rejects.toThrow(
      expect.objectContaining({ name: 'ConcurrentStepError', stepKey: 'a' }),
    );
    expect(readHistory(store, executionId)).toEqual(onlyA);
  });

  it('recusa um passo chamado depois que o workflow terminou', async () => {
    const effectB = vi.fn();
    let leaked: StepFunction | undefined;
    const leaking = workflow('pedido', async ({ step }) => {
      leaked = step;
      await step('a', () => {});
    });
    startExecution(store, leaking, undefined, { executionId });
    await runExecution(store, leaking, executionId);

    await expect(leaked?.('b', effectB)).rejects.toThrow(concurrentStep);
    expect(effectB).not.toHaveBeenCalled();
    expect(readHistory(store, executionId)).toEqual([...onlyA, 'WORKFLOW_COMPLETED']);
  });
});
