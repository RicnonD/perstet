import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ExecutionStore } from '../src/core/store.js';
import { openDatabase, type OpenDatabaseOptions, type SqliteDatabase } from '../src/store/database.js';
import { createSqliteStore } from '../src/store/sqlite-store.js';

describe('createSqliteStore', () => {
  let db: SqliteDatabase;
  let store: ExecutionStore;

  beforeEach(() => {
    db = openDatabase(':memory:');
    store = createSqliteStore(db, { now: () => 1_000 });
    store.createExecution({ id: 'exec-1', workflowName: 'pedido', workflowVersion: 1, input: '{"id":"42"}' });
  });

  afterEach(() => {
    db.close();
  });

  it('devolve undefined para uma execução que não existe', () => {
    expect(store.loadExecution('outra')).toBeUndefined();
  });

  it('registra a entrada como primeiro evento e devolve os demais na ordem de seq', () => {
    store.appendEvent('exec-1', 2, { type: 'STEP_STARTED', stepKey: 'a' });
    store.appendEvent('exec-1', 3, { type: 'STEP_COMPLETED', stepKey: 'a', payload: null });
    store.appendEvent('exec-1', 4, { type: 'WORKFLOW_COMPLETED', payload: 'null' });

    expect(store.loadExecution('exec-1')).toEqual({
      workflowName: 'pedido',
      workflowVersion: 1,
      purgedAt: null,
      events: [
        { type: 'WORKFLOW_STARTED', payload: '{"id":"42"}' },
        { type: 'STEP_STARTED', stepKey: 'a' },
        { type: 'STEP_COMPLETED', stepKey: 'a', payload: null },
        { type: 'WORKFLOW_COMPLETED', payload: 'null' },
      ],
    });
  });

  it('não mistura eventos de execuções diferentes', () => {
    store.createExecution({ id: 'exec-2', workflowName: 'pedido', workflowVersion: 1, input: null });
    store.appendEvent('exec-2', 2, { type: 'STEP_STARTED', stepKey: 'b' });

    expect(store.loadExecution('exec-1')?.events).toHaveLength(1);
    expect(store.loadExecution('exec-2')?.events).toHaveLength(2);
  });

  it('data a execução e os eventos com o relógio injetado', () => {
    expect(db.prepare('SELECT created_at FROM executions').pluck().all()).toEqual([1_000]);
    expect(db.prepare('SELECT created_at FROM events').pluck().all()).toEqual([1_000]);
  });

  it('recusa um ID já usado e preserva a execução original', () => {
    expect(() => store.createExecution({ id: 'exec-1', workflowName: 'outro', workflowVersion: 1, input: null })).toThrow(
      expect.objectContaining({ name: 'ExecutionAlreadyExistsError', executionId: 'exec-1' }),
    );
    expect(store.loadExecution('exec-1')).toEqual({
      workflowName: 'pedido',
      workflowVersion: 1,
      purgedAt: null,
      events: [{ type: 'WORKFLOW_STARTED', payload: '{"id":"42"}' }],
    });
  });

  it('recusa um seq já ocupado, sem gravar por cima', () => {
    store.appendEvent('exec-1', 2, { type: 'STEP_STARTED', stepKey: 'a' });

    expect(() => store.appendEvent('exec-1', 2, { type: 'STEP_STARTED', stepKey: 'b' })).toThrow(
      expect.objectContaining({ name: 'HistoryConflictError', executionId: 'exec-1' }),
    );
    expect(store.loadExecution('exec-1')?.events[1]).toEqual({ type: 'STEP_STARTED', stepKey: 'a' });
  });

  it('recusa a segunda conclusão do mesmo passo, mesmo em um seq livre', () => {
    store.appendEvent('exec-1', 2, { type: 'STEP_COMPLETED', stepKey: 'a', payload: '1' });

    expect(() =>
      store.appendEvent('exec-1', 3, { type: 'STEP_COMPLETED', stepKey: 'a', payload: '2' }),
    ).toThrow(expect.objectContaining({ name: 'HistoryConflictError' }));
    expect(store.loadExecution('exec-1')?.events).toHaveLength(2);
  });

  it('recusa evento de uma execução que não existe', () => {
    expect(() => store.appendEvent('outra', 1, { type: 'STEP_STARTED', stepKey: 'a' })).toThrow(
      expect.objectContaining({ code: 'SQLITE_CONSTRAINT_FOREIGNKEY' }),
    );
  });

  it.each([
    ['UPDATE', "UPDATE events SET payload = 'x'"],
    ['DELETE', 'DELETE FROM events'],
    [
      'INSERT OR REPLACE',
      "INSERT OR REPLACE INTO events (execution_id, seq, type, created_at) VALUES ('exec-1', 1, 'STEP_STARTED', 0)",
    ],
  ])('o banco recusa %s no histórico', (_name, sql) => {
    expect(() => db.exec(sql)).toThrow(/append-only/);
    expect(store.loadExecution('exec-1')?.events).toEqual([
      { type: 'WORKFLOW_STARTED', payload: '{"id":"42"}' },
    ]);
  });

  it('falha ao ler um tipo de evento desconhecido, em vez de ignorá-lo', () => {
    db.exec("INSERT INTO events (execution_id, seq, type, created_at) VALUES ('exec-1', 2, 'OUTRO', 0)");

    expect(() => store.loadExecution('exec-1')).toThrow(/OUTRO/);
  });
});

describe('versão do schema', () => {
  let directory: string;
  let file: string;
  let connections: SqliteDatabase[];

  function open(options?: OpenDatabaseOptions): SqliteDatabase {
    const db = openDatabase(file, options);
    connections.push(db);
    return db;
  }

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'dee-store-'));
    file = join(directory, 'test.db');
    connections = [];
  });

  afterEach(() => {
    for (const db of connections) db.close();
    rmSync(directory, { recursive: true });
  });

  it('abre um banco já criado sem perder dados', () => {
    const first = open();
    createSqliteStore(first).createExecution({ id: 'exec-1', workflowName: 'pedido', workflowVersion: 1, input: null });
    first.close();

    expect(createSqliteStore(open()).loadExecution('exec-1')?.workflowName).toBe('pedido');
  });

  it('outra conexão não consegue migrar o banco no meio de uma migração', () => {
    const first = open();
    const second = open({ busyTimeoutMs: 0 });
    const pragma = first.pragma.bind(first);
    // Intercala a segunda migração logo depois de a primeira ler que o banco está vazio.
    vi.spyOn(first, 'pragma').mockImplementationOnce((...args) => {
      const version = pragma(...args);
      expect(version).toBe(0);
      expect(() => createSqliteStore(second)).toThrow(expect.objectContaining({ code: 'SQLITE_BUSY' }));
      return version;
    });

    createSqliteStore(first).createExecution({ id: 'exec-1', workflowName: 'pedido', workflowVersion: 1, input: null });

    expect(createSqliteStore(second).loadExecution('exec-1')?.workflowName).toBe('pedido');
  });

  it('recusa um banco criado por uma versão mais nova do motor', () => {
    const db = open();
    createSqliteStore(db);
    db.pragma('user_version = 999');

    expect(() => createSqliteStore(db)).toThrow(/999/);
  });

  it('não deixa um schema pela metade quando a criação falha', () => {
    const db = open();
    db.exec('CREATE TABLE events (id INTEGER) STRICT');

    expect(() => createSqliteStore(db)).toThrow(/events/);
    expect(db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table'").pluck().all()).toEqual(['events']);
    expect(db.pragma('user_version', { simple: true })).toBe(0);
  });
});
