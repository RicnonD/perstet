/**
 * Uma loja atualiza o código com um pedido em andamento. O pedido antigo termina no código antigo, e o novo já nasce no
 * código novo.
 *
 * Aqui, os dois códigos ficam no mesmo arquivo e são workers diferentes que fazem o papel de cada atualização.
 *
 * Rode com `npm run example:versoes`.
 */
import { mkdirSync, rmSync } from 'node:fs';
import {
  createSqliteStore,
  createWorker,
  openDatabase,
  runExecution,
  sendSignal,
  startExecution,
  type Worker,
  workflow,
} from 'perstet';

const DATABASE = 'examples/versoes.db';

interface PedidoInput {
  readonly item: string;
}

// O código que já estava no ar. Sem versão declarada, esta é a 1.
const pedidoV1 = workflow('pedido', async ({ step, waitForSignal }, { item }: PedidoInput) => {
  await step('reservar', () => console.log(`[versão 1] reservar: ${item}`));
  await waitForSignal('aprovacao');
  await step('enviar', () => console.log(`[versão 1] enviar: ${item}`));
  return 'enviado pela versão 1';
});

// O código novo confere o estoque antes de reservar. Um passo a mais muda a sequência, então a versão também muda.
const pedido = workflow(
  'pedido',
  async ({ step, waitForSignal }, { item }: PedidoInput) => {
    await step('conferir', () => console.log(`[versão 2] conferir: ${item} em estoque`));
    await step('reservar', () => console.log(`[versão 2] reservar: ${item}`));
    await waitForSignal('aprovacao');
    await step('enviar', () => console.log(`[versão 2] enviar: ${item}`));
    return 'enviado pela versão 2';
  },
  { version: 2 },
);

/** Roda o que este worker pode pegar agora. */
async function runReady(worker: Worker): Promise<void> {
  while ((await worker.runOnce()) !== 'idle');
}

// O exemplo começa sempre de um banco vazio.
mkdirSync('examples', { recursive: true });
for (const suffix of ['', '-wal', '-shm']) rmSync(DATABASE + suffix, { force: true });

const db = openDatabase(DATABASE);
const store = createSqliteStore(db);

startExecution(store, pedidoV1, { item: 'teclado' }, { executionId: 'pedido-1' });
await runReady(createWorker(store, [pedidoV1]));

console.log('\nO código é atualizado enquanto o pedido-1 espera a aprovação. O worker novo só registra a versão 2.\n');
startExecution(store, pedido, { item: 'monitor' }, { executionId: 'pedido-2' });
for (const id of ['pedido-1', 'pedido-2']) sendSignal(store, id, 'aprovacao');
await runReady(createWorker(store, [pedido]));

console.log('\nO pedido-1 ainda está na fila: ninguém registra a versão dele. Falta incluir o código antigo no worker.\n');
await runReady(createWorker(store, [pedido, pedidoV1]));

console.log(`\npedido-1: ${await runExecution(store, pedidoV1, 'pedido-1')}`);
console.log(`pedido-2: ${await runExecution(store, pedido, 'pedido-2')}`);
db.close();

console.log(`\nPara ver quantas execuções restam em cada versão:\n\n  npm run cli -- inspect ${DATABASE}`);
