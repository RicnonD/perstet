import { once } from 'node:events';
import { createRequire } from 'node:module';
import { Worker } from 'node:worker_threads';

const WORKER_SOURCE = `
  const { parentPort, workerData } = require('node:worker_threads');
  const db = new (require(workerData.driverPath))(workerData.file);
  db.exec('BEGIN IMMEDIATE');
  parentPort.postMessage('locked');
  Atomics.wait(workerData.signal, 0, 0);
  db.exec('COMMIT');
  db.close();
`;

export interface LockHolder {
  /** Pede a liberação do lock. Funciona mesmo com a thread do teste bloqueada, como em `openDatabase`. */
  release(): void;
  /** Libera o lock e espera a conexão fechar. */
  stop(): Promise<void>;
}

/** Reserva a escrita de `file` em outra thread, com outra conexão, até `release` ser chamado. */
export async function holdWriteLock(file: string): Promise<LockHolder> {
  const signal = new Int32Array(new SharedArrayBuffer(4));
  const driverPath = createRequire(import.meta.url).resolve('better-sqlite3');
  const worker = new Worker(WORKER_SOURCE, { eval: true, workerData: { driverPath, file, signal } });
  const exited = once(worker, 'exit');
  await once(worker, 'message');

  const release = () => {
    Atomics.store(signal, 0, 1);
    Atomics.notify(signal, 0);
  };
  return {
    release,
    async stop() {
      release();
      await exited;
    },
  };
}
