import { describe, expect, it } from 'vitest';
import { SerializationError } from '../src/core/errors.js';
import { deserialize, serialize } from '../src/core/serialization.js';

describe('serialize', () => {
  it.each([
    ['null', null, 'null'],
    ['booleano', false, 'false'],
    ['número', 1.5, '1.5'],
    ['texto', 'ação', '"ação"'],
    ['lista', [1, 'a', null], '[1,"a",null]'],
    ['objeto aninhado', { a: { b: [true] } }, '{"a":{"b":[true]}}'],
    ['objeto sem protótipo', Object.assign(Object.create(null), { a: 1 }), '{"a":1}'],
  ])('converte %s em JSON', (_name, value, json) => {
    expect(serialize(value, 'valor')).toBe(json);
  });

  it('representa undefined como ausência de payload, distinta de null', () => {
    expect(serialize(undefined, 'valor')).toBeNull();
    expect(deserialize(null)).toBeUndefined();
    expect(deserialize('null')).toBeNull();
  });

  it('omite propriedades com valor undefined', () => {
    expect(serialize({ a: 1, b: undefined }, 'valor')).toBe('{"a":1}');
  });

  it('aceita a mesma referência em dois lugares, que não é um ciclo', () => {
    const shared = { a: 1 };

    expect(serialize([shared, shared], 'valor')).toBe('[{"a":1},{"a":1}]');
  });

  // JSON.stringify aceitaria quase todos estes casos e devolveria outro valor, sem avisar.
  it.each([
    ['Date', { itens: [0, 1, { criadoEm: new Date(0) }] }, '$.itens[2].criadoEm'],
    ['Map', new Map([[1, 2]]), '$'],
    ['instância de classe', { url: new URL('http://localhost') }, '$.url'],
    ['NaN', { total: Number.NaN }, '$.total'],
    ['Infinity', [Number.POSITIVE_INFINITY], '$[0]'],
    ['BigInt', { id: 1n }, '$.id'],
    ['função', { fn: () => 1 }, '$.fn'],
    ['símbolo', { s: Symbol('x') }, '$.s'],
    ['chave que é símbolo', { a: { [Symbol('x')]: 1 } }, '$.a'],
    ['undefined em lista', { lista: [1, undefined] }, '$.lista[1]'],
    ['posição vazia em lista', new Array(1), '$[0]'],
    ['lista com propriedades extras', { match: /b/.exec('abc') }, '$.match'],
    ['chave que não é identificador', { 'a b': 1n }, '$["a b"]'],
  ])('rejeita %s e aponta o caminho', (_name, value, path) => {
    expect(() => serialize(value, 'retorno do passo "x"')).toThrow(
      expect.objectContaining({
        name: 'SerializationError',
        path,
        message: expect.stringContaining('retorno do passo "x"'),
      }),
    );
  });

  it('rejeita referência circular e aponta onde o ciclo se fecha', () => {
    const node: { filho: { pai?: unknown } } = { filho: {} };
    node.filho.pai = node;

    expect(() => serialize(node, 'valor')).toThrow(SerializationError);
    expect(() => serialize(node, 'valor')).toThrow(expect.objectContaining({ path: '$.filho.pai' }));
  });
});
