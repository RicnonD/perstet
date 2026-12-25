import { describe, expect, it } from 'vitest';
import {
  ConcurrentStepError,
  DuplicateStepKeyError,
  HistoryConflictError,
  LeaseLostError,
  NonDeterminismError,
  PermanentError,
  SerializationError,
  StoreBusyError,
} from '../src/core/errors.js';
import { describeFailure, isPermanent, isUnavailable } from '../src/worker/failure.js';

describe('isPermanent', () => {
  it.each([
    [new PermanentError('pedido inválido')],
    [new NonDeterminismError('exec-1', 1, 'a', 'b', 'step', 'step')],
    [new DuplicateStepKeyError('exec-1', 'a')],
    [new ConcurrentStepError('exec-1', 'a', 'motivo')],
    [new SerializationError('retorno', '$', 'motivo')],
  ])('%s não adianta repetir', (error) => {
    expect(isPermanent(error)).toBe(true);
  });

  it.each([[new Error('API fora do ar')], [new TypeError('fetch failed')], ['texto'], [undefined]])(
    '%s pode ser passageiro',
    (error) => {
      expect(isPermanent(error)).toBe(false);
    },
  );
});

describe('isUnavailable', () => {
  const errors = [LeaseLostError, HistoryConflictError, StoreBusyError];

  it.each(errors)('%s desta execução não é uma falha dela', (ErrorClass) => {
    expect(isUnavailable(new ErrorClass('exec-1'), 'exec-1')).toBe(true);
  });

  it.each(errors)('%s de outra execução, usada dentro de um passo, é uma falha comum', (ErrorClass) => {
    expect(isUnavailable(new ErrorClass('outra'), 'exec-1')).toBe(false);
  });
});

describe('describeFailure', () => {
  it('guarda nome, mensagem, pilha e a cadeia de causas', () => {
    const cause = new Error('ECONNREFUSED');
    const error = new TypeError('fetch failed', { cause });

    expect(describeFailure(error)).toEqual({
      name: 'TypeError',
      message: 'fetch failed',
      stack: error.stack,
      cause: { name: 'Error', message: 'ECONNREFUSED', stack: cause.stack },
    });
  });

  it('não copia outras propriedades do erro, que podem conter credenciais', () => {
    const error = Object.assign(new Error('401'), { config: { headers: { authorization: 'segredo' } } });

    expect(JSON.stringify(describeFailure(error))).not.toContain('segredo');
    expect(JSON.stringify(describeFailure({ status: 401, headers: { authorization: 'segredo' } }))).toContain('401');
    expect(JSON.stringify(describeFailure({ status: 401, headers: { authorization: 'segredo' } }))).not.toContain(
      'segredo',
    );
  });

  it.each([
    ['texto', { name: 'string', message: 'texto' }],
    [undefined, { name: 'undefined', message: 'undefined' }],
    [{ code: 500 }, { name: 'object', message: '{ code: 500 }' }],
    [Object.create(null), { name: 'object', message: '[Object: null prototype] {}' }],
  ])('aceita um valor lançado que não é Error: %o', (thrown, expected) => {
    expect(describeFailure(thrown)).toEqual(expected);
  });

  it('não entra em loop com uma causa circular', () => {
    const error = new Error('a');
    error.cause = error;

    expect(JSON.stringify(describeFailure(error)).length).toBeLessThan(20_000);
  });
});
