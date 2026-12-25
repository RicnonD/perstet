/**
 * Dois pedidos passam pelo mesmo workflow. Um termina. O outro tem um erro que repetir não resolve e vai para
 * dead-letter, à espera de alguém.
 *
 * Rode com `npm run example:simples`.
 */
import { mkdirSync, rmSync } from 'node:fs';
import {
  createSqliteStore,
  createWorker,
  openDatabase,
  PermanentError,
  runExecution,
  startExecution,
  workflow,
} from 'perstet';

const DATABASE = 'examples/simples.db';

interface PedidoInput {
  readonly item: string;
  readonly cep: string;
}

// Tudo o que tem efeito ou pode mudar fica dentro de um passo. O resultado de cada um é gravado e não se repete.
const pedido = workflow('pedido', async ({ step }, { item, cep }: PedidoInput) => {
  const reserva = await step('reservar', () => {
    console.log(`  reservar: ${item}`);
    return { codigo: `reserva-${item}` };
  });

  const frete = await step('calcular-frete', () => {
    console.log(`  calcular-frete: CEP ${cep}`);
    // Repetir não conserta um CEP. Uma falha de rede seria lançada como erro comum, e o worker tentaria de novo.
    if (!/^\d{8}$/.test(cep)) throw new PermanentError(`CEP inválido: "${cep}"`);
    return { valor: 18.5 };
  });

  return { reserva: reserva.codigo, frete: frete.valor };
});

// O exemplo começa sempre de um banco vazio.
mkdirSync('examples', { recursive: true });
for (const suffix of ['', '-wal', '-shm']) rmSync(DATABASE + suffix, { force: true });

const db = openDatabase(DATABASE);
const store = createSqliteStore(db);

startExecution(store, pedido, { item: 'teclado', cep: '01310100' }, { executionId: 'pedido-1' });
startExecution(store, pedido, { item: 'monitor', cep: '0131' }, { executionId: 'pedido-2' });

// Em um serviço, `worker.run(signal)` processa a fila sem parar. Aqui, basta esvaziá-la.
const worker = createWorker(store, [pedido]);
while ((await worker.runOnce()) !== 'idle');

// A execução já terminou, então isto só lê o resultado salvo: nenhum passo roda de novo.
console.log('\npedido-1 terminou:', await runExecution(store, pedido, 'pedido-1'));
db.close();

console.log(`pedido-2 foi para dead-letter. Para ver o motivo:

  npm run cli -- dlq ${DATABASE}`);
