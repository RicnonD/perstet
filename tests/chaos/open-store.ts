import { isBusy, openDatabase, type SqliteDatabase } from '../../src/store/database.js';
import { createSqliteStore, type SqliteStore } from '../../src/store/sqlite-store.js';
import type { Journal } from './evidence.js';

/**
 * Abre o banco em um processo filho, insistindo enquanto ele estiver ocupado. Conferir o schema também pede a trava de
 * escrita, e em uma máquina lenta ela pode não chegar a tempo. Isso vira um aviso, e não uma queda que ninguém provocou.
 */
export function openStore(path: string, journal: Journal): { readonly db: SqliteDatabase; readonly store: SqliteStore } {
  for (;;) {
    let db: SqliteDatabase | undefined;
    try {
      db = openDatabase(path);
      return { db, store: createSqliteStore(db) };
    } catch (error) {
      db?.close();
      if (!isBusy(error)) throw error;
      const { code, message } = error as Error & { readonly code: string };
      journal.write({ type: 'warning', name: code, message });
    }
  }
}
