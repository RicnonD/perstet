import { sendSignal } from '../../src/core/signal.js';
import { openDatabase } from '../../src/store/database.js';
import { createSqliteStore } from '../../src/store/sqlite-store.js';
import { createWorker } from '../../src/worker/worker.js';
import { Journal } from './evidence.js';
import { observe } from './observe.js';
import { createPedido, SIGNAL_KEY } from './pedido.js';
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
   *
   * No envio de um sinal, `inside signal` é com a execução já de volta à fila e o sinal ainda não gravado.
   */
  readonly crashAt?: string;
  /** Em vez de rodar um worker, envia a aprovação desta execução. */
  readonly approve?: { readonly executionId: string; readonly value: number };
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
    END;
    CREATE TEMP TRIGGER crash_inside_signal BEFORE INSERT ON main.signals BEGIN
      SELECT reach('inside signal');
    END
  `);

  if (config.approve !== undefined) {
    const { executionId, value } = config.approve;
    sendSignal(store, executionId, SIGNAL_KEY, value);
    reach('after signal');
  } else {
    const observer = observe(db, store, journal, (moment, write) => reach(`${moment} ${write}`));
    const pedido = createPedido(
      (call) => {
        observer.recordEffect(call, observer.startedStep(call.executionId));
        reach(`effect ${call.stepKey}`);
      },
      (call) => journal.write({ type: 'wait', ...call, at: config.now }),
    );
    const outcome = await createWorker(observer.queue, [pedido], { leaseMs: config.leaseMs }).runOnce();
    if (outcome !== 'completed' && outcome !== 'suspended') throw new Error(`A execução terminou como "${outcome}".`);
  }
  journal.close();
  db.close();
});
