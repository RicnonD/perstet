import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runExecution, startExecution } from '../src/core/run.js';
import type { ExecutionStore } from '../src/core/store.js';
import { workflow } from '../src/core/workflow.js';
import { openDatabase, type SqliteDatabase } from '../src/store/database.js';
import { createSqliteStore } from '../src/store/sqlite-store.js';
import { readHistory } from './support/history.js';

const executionId = 'exec-1';

describe('execução em memória', () => {
  let db: SqliteDatabase;
  let store: ExecutionStore;

  beforeEach(() => {
    db = openDatabase(':memory:');
    store = createSqliteStore(db);
  });

  afterEach(() => {
    db.close();
  });

  it('executa os passos em ordem, repassa os resultados e grava cada etapa', async () => {
    const soma = workflow('soma', async ({ step }, input: { valor: number }) => {
      const dobro = await step('dobrar', () => input.valor * 2);
      return step('somar', async () => dobro + 1);
    });
    startExecution(store, soma, { valor: 5 }, { executionId });

    await expect(runExecution(store, soma, executionId)).resolves.toBe(11);
    expect(readHistory(store, executionId)).toEqual([
      'WORKFLOW_STARTED',
      'STEP_STARTED dobrar',
      'STEP_COMPLETED dobrar',
      'STEP_STARTED somar',
      'STEP_COMPLETED somar',
      'WORKFLOW_COMPLETED',
    ]);
  });

  it('startExecution só registra: nenhum código do workflow roda', () => {
    const body = vi.fn(async () => {});

    startExecution(store, workflow('pedido', body), undefined, { executionId });

    expect(body).not.toHaveBeenCalled();
    expect(readHistory(store, executionId)).toEqual(['WORKFLOW_STARTED']);
  });

  it('gera um ID diferente por execução quando nenhum é informado', () => {
    const vazio = workflow('vazio', async () => {});

    const first = startExecution(store, vazio, undefined);
    const second = startExecution(store, vazio, undefined);

    expect(first).not.toBe(second);
    expect(readHistory(store, first)).toEqual(['WORKFLOW_STARTED']);
    expect(readHistory(store, second)).toEqual(['WORKFLOW_STARTED']);
  });

  it('entrega a cada passo uma chave de idempotência derivada da execução e da key', async () => {
    const pedido = workflow('pedido', async ({ step }) => [
      await step('cobrar', ({ idempotencyKey }) => idempotencyKey),
      await step('a', ({ idempotencyKey }) => idempotencyKey),
    ]);
    startExecution(store, pedido, undefined, { executionId });

    // SHA-256 de '["exec-1","cobrar"]' e de '["exec-1","a"]', calculados com sha256sum.
    await expect(runExecution(store, pedido, executionId)).resolves.toEqual([
      '829d1ca008e821b1c5cf793c8433abe3c53b49f1d4d3c818d5a7bcdf3408464f',
      '6e7709c90eef9060ff2537df837763fc9a8a8c15681a74e8f12483a05d4ed2ae',
    ]);
  });

  it('devolve o resultado salvo de uma execução concluída, sem rodar o workflow de novo', async () => {
    const body = vi.fn(async () => ({ total: 10, cupom: undefined }));
    const pedido = workflow('pedido', body);
    startExecution(store, pedido, undefined, { executionId });

    // toStrictEqual distingue uma propriedade undefined de uma ausente: as duas chamadas devolvem o mesmo.
    await expect(runExecution(store, pedido, executionId)).resolves.toStrictEqual({ total: 10 });
    await expect(runExecution(store, pedido, executionId)).resolves.toStrictEqual({ total: 10 });
    expect(body).toHaveBeenCalledTimes(1);
    expect(readHistory(store, executionId)).toEqual(['WORKFLOW_STARTED', 'WORKFLOW_COMPLETED']);
  });

  it('entrega já na primeira execução o mesmo valor que o replay entregará', async () => {
    const seen: unknown[] = [];
    let crash = true;
    const pedido = workflow('pedido', async ({ step }) => {
      seen.push(await step('a', () => ({ id: 1, apelido: undefined })));
      await step('b', () => {
        if (crash) throw new Error('queda');
      });
    });
    startExecution(store, pedido, undefined, { executionId });
    await expect(runExecution(store, pedido, executionId)).rejects.toThrow('queda');
    crash = false;
    await runExecution(store, pedido, executionId);

    // toStrictEqual distingue uma propriedade undefined de uma ausente.
    expect(seen).toStrictEqual([{ id: 1 }, { id: 1 }]);
  });

  it.each([[undefined], [null]])('não reexecuta um passo concluído com %s', async (value) => {
    const effect = vi.fn(() => value);
    let crash = true;
    const pedido = workflow('pedido', async ({ step }) => {
      const result = await step('a', effect);
      await step('b', () => {
        if (crash) throw new Error('queda');
      });
      return { isNull: result === null, isUndefined: result === undefined };
    });
    startExecution(store, pedido, undefined, { executionId });
    await expect(runExecution(store, pedido, executionId)).rejects.toThrow('queda');
    crash = false;

    await expect(runExecution(store, pedido, executionId)).resolves.toEqual({
      isNull: value === null,
      isUndefined: value === undefined,
    });
    expect(effect).toHaveBeenCalledTimes(1);
  });

  it('falha ao rodar uma execução que não existe', async () => {
    const vazio = workflow('vazio', async () => {});

    await expect(runExecution(store, vazio, 'outra')).rejects.toThrow(
      expect.objectContaining({ name: 'ExecutionNotFoundError', executionId: 'outra' }),
    );
  });

  describe('falhas', () => {
    const boom = new Error('API fora do ar');

    it('propaga o erro original do passo e tenta o passo de novo na próxima rodada', async () => {
      const charge = vi.fn<() => string>().mockImplementationOnce(() => {
        throw boom;
      });
      charge.mockReturnValue('ok');
      const pedido = workflow('pedido', ({ step }) => step('cobrar', charge));
      startExecution(store, pedido, undefined, { executionId });

      await expect(runExecution(store, pedido, executionId)).rejects.toBe(boom);
      expect(readHistory(store, executionId)).toEqual(['WORKFLOW_STARTED', 'STEP_STARTED cobrar']);

      await expect(runExecution(store, pedido, executionId)).resolves.toBe('ok');
      expect(readHistory(store, executionId)).toEqual([
        'WORKFLOW_STARTED',
        'STEP_STARTED cobrar',
        'STEP_STARTED cobrar',
        'STEP_COMPLETED cobrar',
        'WORKFLOW_COMPLETED',
      ]);
    });

    it('try/catch em volta do passo não impede o fim da rodada', async () => {
      const pedido = workflow('pedido', async ({ step }) => {
        try {
          await step('cobrar', () => Promise.reject(boom));
        } catch {
          return 'ignorado';
        }
        return 'cobrado';
      });
      startExecution(store, pedido, undefined, { executionId });

      await expect(runExecution(store, pedido, executionId)).rejects.toBe(boom);
      expect(readHistory(store, executionId)).toEqual(['WORKFLOW_STARTED', 'STEP_STARTED cobrar']);
    });

    it('nenhum passo roda depois de uma falha capturada, e o erro original prevalece', async () => {
      const refund = vi.fn();
      const pedido = workflow('pedido', async ({ step }) => {
        try {
          await step('cobrar', () => Promise.reject(boom));
        } catch {
          await step('estornar', refund).catch(() => {});
          throw new Error('erro trocado');
        }
      });
      startExecution(store, pedido, undefined, { executionId });

      await expect(runExecution(store, pedido, executionId)).rejects.toBe(boom);
      expect(refund).not.toHaveBeenCalled();
      expect(readHistory(store, executionId)).toEqual(['WORKFLOW_STARTED', 'STEP_STARTED cobrar']);
    });

    it('propaga um erro lançado fora dos passos e mantém a execução retomável', async () => {
      const effect = vi.fn(() => 1);
      let broken = true;
      const pedido = workflow('pedido', async ({ step }) => {
        const value = await step('a', effect);
        if (broken) throw boom;
        return value;
      });
      startExecution(store, pedido, undefined, { executionId });

      await expect(runExecution(store, pedido, executionId)).rejects.toBe(boom);
      broken = false;

      await expect(runExecution(store, pedido, executionId)).resolves.toBe(1);
      expect(effect).toHaveBeenCalledTimes(1);
    });

    it('não conclui um passo cujo retorno não é serializável', async () => {
      const pedido = workflow('pedido', ({ step }) => step('a', () => ({ em: new Date(0) })));
      startExecution(store, pedido, undefined, { executionId });

      await expect(runExecution(store, pedido, executionId)).rejects.toThrow(
        expect.objectContaining({ name: 'SerializationError', path: '$.em', message: expect.stringContaining('"a"') }),
      );
      expect(readHistory(store, executionId)).toEqual(['WORKFLOW_STARTED', 'STEP_STARTED a']);
    });

    it('não conclui um workflow cujo retorno não é serializável', async () => {
      const pedido = workflow('pedido', async () => new Map());
      startExecution(store, pedido, undefined, { executionId });

      await expect(runExecution(store, pedido, executionId)).rejects.toThrow(
        expect.objectContaining({ name: 'SerializationError', path: '$' }),
      );
      expect(readHistory(store, executionId)).toEqual(['WORKFLOW_STARTED']);
    });

    it('não cria uma execução cuja entrada não é serializável', () => {
      const pedido = workflow('pedido', async (_context, _input: { em: Date }) => {});

      expect(() => startExecution(store, pedido, { em: new Date(0) }, { executionId })).toThrow(
        expect.objectContaining({ name: 'SerializationError', path: '$.em' }),
      );
      expect(store.loadExecution(executionId)).toBeUndefined();
    });
  });

  it('se outra rodada assume a execução, a antiga não grava seu resultado', async () => {
    const releases: Array<(value: string) => void> = [];
    const pedido = workflow('pedido', ({ step }) =>
      step('a', () => new Promise<string>((resolve) => releases.push(resolve))),
    );
    startExecution(store, pedido, undefined, { executionId });

    const older = runExecution(store, pedido, executionId);
    const newer = runExecution(store, pedido, executionId);
    releases[0]?.('antiga');
    await expect(older).rejects.toThrow(expect.objectContaining({ name: 'HistoryConflictError' }));
    releases[1]?.('nova');

    await expect(newer).resolves.toBe('nova');
    expect(readHistory(store, executionId)).toEqual([
      'WORKFLOW_STARTED',
      'STEP_STARTED a',
      'STEP_STARTED a',
      'STEP_COMPLETED a',
      'WORKFLOW_COMPLETED',
    ]);
  });
});

