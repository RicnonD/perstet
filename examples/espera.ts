/**
 * Dois pedidos esperam a aprovação de uma pessoa. Um recebe a resposta e segue. No outro, o prazo acaba.
 *
 * Enquanto esperam, eles ficam só no banco: nenhum worker está ocupado, e o processo poderia até ser encerrado.
 *
 * Rode com `npm run example:espera`.
 */
import { mkdirSync, rmSync } from 'node:fs';
import { setTimeout as pause } from 'node:timers/promises';
import {
  createSqliteStore,
  createWorker,
  openDatabase,
  runExecution,
  sendSignal,
  startExecution,
  workflow,
} from 'perstet';

const DATABASE = 'examples/espera.db';
// Em um caso real, seriam horas ou dias. A espera custa o mesmo.
const PRAZO_MS = 2_000;
const SEPARACAO_MS = 1_000;

interface PedidoInput {
  readonly id: string;
  readonly item: string;
}

interface Aprovacao {
  readonly por: string;
}

const pedido = workflow('pedido', async ({ step, sleep, waitForSignal }, { id, item }: PedidoInput) => {
  await step('reservar', () => console.log(`[${id}] reservar: ${item}`));

  const aprovacao = await waitForSignal<Aprovacao>('aprovacao', { timeoutMs: PRAZO_MS });
  if (!aprovacao.received) {
    await step('cancelar', () => console.log(`[${id}] cancelar: ninguém respondeu a tempo`));
    return 'cancelado';
  }

  await sleep('separacao', SEPARACAO_MS);
  await step('enviar', () => console.log(`[${id}] enviar: ${item}, aprovado por ${aprovacao.value.por}`));
  return 'enviado';
});

// O exemplo começa sempre de um banco vazio.
mkdirSync('examples', { recursive: true });
for (const suffix of ['', '-wal', '-shm']) rmSync(DATABASE + suffix, { force: true });

const db = openDatabase(DATABASE);
const store = createSqliteStore(db);
const worker = createWorker(store, [pedido]);

/** Roda o que está pronto. Uma execução que espera não está pronta, então isto não fica parado por ela. */
async function runReady(): Promise<void> {
  while ((await worker.runOnce()) !== 'idle');
}

startExecution(store, pedido, { id: 'pedido-1', item: 'teclado' }, { executionId: 'pedido-1' });
startExecution(store, pedido, { id: 'pedido-2', item: 'monitor' }, { executionId: 'pedido-2' });
await runReady();

console.log('\nOs dois esperam a aprovação. Só o pedido-1 recebe a resposta.\n');
sendSignal(store, 'pedido-1', 'aprovacao', { por: 'Ana' } satisfies Aprovacao);
await runReady();

// Em um serviço, `worker.run(signal)` faria isto sozinho. Aqui, basta voltar depois do prazo.
await pause(PRAZO_MS + 100);
await runReady();

console.log();
for (const id of ['pedido-1', 'pedido-2']) console.log(`${id}: ${await runExecution(store, pedido, id)}`);
db.close();

console.log(`\nPara ver a linha do tempo:\n\n  npm run cli -- inspect ${DATABASE} pedido-1`);
