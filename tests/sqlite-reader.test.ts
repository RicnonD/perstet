import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { purgeHistory } from '../src/core/purge.js';
import { openDatabase, type SqliteDatabase } from '../src/store/database.js';
import { type ExecutionReader, openReader } from '../src/store/sqlite-reader.js';
import { createSqliteStore, type SqliteStore } from '../src/store/sqlite-store.js';
import type { Lease } from '../src/worker/queue.js';
import { ManualClock } from './support/clock.js';

const LEASE_MS = 30_000;
const failure = { name: 'Error', message: 'API fora do ar' };

let directory: string;
let file: string;
let clock: ManualClock;
let db: SqliteDatabase;
let store: SqliteStore;
const readers: ExecutionReader[] = [];

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'dee-reader-'));
  file = join(directory, 'motor.db');
  clock = new ManualClock();
  db = openDatabase(file);
  store = createSqliteStore(db, { now: clock.now });
});

afterEach(() => {
  for (const reader of readers.splice(0)) reader.close();
  db.close();
  rmSync(directory, { recursive: true });
});

function read(path = file): ExecutionReader {
  const reader = openReader(path);
  readers.push(reader);
  return reader;
}

function acquire(): Lease {
  const lease = store.acquire({ workflows: [{ name: 'pedido', version: 1 }], leaseMs: LEASE_MS, maxAttempts: 10 });
  if (lease === undefined) throw new Error('Nenhuma execução disponível.');
  return lease;
}

