import { purgeHistory } from '../../src/core/purge.js';
import { openDatabase } from '../../src/store/database.js';
import { createSqliteStore } from '../../src/store/sqlite-store.js';
import { runAsChild } from '../chaos/processes.js';

export interface PurgeChildConfig {
  readonly databasePath: string;
  /** O relógio do armazenamento fica parado neste instante. */
  readonly now: number;
  /** O processo se mata quando está prestes a apagar esta linha, contada a partir de 1, entre eventos e sinais. */
  readonly crashAtRow: number;
}

/** Uma limpeza de tudo o que já terminou, em um processo que morre no meio. */
runAsChild(async ({ databasePath, now, crashAtRow }: PurgeChildConfig) => {
  const db = openDatabase(databasePath);
  const store = createSqliteStore(db, { now: () => now });

  let rows = 0;
  db.function('reach', () => {
    if (++rows !== crashAtRow) return;
    process.kill(process.pid, 'SIGKILL');
    throw new Error('O processo sobreviveu ao SIGKILL.');
  });
  // Um trigger TEMP só existe nesta conexão.
  db.exec(`
    CREATE TEMP TRIGGER crash_on_event BEFORE DELETE ON main.events BEGIN SELECT reach(); END;
    CREATE TEMP TRIGGER crash_on_signal BEFORE DELETE ON main.signals BEGIN SELECT reach(); END;
  `);

  await purgeHistory(store, { olderThanMs: 0 });
  throw new Error(`A limpeza terminou com ${rows} linhas apagadas, sem chegar à de número ${crashAtRow}.`);
});