describe('em arquivo', () => {
  let directory: string;
  let file: string;
  let connections: SqliteDatabase[];

  function open(): SqliteDatabase {
    const db = openDatabase(file);
    connections.push(db);
    return db;
  }

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'dee-replay-'));
    file = join(directory, 'test.db');
    connections = [];
  });

  afterEach(() => {
    for (const db of connections) db.close();
    rmSync(directory, { recursive: true });
  });

  it('não repete o passo concluído e repete o interrompido com a mesma chave de idempotência', async () => {
    const reserve = vi.fn(() => 'reserva-7');
    const chargesReceived: string[] = [];
    let crash: (() => void) | undefined;

    const pedido = workflow('pedido', async ({ step }, input: { id: string }) => {
      const reservation = await step('reservar', reserve);
      const charge = await step('cobrar', ({ idempotencyKey }) => {
        chargesReceived.push(idempotencyKey);
        // A janela que o motor não elimina: o efeito já aconteceu, mas STEP_COMPLETED ainda não foi gravado.
        crash?.();
        return `cobrança de ${input.id}`;
      });
      return { reservation, charge };
    });

    const before = open();
    crash = () => before.close();
    const storeBefore = createSqliteStore(before);
    startExecution(storeBefore, pedido, { id: '42' }, { executionId });
    await expect(runExecution(storeBefore, pedido, executionId)).rejects.toThrow(/not open/);

    crash = undefined;
    const storeAfter = createSqliteStore(open());
    expect(readHistory(storeAfter, executionId)).toEqual([
      'WORKFLOW_STARTED',
      'STEP_STARTED reservar',
      'STEP_COMPLETED reservar',
      'STEP_STARTED cobrar',
    ]);

    await expect(runExecution(storeAfter, pedido, executionId)).resolves.toEqual({
      reservation: 'reserva-7',
      charge: 'cobrança de 42',
    });
    expect(reserve).toHaveBeenCalledTimes(1);
    expect(chargesReceived).toHaveLength(2);
    expect(chargesReceived[1]).toBe(chargesReceived[0]);
    expect(readHistory(storeAfter, executionId)).toEqual([
      'WORKFLOW_STARTED',
      'STEP_STARTED reservar',
      'STEP_COMPLETED reservar',
      'STEP_STARTED cobrar',
      'STEP_STARTED cobrar',
      'STEP_COMPLETED cobrar',
      'WORKFLOW_COMPLETED',
    ]);
  });

  it('se duas conexões leram o mesmo histórico, só uma executa o passo', async () => {
    const effect = vi.fn(() => 'ok');
    let release = () => {};
    const bothLoaded = new Promise<void>((resolve) => {
      release = resolve;
    });
    const pedido = workflow('pedido', async ({ step }) => {
      await bothLoaded;
      return step('a', effect);
    });
    const storeA = createSqliteStore(open());
    const storeB = createSqliteStore(open());
    startExecution(storeA, pedido, undefined, { executionId });

    const runs = [runExecution(storeA, pedido, executionId), runExecution(storeB, pedido, executionId)];
    release();

    await expect(Promise.allSettled(runs)).resolves.toEqual([
      { status: 'fulfilled', value: 'ok' },
      { status: 'rejected', reason: expect.objectContaining({ name: 'HistoryConflictError' }) },
    ]);
    expect(effect).toHaveBeenCalledTimes(1);
  });
});
