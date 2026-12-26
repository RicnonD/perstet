import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { purgeHistory } from '../src/core/purge.js';
import { openDatabase, type SqliteDatabase } from '../src/store/database.js';
import { createSqliteStore } from '../src/store/sqlite-store.js';
import { seed } from './bench/database.js';
import { ChildProcesses } from './chaos/processes.js';
import { type CompiledTests, compileTests } from './support/compile.js';
import type { PurgeChildConfig } from './support/purge-child.js';

const EXECUTIONS = 250;
/** 9 eventos e 1 sinal. Um lote tem 100 execuções. */
const ROWS = 10;
const BATCH = 100;
/** Um filho que se mata sai assim. No Windows não há sinais, e o código 1 é o mesmo de um erro comum. */
const KILLED = process.platform === 'win32' ? { code: 1, signal: null } : { code: null, signal: 'SIGKILL' };

let compiled: CompiledTests;
let directory: string;
let children: ChildProcesses;
const connections: SqliteDatabase[] = [];

beforeAll(() => {
  compiled = compileTests();
  directory = mkdtempSync(join(tmpdir(), 'dee-crash-purge-'));
  children = new ChildProcesses();
});

afterAll(async () => {
  await children?.killAll();
  for (const connection of connections) connection.close();
  if (directory !== undefined) rmSync(directory, { recursive: true, maxRetries: 10, retryDelay: 100 });
  compiled?.remove();
});

describe('a limpeza morre em um ponto exato, e outra termina o trabalho', () => {
  it.each([
    { name: 'a primeira execução já marcada, e nada apagado', row: 1, kept: 0 },
    { name: 'no meio dos eventos de uma execução do segundo lote', row: BATCH * ROWS + 5, kept: BATCH },
    { name: 'entre os eventos e o sinal de uma execução', row: BATCH * ROWS + 3 * ROWS, kept: BATCH },
    { name: 'na última linha de um lote, antes do commit', row: 2 * BATCH * ROWS, kept: BATCH },
    { name: 'na última linha de todas', row: EXECUTIONS * ROWS, kept: 2 * BATCH },
  ])('$name', async ({ row, kept }) => {
    const databasePath = join(directory, `linha-${row}.db`);
    const db = openDatabase(databasePath);
    connections.push(db);
    await seed(db, { history: EXECUTIONS, queue: 1 });
    db.exec("INSERT INTO signals SELECT id, 'aprovacao', 'true', 0 FROM executions WHERE status = 'COMPLETED'");
    const now = Date.now() + 1;
    const histories = () =>
      db
        .prepare(`
          SELECT purged_at IS NOT NULL AS purged, count(*) AS executions,
            (SELECT count(*) FROM events WHERE execution_id = executions.id) AS events,
            (SELECT count(*) FROM signals WHERE execution_id = executions.id) AS signals
          FROM executions WHERE status = 'COMPLETED' GROUP BY 1, 3, 4 ORDER BY 1
        `)
        .all();
    const intact = { purged: 0, events: ROWS - 1, signals: 1 };
    const clean = { purged: 1, events: 0, signals: 0 };
    expect(histories()).toEqual([{ ...intact, executions: EXECUTIONS }]);

    const child = children.start(compiled.pathOf('tests/support/purge-child.ts'), {
      databasePath,
      now,
      crashAtRow: row,
    } satisfies PurgeChildConfig);

    expect(await child.exited).toEqual({ ...KILLED, stderr: '' });
    // Nenhuma execução pela metade: ou está limpa e vazia, ou está inteira.
    expect(histories()).toEqual(
      [
        { ...intact, executions: EXECUTIONS - kept },
        { ...clean, executions: kept },
      ].filter(({ executions }) => executions > 0),
    );

    await expect(purgeHistory(createSqliteStore(db, { now: () => now }), { olderThanMs: 0 })).resolves.toEqual({
      purged: EXECUTIONS - kept,
    });
    expect(histories()).toEqual([{ ...clean, executions: EXECUTIONS }]);
    // A que está na fila não foi tocada.
    expect(db.prepare('SELECT count(*) FROM events').pluck().get()).toBe(1);
    expect(db.pragma('integrity_check', { simple: true })).toBe('ok');
  });
});
