import { openDatabase } from '../../src/store/database.js';
import { createSqliteStore } from '../../src/store/sqlite-store.js';
import { createWorker } from '../../src/worker/worker.js';
import { Journal } from './evidence.js';
import { observe } from './observe.js';
import { createPedido } from './pedido.js';
import { runAsChild } from './processes.js';

export interface CrashChildConfig {
  readonly databasePath: string;
  readonly journalPath: string;
  readonly leaseMs: number;
  /** O relógio do armazenamento fica parado neste instante. */
  readonly now: number;
  /**
   * Onde o processo se mata: `before` ou `after`, seguido do evento, por exemplo `after STEP_COMPLETED cobrar`.
   * `inside` é dentro da transação, com o evento gravado e a fila ainda não. `effect cobrar` é logo depois do efeito.
   */
  readonly crashAt?: string;
}

runAsChild(async (config: CrashChildConfig) => {
  const db = openDatabase(config.databasePath);
  const journal = new Journal(config.journalPath);

  const reach = (point: string): void => {
    if (point !== config.crashAt) return;
    journal.write({ type: 'crash', point });
    process.kill(process.pid, 'SIGKILL');
    throw new Error(`O processo sobreviveu ao SIGKILL em "${point}".`);
  };

  const store = createSqliteStore(db, { now: () => config.now });
  // Um trigger TEMP só existe nesta conexão. O motor grava o evento e, na mesma transação, atualiza a fila: morrer
  // entre os dois comandos mostra se um pode ficar gravado sem o outro.
  db.function('reach', reach);
  db.exec(`
    CREATE TEMP TRIGGER crash_inside_transaction BEFORE UPDATE ON main.executions BEGIN
      SELECT reach((
        SELECT concat_ws(' ', 'inside', type, step_key) FROM events WHERE execution_id = NEW.id ORDER BY seq DESC LIMIT 1
      ));
    END
  `);

  const observer = observe(db, store, journal, (moment, event) => {
    reach([moment, event.type, ...('stepKey' in event ? [event.stepKey] : [])].join(' '));
  });
  const pedido = createPedido((call) => {
    observer.recordEffect(call, observer.startedStep(call.executionId));
    reach(`effect ${call.stepKey}`);
  });

  const outcome = await createWorker(observer.queue, [pedido], { leaseMs: config.leaseMs }).runOnce();
  if (outcome !== 'completed') throw new Error(`A execução terminou como "${outcome}".`);
  journal.close();
  db.close();
});