describe('leitura', () => {
  it('lista as execuções na ordem de criação, com o estado da fila', () => {
    store.createExecution({ id: 'b', workflowName: 'pedido', workflowVersion: 1, input: null });
    clock.freeze(10);
    store.createExecution({ id: 'a', workflowName: 'pedido', workflowVersion: 2, input: null });
    acquire();

    const createdAt = clock.now() - 10;
    expect(read().listExecutions()).toEqual([
      {
        id: 'b',
        workflowName: 'pedido',
        workflowVersion: 1,
        status: 'PENDING',
        createdAt,
        nextAttemptAt: createdAt,
        leaseExpiresAt: clock.now() + LEASE_MS,
        wait: null,
        purgedAt: null,
      },
      {
        id: 'a',
        workflowName: 'pedido',
        workflowVersion: 2,
        status: 'PENDING',
        createdAt: clock.now(),
        nextAttemptAt: clock.now(),
        leaseExpiresAt: null,
        wait: null,
        purgedAt: null,
      },
    ]);
  });

  it('diz o que uma execução suspensa espera, só enquanto ela espera', () => {
    store.createExecution({ id: 'a', workflowName: 'pedido', workflowVersion: 1, input: null });
    const wait = { kind: 'signal', until: clock.now() + 1_000 } as const;
    const { store: held } = acquire();
    held.appendEvent('a', 3, { type: 'WAIT_STARTED', stepKey: 'aprovacao', payload: JSON.stringify(wait) });
    expect(read().listExecutions()).toMatchObject([{ wait: null }]);

    held.settleWait('a', 4, 'aprovacao', wait);

    expect(read().listExecutions()).toMatchObject([{ wait: { key: 'aprovacao', ...wait } }]);
    expect(read().findExecution('a')).toMatchObject({ wait: { key: 'aprovacao', ...wait } });
    clock.freeze(1_000);
    acquire();
    expect(read().listExecutions()).toMatchObject([{ wait: null }]);
  });

  it('lista os sinais que o workflow ainda não recebeu, por ordem de chegada', () => {
    store.createExecution({ id: 'a', workflowName: 'pedido', workflowVersion: 1, input: null });
    store.createExecution({ id: 'b', workflowName: 'pedido', workflowVersion: 1, input: null });
    // Uma espera por tempo com a mesma chave não recebe sinal nenhum.
    for (const kind of ['signal', 'sleep'] as const) {
      const key = `de-${kind}`;
      store.recordSignal('a', key, `"${kind}"`);
      const seq = (store.loadExecution('a')?.events.length ?? 0) + 1;
      store.appendEvent('a', seq, { type: 'WAIT_STARTED', stepKey: key, payload: JSON.stringify({ kind, until: 0 }) });
      store.settleWait('a', seq + 1, key, { kind, until: 0 });
    }
    clock.freeze(5);
    store.recordSignal('a', 'aprovacoa', null);
    store.recordSignal('b', 'outra', null);

    expect(read().findExecution('a')?.unusedSignals).toEqual([
      { key: 'de-sleep', payload: '"sleep"', receivedAt: clock.now() - 5 },
      { key: 'aprovacoa', payload: null, receivedAt: clock.now() },
    ]);
  });

  it('devolve o histórico de uma execução com a posição e a hora de cada evento', () => {
    store.createExecution({ id: 'a', workflowName: 'pedido', workflowVersion: 1, input: '{"valor":5}' });
    clock.freeze(7);
    store.appendEvent('a', 2, { type: 'STEP_STARTED', stepKey: 'cobrar' });

    expect(read().findExecution('a')).toMatchObject({
      id: 'a',
      status: 'PENDING',
      timeline: [
        { seq: 1, at: clock.now() - 7, event: { type: 'WORKFLOW_STARTED', payload: '{"valor":5}' } },
        { seq: 2, at: clock.now(), event: { type: 'STEP_STARTED', stepKey: 'cobrar' } },
      ],
    });
    expect(read().findExecution('outra')).toBeUndefined();
  });

  it('lista só as execuções em dead-letter, com a falha mais recente, da mais antiga para a mais nova', () => {
    for (const id of ['a', 'b', 'c']) {
      store.createExecution({ id, workflowName: 'pedido', workflowVersion: 1, input: null });
      clock.freeze(1);
    }
    const [a, b] = [acquire(), acquire()];
    b.deadLetter({ name: 'Error', message: 'falha de b' });
    clock.freeze(5);
    a.retryIn(0, failure);
    acquire().release();
    store.requeue('b');
    // Na segunda passagem pela dead-letter, só a última falha interessa.
    const later = [acquire(), acquire(), acquire()].find((lease) => lease.executionId === 'b') as Lease;
    later.deadLetter(failure);

    expect(read().listDeadLetters()).toEqual([
      { id: 'b', workflowName: 'pedido', workflowVersion: 1, failedAt: clock.now(), failure },
    ]);
  });

  it('conta o que a limpeza alcançaria, com o mesmo critério dela, e depois diz quando cada uma foi limpa', async () => {
    for (const id of ['antiga', 'exata', 'pendente']) {
      store.createExecution({ id, workflowName: 'pedido', workflowVersion: 1, input: null });
    }
    store.appendEvent('antiga', 2, { type: 'WORKFLOW_COMPLETED', payload: null });
    clock.freeze(1);
    store.appendEvent('exata', 2, { type: 'WORKFLOW_COMPLETED', payload: null });
    clock.freeze(10);

    expect(read().countPurgeable(clock.now() - 10)).toBe(1);
    await expect(purgeHistory(store, { olderThanMs: 10 })).resolves.toEqual({ purged: 1 });
    expect(read().countPurgeable(clock.now() - 10)).toBe(0);

    expect(read().listExecutions().map(({ id, purgedAt }) => [id, purgedAt])).toEqual([
      ['antiga', clock.now()],
      ['exata', null],
      ['pendente', null],
    ]);
    expect(read().findExecution('antiga')).toMatchObject({ status: 'COMPLETED', purgedAt: clock.now(), timeline: [] });
  });

  it('vê o último estado confirmado enquanto outra conexão grava, sem esperar por ela', () => {
    store.createExecution({ id: 'a', workflowName: 'pedido', workflowVersion: 1, input: null });
    const reader = read();

    db.exec('BEGIN IMMEDIATE');
    store.appendEvent('a', 2, { type: 'STEP_STARTED', stepKey: 'cobrar' });
    expect(reader.findExecution('a')?.timeline).toHaveLength(1);
    db.exec('COMMIT');

    expect(reader.findExecution('a')?.timeline).toHaveLength(2);
  });
});

