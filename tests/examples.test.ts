import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runCli } from '../src/cli/cli.js';
import { type CompiledTests, compileTests } from './support/compile.js';

let compiled: CompiledTests;
/** Os exemplos gravam em `examples/`, dentro da pasta em que rodam. Aqui, uma temporária. */
let directory: string;

beforeAll(() => {
  compiled = compileTests();
  directory = mkdtempSync(join(tmpdir(), 'dee-examples-'));
});

afterAll(() => {
  if (directory !== undefined) rmSync(directory, { recursive: true, maxRetries: 10, retryDelay: 100 });
  compiled?.remove();
});

function runExample(name: string): string {
  const { status, stdout, stderr } = spawnSync(process.execPath, [compiled.pathOf(`examples/${name}.ts`)], {
    cwd: directory,
    encoding: 'utf8',
  });
  expect({ status, stderr }).toEqual({ status: 0, stderr: '' });
  return stdout;
}

async function perstet(...args: string[]): Promise<string> {
  const { exitCode, stdout, stderr } = await runCli(args);
  expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: '' });
  return stdout;
}

describe('examples/simples.ts', () => {
  it('conclui um pedido e deixa o outro em dead-letter, também quando roda de novo', async () => {
    const database = join(directory, 'examples/simples.db');
    const first = runExample('simples');

    expect(first).toContain('pedido-1 terminou');
    expect(runExample('simples')).toBe(first);
    expect(await perstet('inspect', database)).toContain('2 execuções: 1 COMPLETED, 1 DEAD_LETTER.');
    expect(await perstet('dlq', database)).toMatch(/pedido-2 .+ PermanentError: CEP inválido/);
  });
});

describe('examples/queda.ts', () => {
  it('o passo concluído não se repete, e o interrompido se repete com a mesma chave, sem cobrar de novo', async () => {
    const lines = runExample('queda').split('\n');
    const from = (worker: string, step: string) =>
      lines.filter((line) => line.startsWith(`[worker ${worker}] ${step}: `));

    expect([from('1', 'reservar'), from('2', 'reservar')].map((found) => found.length)).toEqual([1, 0]);
    expect([from('1', 'enviar'), from('2', 'enviar')].map((found) => found.length)).toEqual([0, 1]);

    const keyOf = (worker: string) => /chave (\w+)/.exec(from(worker, 'cobrar')[0] ?? '')?.[1];
    expect(keyOf('1')).toMatch(/^[0-9a-f]+$/);
    expect(keyOf('2')).toBe(keyOf('1'));
    expect(lines).toContain('Cobranças feitas pelo gateway: 1.');

    const timeline = await perstet('inspect', join(directory, 'examples/queda.db'), 'pedido-1');
    expect(timeline).toContain('Tentativas  2, com 1 falha');
    expect(timeline).toContain('LeaseExpiredError');
    expect(timeline).toContain('cobrar (2ª vez)');
    expect(timeline).not.toContain('reservar (2ª vez)');
  });
});

describe('examples/espera.ts', () => {
  it('o sinal libera um pedido, e o prazo sem resposta cancela o outro', async () => {
    const lines = runExample('espera').split('\n');
    const steps = lines.filter((line) => line.startsWith('['));

    expect(steps).toEqual([
      '[pedido-1] reservar: teclado',
      '[pedido-2] reservar: monitor',
      '[pedido-1] enviar: teclado, aprovado por Ana',
      '[pedido-2] cancelar: ninguém respondeu a tempo',
    ]);
    expect(lines).toContain('pedido-1: enviado');
    expect(lines).toContain('pedido-2: cancelado');

    const database = join(directory, 'examples/espera.db');
    expect(await perstet('inspect', database)).toContain('2 execuções: 2 COMPLETED.');
    const timeline = await perstet('inspect', database, 'pedido-1');
    expect(timeline).toMatch(/Tentativas +3\n/);
    expect(timeline).toMatch(/WAIT_COMPLETED +sinal aprovacao/);
    expect(timeline).toMatch(/WAIT_COMPLETED +separacao/);
  });
});

describe('examples/versoes.ts', () => {
  it('o pedido antigo espera um worker que conheça a versão dele e termina nela', async () => {
    const lines = runExample('versoes').split('\n');

    expect(lines.filter((line) => line.startsWith('['))).toEqual([
      '[versão 1] reservar: teclado',
      '[versão 2] conferir: monitor em estoque',
      '[versão 2] reservar: monitor',
      '[versão 2] enviar: monitor',
      '[versão 1] enviar: teclado',
    ]);
    const waiting = lines.findIndex((line) => line.includes('pedido-1 ainda está na fila'));
    expect(waiting).toBeGreaterThan(lines.indexOf('[versão 2] enviar: monitor'));
    expect(waiting).toBeLessThan(lines.indexOf('[versão 1] enviar: teclado'));

    const listing = await perstet('inspect', join(directory, 'examples/versoes.db'));
    expect(listing).toMatch(/^pedido +1 +0 +0 +0 +0 +1 +-$/m);
    expect(listing).toMatch(/^pedido +2 +0 +0 +0 +0 +1 +-$/m);
  });
});
