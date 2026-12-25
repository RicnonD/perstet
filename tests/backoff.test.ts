import { expect, it } from 'vitest';
import { backoffDelay } from '../src/worker/backoff.js';

const policy = { baseDelayMs: 2_000, maxDelayMs: 300_000 };
const attempts = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
const doubling = [2_000, 4_000, 8_000, 16_000, 32_000, 64_000, 128_000, 256_000, 300_000, 300_000];

it('dobra a espera a cada tentativa até o teto', () => {
  expect(attempts.map((attempt) => backoffDelay(attempt, policy, () => 1))).toEqual(doubling);
});

it('sorteia só metade da espera, para nunca tentar de novo na hora', () => {
  expect(attempts.map((attempt) => backoffDelay(attempt, policy, () => 0))).toEqual(doubling.map((ms) => ms / 2));
  expect(backoffDelay(1, policy, () => 0.5)).toBe(1_500);
});

it('devolve sempre um número inteiro, exigido pelo banco', () => {
  expect(backoffDelay(1, { baseDelayMs: 3, maxDelayMs: 10 }, () => 0.123)).toBe(2);
});

it('respeita o teto mesmo com um número de tentativas que estouraria a conta', () => {
  expect(backoffDelay(5_000, policy, () => 1)).toBe(300_000);
});
