import { createHash } from 'node:crypto';

export interface Random {
  /** Número de 0 (inclusive) a 1 (exclusive). */
  next(): number;
  between(min: number, max: number): number;
  chance(probability: number): boolean;
}

/** Sorteios que se repetem para a mesma semente, já que `Math.random` não aceita uma. */
export function createRandom(seed: string): Random {
  let draws = 0;
  const next = () => createHash('sha256').update(`${seed}:${draws++}`).digest().readUInt32BE() / 2 ** 32;
  return {
    next,
    between: (min, max) => min + next() * (max - min),
    chance: (probability) => next() < probability,
  };
}
