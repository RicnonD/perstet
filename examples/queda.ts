/**
 * Um worker morre com `SIGKILL` no pior momento: depois de cobrar e antes de gravar que cobrou. Outro retoma.
 *
 * - `reservar` já estava concluído e não roda de novo.
 * - `cobrar` foi interrompido e roda de novo, com a mesma chave de idempotência. O gateway reconhece a chave e devolve
 *   o recibo da primeira vez, em vez de cobrar outra.
 *
 * Rode com `npm run example:queda`.
 */
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync, writeSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { createSqliteStore, createWorker, openDatabase, startExecution, type Workflow, workflow } from 'perstet';

const DATABASE = 'examples/queda.db';
const GATEWAY = 'examples/queda-gateway.json';
/** Outro worker só assume depois deste prazo sem notícias do primeiro. O padrão é 30 s. */
const LEASE_MS = 1_000;

interface PedidoInput {
  readonly item: string;
  readonly valor: number;
}

// O programa principal cria o pedido e roda este mesmo arquivo como worker 1 e, depois, como worker 2.
const workerName = process.argv[2];
if (workerName === undefined) await main();
else await runWorker(workerName);

async function main(): Promise<void> {
  mkdirSync('examples', { recursive: true });
  for (const file of [DATABASE, `${DATABASE}-wal`, `${DATABASE}-shm`, GATEWAY]) rmSync(file, { force: true });

  const db = openDatabase(DATABASE);
  startExecution(createSqliteStore(db), createPedido('principal'), { item: 'teclado', valor: 250 }, {
    executionId: 'pedido-1',
  });
  db.close();

  await startWorker('1');
  print('\nO worker 1 morreu. O banco sabe que "cobrar" começou, mas não que terminou.\n');
  const exitCode = await startWorker('2');
  if (exitCode !== 0) throw new Error(`O worker 2 terminou com o código ${exitCode}.`);

  print(`\nCobranças feitas pelo gateway: ${Object.keys(readCharges()).length}.`);
  print(`Para ver a linha do tempo:\n\n  npm run cli -- inspect ${DATABASE} pedido-1`);
}

async function startWorker(name: string): Promise<number | null> {
  const child = spawn(process.execPath, [import.meta.filename, name], { stdio: 'inherit' });
  const [exitCode] = (await once(child, 'exit')) as [number | null];
  return exitCode;
}

async function runWorker(name: string): Promise<void> {
  const db = openDatabase(DATABASE);
  const worker = createWorker(createSqliteStore(db), [createPedido(name)], { leaseMs: LEASE_MS });

  let outcome = await worker.runOnce();
  if (outcome === 'idle') print(`[worker ${name}] a execução ainda é do worker 1; esperando o lease dele vencer`);
  while (outcome === 'idle') {
    await sleep(100);
    outcome = await worker.runOnce();
  }
  print(`[worker ${name}] execução: ${outcome}`);
  db.close();
}

function createPedido(name: string): Workflow<PedidoInput, { recibo: string; envio: string }> {
  const log = (message: string) => print(`[worker ${name}] ${message}`);

  return workflow('pedido', async ({ step }, { item, valor }: PedidoInput) => {
    await step('reservar', () => {
      log(`reservar: ${item} separado`);
      return `reserva-${item}`;
    });

    const recibo = await step('cobrar', ({ idempotencyKey }) => {
      const charge = chargeOnce(idempotencyKey, valor);
      const result = charge.repeated ? 'já paga, mesmo recibo' : `R$ ${valor} cobrados`;
      log(`cobrar: chave ${idempotencyKey.slice(0, 12)}, ${result}`);
      if (name === '1') process.kill(process.pid, 'SIGKILL');
      return charge.recibo;
    });

    const envio = await step('enviar', () => {
      log(`enviar: ${item} a caminho`);
      return `envio-${item}`;
    });
    return { recibo, envio };
  });
}

/** Faz o papel do serviço de pagamento: fica fora do motor e lembra as chaves que já recebeu. */
function chargeOnce(idempotencyKey: string, valor: number): { recibo: string; repeated: boolean } {
  const charges = readCharges();
  const known = charges[idempotencyKey];
  if (known !== undefined) return { recibo: known, repeated: true };

  const recibo = `recibo-${Object.keys(charges).length + 1}`;
  writeFileSync(GATEWAY, JSON.stringify({ ...charges, [idempotencyKey]: recibo }));
  return { recibo, repeated: false };
}

function readCharges(): Record<string, string> {
  return existsSync(GATEWAY) ? (JSON.parse(readFileSync(GATEWAY, 'utf8')) as Record<string, string>) : {};
}

/** Escrita síncrona: `console.log` pode se perder se o processo morrer logo em seguida. */
function print(message: string): void {
  writeSync(1, `${message}\n`);
}
