import { setTimeout as sleep } from 'node:timers/promises';
import { purgeHistory } from '../../src/core/purge.js';
import { Journal, type StoredEvent } from './evidence.js';
import { openStore } from './open-store.js';
import { runAsChild } from './processes.js';
import { createRandom } from './random.js';
import { isBusyWarning } from './verify.js';

export interface PurgerChildConfig {
  readonly databasePath: string;
  readonly journalPath: string;
  readonly seed: string;
  /** Número deste processo entre os de limpeza. */
  readonly purger: number;
  readonly olderThanMs: number;
  /** Duração máxima da pausa entre uma limpeza e a próxima. */
  readonly maxPauseMs: number;
}

/** Até que linha um processo chega antes de se matar. Uma execução tem de 13 linhas para cima. */
const EARLY_CRASH = 50;
const LATE_CRASH = 2_000;

/**
 * Limpa o histórico sem parar, até ser morto ou se matar no meio de uma transação. Antes de apagar cada linha, anota o que
 * havia nela: depois do commit, esta é a única cópia.
 */
runAsChild(async ({ databasePath, journalPath, seed, purger, olderThanMs, maxPauseMs }: PurgerChildConfig) => {
  const random = createRandom(seed);
  const journal = new Journal(journalPath);
  const { db, store } = openStore(databasePath, journal);

  // As transações daqui são curtas demais para uma morte por tempo cair dentro de uma. Contar linhas acerta sempre, em
  // qualquer máquina. Só metade morre cedo: se todos morressem na primeira transação, nada nunca seria apagado.
  const crashAtRow = Math.floor(random.between(1, random.chance(0.5) ? EARLY_CRASH : LATE_CRASH));
  let rows = 0;
  const reachRow = () => {
    if (++rows !== crashAtRow) return;
    journal.write({ type: 'crash', point: `linha ${rows} da limpeza` });
    process.kill(process.pid, 'SIGKILL');
    throw new Error(`O processo sobreviveu ao SIGKILL na linha ${rows}.`);
  };

  const erasing = (executionId: string) => ({ type: 'erasing', purger, olderThanMs, executionId, at: Date.now() }) as const;
  db.function(
    'erase_event',
    (executionId: string, seq: number, type: string, stepKey: string | null, payload: string | null, createdAt: number) => {
      const event: StoredEvent = { seq, type, stepKey, payload, createdAt };
      journal.write({ ...erasing(executionId), event });
      reachRow();
    },
  );
  db.function('erase_signal', (executionId: string, key: string, payload: string | null) => {
    journal.write({ ...erasing(executionId), signal: { key, payload } });
    reachRow();
  });
  // Um trigger TEMP só existe nesta conexão.
  db.exec(`
    CREATE TEMP TRIGGER record_event BEFORE DELETE ON main.events BEGIN
      SELECT erase_event(OLD.execution_id, OLD.seq, OLD.type, OLD.step_key, OLD.payload, OLD.created_at);
    END;
    CREATE TEMP TRIGGER record_signal BEFORE DELETE ON main.signals BEGIN
      SELECT erase_signal(OLD.execution_id, OLD.signal_key, OLD.payload);
    END;
  `);

  for (;;) {
    try {
      await purgeHistory(store, { olderThanMs });
    } catch (error) {
      const { name, message, code } = error as Error & { readonly code?: unknown };
      const warning = typeof code === 'string' ? code : name;
      // Com o banco ocupado, a limpeza para, e a próxima continua. Qualquer outro erro derruba o processo e reprova o teste.
      if (!isBusyWarning(warning)) throw error;
      journal.write({ type: 'warning', name: warning, message });
    }
    // Pausas diferentes fazem lotes de tamanhos diferentes.
    await sleep(random.between(0, maxPauseMs));
  }
});
