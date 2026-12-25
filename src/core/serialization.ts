import { SerializationError } from './errors.js';

/** Valor serializado em JSON. `null` representa `undefined`, que o JSON não sabe expressar. */
export type Payload = string | null;

/**
 * Converte um valor em JSON e falha se a conversão perder informação (ADR 0004).
 *
 * `JSON.stringify` transforma `Date` em texto, `NaN` em `null` e `Map` em `{}` sem avisar. Aqui, cada um
 * desses casos lança `SerializationError`. A exceção são propriedades `undefined`, que são omitidas.
 *
 * @param subject O que está sendo serializado, para a mensagem de erro.
 */
export function serialize(value: unknown, subject: string): Payload {
  if (value === undefined) return null;
  assertSerializable(value, subject, '$', new Set());
  return JSON.stringify(value);
}

export function deserialize(payload: Payload): unknown {
  return payload === null ? undefined : JSON.parse(payload);
}

/** @param ancestors Objetos entre a raiz e `value`: reencontrar um deles é um ciclo. */
function assertSerializable(value: unknown, subject: string, path: string, ancestors: Set<object>): void {
  const reject = (reason: string): never => {
    throw new SerializationError(subject, path, reason);
  };

  if (value === null || typeof value === 'string' || typeof value === 'boolean') return;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) reject(`número não finito (${value})`);
    return;
  }
  if (typeof value !== 'object') return reject(`valor do tipo ${typeof value}`);
  if (ancestors.has(value)) reject('referência circular');
  if (Object.getOwnPropertySymbols(value).length > 0) reject('objeto com chave do tipo symbol');

  ancestors.add(value);
  if (Array.isArray(value)) {
    // Percorre por índice porque `forEach` pularia posições vazias, que o JSON transforma em `null`.
    for (let index = 0; index < value.length; index++) {
      assertSerializable(value[index], subject, `${path}[${index}]`, ancestors);
    }
    if (Object.keys(value).length !== value.length) reject('lista com propriedades extras');
  } else {
    if (!isPlainObject(value)) reject(`instância de ${value.constructor?.name ?? 'classe desconhecida'}`);
    for (const [key, child] of Object.entries(value)) {
      if (child !== undefined) assertSerializable(child, subject, path + propertyPath(key), ancestors);
    }
  }
  ancestors.delete(value);
}

/** Aceita também objetos simples de outro contexto do Node, cujo `Object.prototype` é outra instância. */
function isPlainObject(value: object): boolean {
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === null || Object.getPrototypeOf(prototype) === null;
}

function propertyPath(key: string): string {
  return /^[\p{L}_$][\p{L}\p{N}_$]*$/u.test(key) ? `.${key}` : `[${JSON.stringify(key)}]`;
}
