import { setTimeout as sleep } from 'node:timers/promises';
import { StoreBusyError } from '../../src/core/errors.js';
import { openDatabase } from '../../src/store/database.js';
import { createSqliteStore } from '../../src/store/sqlite-store.js';
import { createWorker } from '../../src/worker/worker.js';
import { runAsChild } from '../chaos/processes.js';
import { processUntil } from './loop.js';
import { Rendezvous, type Start } from './rendezvous.js';
import { createWorkload } from './workload.js';

export interface BenchChildConfig {
  readonly directory: string;
  readonly worker: number;
  readonly stepMs: number;
}

/** Um worker de verdade, que só começa depois que todos abriram o banco e termina sozinho no fim da janela. */
runAsChild(async ({ directory, worker, stepMs }: BenchChildConfig) => {
  const rendezvous = new Rendezvous(directory);
  const db = openDatabase(rendezvous.databasePath);
  let start: Start = { from: Infinity, until: Infinity };
  let steps = 0;
  let abandonedWhileBusy = 0;
  const latencies: number[] = [];

  const workload = createWorkload(stepMs > 0 ? () => sleep(stepMs) : undefined, (engineMs) => {
    steps++;
    const finishedAt = Date.now();
    if (finishedAt >= start.from && finishedAt < start.until) latencies.push(engineMs);
  });
  const benchWorker = createWorker(createSqliteStore(db), [workload], {
    onError(error) {
      if (!(error instanceof StoreBusyError)) throw error;
      abandonedWhileBusy++;
    },
  });

  rendezvous.announceReady(worker);
  start = await waitForStart(rendezvous);
  const { outcomes, busyErrors } = await processUntil(benchWorker, () => Date.now() >= start.until);
  db.close();
  rendezvous.writeReport({ worker, outcomes, steps, busyErrors: busyErrors + abandonedWhileBusy, latencies });
});

async function waitForStart(rendezvous: Rendezvous): Promise<Start> {
  for (;;) {
    const start = rendezvous.readStart();
    if (start !== undefined) return start;
    await sleep(5);
  }
}
