import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openDatabase, type SqliteDatabase } from '../src/store/database.js';
import { holdWriteLock } from './support/lock-holder.js';

const SYNCHRONOUS_FULL = 2;

function readPragma(db: SqliteDatabase, name: string): unknown {
  return db.pragma(name, { simple: true });
}

describe('openDatabase em memória', () => {
  let db: SqliteDatabase;

  beforeEach(() => {
    db = openDatabase(':memory:');
  });

  afterEach(() => {
    db.close();
  });

  it('aplica os pragmas e mantém o journal em memória, onde WAL não existe', () => {
    expect(readPragma(db, 'foreign_keys')).toBe(1);
    expect(readPragma(db, 'busy_timeout')).toBe(5_000);
    expect(readPragma(db, 'synchronous')).toBe(SYNCHRONOUS_FULL);
    expect(readPragma(db, 'fullfsync')).toBe(1);
    expect(readPragma(db, 'journal_mode')).toBe('memory');
  });

  it('grava e lê dados', () => {
    db.exec('CREATE TABLE smoke (id INTEGER PRIMARY KEY, value TEXT NOT NULL) STRICT');
    db.prepare('INSERT INTO smoke (value) VALUES (?)').run('ok');

    expect(db.prepare('SELECT id, value FROM smoke').all()).toEqual([{ id: 1, value: 'ok' }]);
  });

  it('rejeita uma linha que viola chave estrangeira', () => {
    db.exec(`
      CREATE TABLE parent (id INTEGER PRIMARY KEY) STRICT;
      CREATE TABLE child (parent_id INTEGER NOT NULL REFERENCES parent (id)) STRICT;
    `);

    expect(() => db.prepare('INSERT INTO child (parent_id) VALUES (?)').run(999)).toThrow(
      expect.objectContaining({ code: 'SQLITE_CONSTRAINT_FOREIGNKEY' }),
    );
  });
});

describe('openDatabase em arquivo', () => {
  let directory: string;
  let file: string;
  let connections: SqliteDatabase[];

  /** Registra a conexão para ser fechada no fim do teste, mesmo que ele falhe. */
  function track(db: SqliteDatabase): SqliteDatabase {
    connections.push(db);
    return db;
  }

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'dee-sqlite-'));
    file = join(directory, 'test.db');
    connections = [];
  });

  afterEach(() => {
    vi.restoreAllMocks();
    // No Windows, remover um arquivo com conexão aberta falha com EBUSY:
    // se openDatabase vazar uma conexão, o rmSync abaixo derruba o teste.
    for (const db of connections) db.close();
    rmSync(directory, { recursive: true });
    expect(existsSync(directory)).toBe(false);
  });

  it('aplica os pragmas e ativa o WAL', () => {
    const db = track(openDatabase(file));

    expect(readPragma(db, 'journal_mode')).toBe('wal');
    expect(readPragma(db, 'foreign_keys')).toBe(1);
    expect(readPragma(db, 'busy_timeout')).toBe(5_000);
    expect(readPragma(db, 'synchronous')).toBe(SYNCHRONOUS_FULL);
    expect(readPragma(db, 'fullfsync')).toBe(1);
  });

  it('respeita o busyTimeoutMs informado', () => {
    const db = track(openDatabase(file, { busyTimeoutMs: 1_234 }));

    expect(readPragma(db, 'busy_timeout')).toBe(1_234);
  });

  it('preserva os dados e reaplica os pragmas ao reabrir', () => {
    const first = track(openDatabase(file));
    first.exec('CREATE TABLE smoke (value TEXT NOT NULL) STRICT');
    first.prepare('INSERT INTO smoke (value) VALUES (?)').run('persistido');
    first.close();
    expect(readdirSync(directory)).toEqual(['test.db']);

    const second = track(openDatabase(file));

    expect(second.prepare('SELECT value FROM smoke').all()).toEqual([{ value: 'persistido' }]);
    expect(readPragma(second, 'journal_mode')).toBe('wal');
    expect(readPragma(second, 'foreign_keys')).toBe(1);
    expect(readPragma(second, 'synchronous')).toBe(SYNCHRONOUS_FULL);
    expect(readPragma(second, 'fullfsync')).toBe(1);
  });

  it('falha e fecha a conexão quando o arquivo está bloqueado por outra', () => {
    const blocker = track(new Database(file));
    blocker.exec('CREATE TABLE smoke (value TEXT) STRICT; BEGIN EXCLUSIVE');

    expect(() => openDatabase(file, { busyTimeoutMs: 0 })).toThrow(
      expect.objectContaining({ code: 'SQLITE_BUSY' }),
    );
  });

  // Com a escrita reservada por outra conexão, o SQLite recusa a conversão para WAL na hora, sem respeitar o
  // busy_timeout. Um BEGIN EXCLUSIVE não reproduz o caso: nele, o busy_timeout funciona.
  it('espera outra conexão liberar a escrita para ativar o WAL', async () => {
    const holder = await holdWriteLock(file);
    const pragma = Database.prototype.pragma;
    let refusals = 0;
    vi.spyOn(Database.prototype, 'pragma').mockImplementation(function (this: SqliteDatabase, ...args) {
      try {
        return pragma.apply(this, args);
      } catch (error) {
        // O lock só é solto depois da primeira recusa, então o teste não depende de tempo.
        refusals++;
        holder.release();
        throw error;
      }
    });

    try {
      const db = track(openDatabase(file));

      expect(readPragma(db, 'journal_mode')).toBe('wal');
      expect(refusals).toBeGreaterThan(0);
    } finally {
      await holder.stop();
    }
  });

  it('espera também enquanto outro processo recupera o WAL depois de uma queda', () => {
    vi.spyOn(Database.prototype, 'pragma').mockImplementationOnce(() => {
      throw new Database.SqliteError('database is locked', 'SQLITE_BUSY_RECOVERY');
    });

    const db = track(openDatabase(file));

    expect(readPragma(db, 'journal_mode')).toBe('wal');
  });

  it('desiste de ativar o WAL quando o busyTimeoutMs vence', () => {
    track(new Database(file)).exec('BEGIN IMMEDIATE');
    const startedAt = performance.now();

    expect(() => openDatabase(file, { busyTimeoutMs: 50 })).toThrow(expect.objectContaining({ code: 'SQLITE_BUSY' }));
    expect(performance.now() - startedAt).toBeGreaterThanOrEqual(50);
  });

  it('falha explicitamente quando o SQLite não ativa o WAL', () => {
    // O SQLite não lança erro nesse caso: apenas devolve o modo que continuou valendo.
    vi.spyOn(Database.prototype, 'pragma').mockReturnValue('delete');

    expect(() => openDatabase(file)).toThrow(/WAL.*delete/);
  });
});