describe('o banco não muda', () => {
  it('nem depois de uma queda, com gravações que ainda estão só no WAL', () => {
    store.createExecution({ id: 'a', workflowName: 'pedido', workflowVersion: 1, input: null });
    // Copiar os arquivos com a conexão aberta reproduz o que um SIGKILL deixa em disco.
    const crashed = join(directory, 'queda.db');
    for (const suffix of ['', '-wal']) copyFileSync(file + suffix, crashed + suffix);
    const before = ['', '-wal'].map((suffix) => readFileSync(crashed + suffix));

    const reader = openReader(crashed);
    expect(reader.listExecutions()).toHaveLength(1);
    reader.close();

    expect(['', '-wal'].map((suffix) => readFileSync(crashed + suffix))).toEqual(before);
  });

  it('nem quando foi fechado normalmente', () => {
    store.createExecution({ id: 'a', workflowName: 'pedido', workflowVersion: 1, input: null });
    db.close();
    const before = readFileSync(file);

    const reader = openReader(file);
    expect(reader.listExecutions()).toHaveLength(1);
    reader.close();

    expect(readFileSync(file)).toEqual(before);
  });
});

describe('caminhos e bancos recusados', () => {
  it.each([
    ['um arquivo que não existe', 'nao-existe.db'],
    ['uma pasta que não existe', 'nao-existe/motor.db'],
  ])('%s, sem criar nada', (_name, name) => {
    const path = join(directory, name);
    const before = readdirSync(directory);

    expect(() => openReader(path)).toThrow(`Não existe um banco em "${path}".`);
    expect(existsSync(path)).toBe(false);
    expect(readdirSync(directory)).toEqual(before);
  });

  it.each(['', ':memory:'])('o nome especial "%s", que o SQLite trataria como um banco novo', (path) => {
    expect(() => openReader(path)).toThrow('Não existe um banco');
  });

  it('uma pasta', () => {
    const path = join(directory, 'pasta.db');
    mkdirSync(path);

    expect(() => openReader(path)).toThrow('não é um arquivo');
  });

  it.each([
    ['texto comum', 'não sou um banco SQLite, só um texto com bastante conteúdo'],
    ['vazio', ''],
  ])('um arquivo que não é do motor: %s', (_name, content) => {
    const path = join(directory, 'outro.db');
    writeFileSync(path, content);

    expect(() => openReader(path)).toThrow('não é um banco deste motor');
    expect(readFileSync(path, 'utf8')).toBe(content);
  });

  it('o banco de outro programa, mesmo com o mesmo número de versão', () => {
    const path = join(directory, 'outro.db');
    const other = openDatabase(path);
    other.exec('CREATE TABLE clientes (nome TEXT); PRAGMA user_version = 5');
    other.close();

    expect(() => openReader(path)).toThrow('não é um banco deste motor');
  });

  it.each([
    ['antiga, sem migrar', 1, 'Um worker desta versão atualiza o banco ao abri-lo.'],
    ['mais nova', 99, 'Atualize o motor.'],
  ])('um schema de versão %s', (_name, version, advice) => {
    db.pragma(`user_version = ${version}`);

    expect(() => openReader(file)).toThrow(`está na versão ${version} do schema, e esta consulta lê a 5. ${advice}`);
    expect(db.pragma('user_version', { simple: true })).toBe(version);
  });

  it('não deixa a conexão aberta: o arquivo recusado pode ser apagado', () => {
    const path = join(directory, 'outro.db');
    writeFileSync(path, '');

    expect(() => openReader(path)).toThrow();
    rmSync(path);
    expect(existsSync(path)).toBe(false);
  });
});
