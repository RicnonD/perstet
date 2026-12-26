import Database from 'better-sqlite3';

export type SqliteDatabase = Database.Database;

export interface OpenDatabaseOptions {
  /** Tempo máximo de espera por um lock antes de falhar com `SQLITE_BUSY`. Padrão: 5000 ms. */
  readonly busyTimeoutMs?: number;
}

const DEFAULT_BUSY_TIMEOUT_MS = 5_000;
const BUSY_RETRY_INTERVAL_MS = 10;

/**
 * Abre um banco SQLite com a configuração exigida pelo motor (ADR 0001).
 *
 * Os pragmas são definidos aqui mesmo quando coincidem com o padrão do driver: a durabilidade
 * do motor não pode depender das opções de compilação do SQLite embutido.
 *
 * Quem chama é dono da conexão e deve fechá-la. Se a configuração falhar, ela é fechada aqui.
 */
export function openDatabase(path: string, options: OpenDatabaseOptions = {}): SqliteDatabase {
  const busyTimeoutMs = options.busyTimeoutMs ?? DEFAULT_BUSY_TIMEOUT_MS;
  // `timeout` é o `busy_timeout` da conexão.
  const db = new Database(path, { timeout: busyTimeoutMs });

  try {
    if (!db.memory) enableWal(db, busyTimeoutMs);
    db.pragma('synchronous = FULL');
    // Só faz diferença no macOS, onde o `fsync` comum pode deixar os dados no cache do disco.
    db.pragma('fullfsync = ON');
    db.pragma('foreign_keys = ON');
    // Sem isto, um `INSERT OR REPLACE` apaga a linha antiga sem disparar os triggers de DELETE.
    db.pragma('recursive_triggers = ON');
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

/**
 * Ativa o WAL, tentando de novo por até `busyTimeoutMs` se outra conexão estiver escrevendo.
 *
 * O `busy_timeout` não basta: para converter o banco, o SQLite promove uma leitura a escrita e, nesse caso,
 * falha na hora com `SQLITE_BUSY`. Acontece quando vários processos abrem um banco novo ao mesmo tempo.
 */
function enableWal(db: SqliteDatabase, busyTimeoutMs: number): void {
  const mode = retryWhileBusy(busyTimeoutMs, () => db.pragma('journal_mode = WAL', { simple: true }));
  // Se não consegue ativar o WAL, o SQLite pode só devolver o modo atual, sem lançar erro.
  if (mode !== 'wal') {
    throw new Error(`Não foi possível ativar o modo WAL em "${db.name}": journal_mode = ${String(mode)}`);
  }
}

function retryWhileBusy<T>(timeoutMs: number, operation: () => T): T {
  const deadline = performance.now() + timeoutMs;
  for (;;) {
    try {
      return operation();
    } catch (error) {
      if (!isBusy(error) || performance.now() >= deadline) throw error;
      sleepSync(BUSY_RETRY_INTERVAL_MS);
    }
  }
}

/** Inclui variações como `SQLITE_BUSY_RECOVERY`, que ocorre quando outro processo recupera o WAL após uma queda. */
export function isBusy(error: unknown): boolean {
  return isSqliteError(error) && error.code.startsWith('SQLITE_BUSY');
}

/** Permite reconhecer uma falha do SQLite fora de `src/store/`, sem importar o driver. */
export function isSqliteError(error: unknown): error is Error & { readonly code: string } {
  return error instanceof Database.SqliteError;
}

/** Pausa a thread, como o próprio `busy_timeout` faz: `openDatabase` é síncrono. */
function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}
