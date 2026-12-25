import Database from 'better-sqlite3';

export type SqliteDatabase = Database.Database;

export interface OpenDatabaseOptions {
  /** Tempo máximo de espera por um lock antes de falhar com `SQLITE_BUSY`. Padrão: 5000 ms. */
  readonly busyTimeoutMs?: number;
}

const DEFAULT_BUSY_TIMEOUT_MS = 5_000;

/**
 * Abre um banco SQLite com a configuração exigida pelo motor (ADR 0001).
 *
 * Os pragmas são definidos aqui mesmo quando coincidem com o padrão do driver: a durabilidade
 * do motor não pode depender das opções de compilação do SQLite embutido.
 *
 * Quem chama é dono da conexão e deve fechá-la. Se a configuração falhar, ela é fechada aqui.
 */
export function openDatabase(path: string, options: OpenDatabaseOptions = {}): SqliteDatabase {
  // `timeout` é o `busy_timeout` da conexão e já vale para os pragmas abaixo.
  const db = new Database(path, { timeout: options.busyTimeoutMs ?? DEFAULT_BUSY_TIMEOUT_MS });

  try {
    if (!db.memory) enableWal(db);
    db.pragma('synchronous = FULL');
    db.pragma('foreign_keys = ON');
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

/** Se não consegue ativar o WAL, o SQLite pode só devolver o modo atual, sem lançar erro. */
function enableWal(db: SqliteDatabase): void {
  const mode = db.pragma('journal_mode = WAL', { simple: true });
  if (mode !== 'wal') {
    throw new Error(`Não foi possível ativar o modo WAL em "${db.name}": journal_mode = ${String(mode)}`);
  }
}
