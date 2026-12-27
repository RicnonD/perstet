# Perstet

[![CI](https://github.com/RicnonD/perstet/actions/workflows/ci.yml/badge.svg)](https://github.com/RicnonD/perstet/actions/workflows/ci.yml)

**English** · [Português](README.pt-BR.md)

Perstet is a small durable execution engine for TypeScript, built on SQLite. You write a workflow as an ordinary async
function. If the process crashes halfway through, another worker picks the workflow up where it stopped, without repeating
the steps that had already finished.

It is meant for Node.js programs that run on one machine and must not lose their place: processing orders, waiting days for
an approval, calling a chain of APIs. There is no server, external queue or container to run.

```ts
const order = workflow('order', async ({ step }, { item, amount }: OrderInput) => {
  await step('reserve', () => inventory.reserve(item));
  const receipt = await step('charge', ({ idempotencyKey }) => payments.charge(amount, idempotencyKey));
  await step('ship', () => shipping.schedule(item));
  return receipt;
});
```

If the process dies after `charge` is recorded, the next worker goes straight to `ship`. If it dies in the middle of
`charge`, that step runs again with the same idempotency key, so the payment provider can recognize the repeat.

> **Before you start.** The project is written in Portuguese: code comments, example code, CLI output, error messages and
> design documents. This page explains the output it shows. Perstet is a personal project at version 0.1.0 and is not
> published on npm, so you run it from a copy of this repository.

## The problem

An order goes through three systems: reserve the item, charge the customer, schedule the delivery. If the process dies right
after the charge, what should it do when it comes back? Starting over may charge twice. Giving up leaves a paid order that
never ships.

The usual fix is to scatter status columns, scheduled jobs and retries across the code. A durable execution engine solves it
in one place: it records each finished step in a history and, after a crash, runs the workflow again using what was already
done.

## See it survive a crash

In `npm run example:queda` (*queda* means crash), a worker kills itself with `SIGKILL` at the worst possible moment: after
charging the customer and before recording that it did.

```text
[worker 1] reservar: teclado separado
[worker 1] cobrar: chave 728ff01b3d10, R$ 250 cobrados

O worker 1 morreu. O banco sabe que "cobrar" começou, mas não que terminou.

[worker 2] a execução ainda é do worker 1; esperando o lease dele vencer
[worker 2] cobrar: chave 728ff01b3d10, já paga, mesmo recibo
[worker 2] enviar: teclado a caminho
[worker 2] execução: completed

Cobranças feitas pelo gateway: 1.
```

In English: worker 1 reserves a keyboard, charges R$ 250 and dies. Worker 2 waits for worker 1's lease to expire, charges
with the same key, is told it was already paid, and ships. The gateway charged once.

- **`reservar` (reserve) had finished and did not run again.**
- **`cobrar` (charge) was interrupted and ran again, with the same key.** The engine cannot know whether the charge went
  through. What prevents the double charge is the gateway, which recognizes the key.

The history tells the story:

```text
> npm run cli -- inspect examples/queda.db pedido-1

Linha do tempo (UTC)

   1  2026-12-25 18:24:53.412  WORKFLOW_STARTED
   2  2026-12-25 18:24:53.536  ATTEMPT_STARTED     tentativa 1, lease 1
   3  2026-12-25 18:24:53.537  STEP_STARTED        reservar
   4  2026-12-25 18:24:53.540  STEP_COMPLETED      reservar → "reserva-teclado"
   5  2026-12-25 18:24:53.541  STEP_STARTED        cobrar
   6  2026-12-25 18:24:54.562  ATTEMPT_FAILED      tentativa 1, LeaseExpiredError: O worker parou de renovar o lease antes de terminar.
   7  2026-12-25 18:24:54.562  ATTEMPT_STARTED     tentativa 2, lease 2
   8  2026-12-25 18:24:54.565  STEP_STARTED        cobrar (2ª vez)
   9  2026-12-25 18:24:54.567  STEP_COMPLETED      cobrar → "recibo-1"
  10  2026-12-25 18:24:54.567  STEP_STARTED        enviar
  11  2026-12-25 18:24:54.568  STEP_COMPLETED      enviar → "envio-teclado"
  12  2026-12-25 18:24:54.570  WORKFLOW_COMPLETED  {"recibo":"recibo-1","envio":"envio-teclado"}
```

This is a timeline (*linha do tempo*) of two attempts (*tentativas*). The first failed because the worker stopped renewing
its lease, and `cobrar` then started for the second time (*2ª vez*). The header of this output and the end of the previous one
were left out.

## Try it

All you need is Node.js 22.12 or newer. In the project folder:

```sh
npm ci
npm run example:queda
```

The second example finishes one order and sends another to the dead-letter state, because of an error that retrying cannot
fix. The database it leaves behind is a good place to try the CLI:

```sh
npm run example:simples
npm run cli -- inspect examples/simples.db
npm run cli -- dlq examples/simples.db
npm run cli -- inspect examples/simples.db pedido-2
npm run cli -- replay examples/simples.db pedido-2
```

In the third, two orders wait for a person's approval. One gets an answer, and the other runs out of time.

```sh
npm run example:espera
npm run cli -- inspect examples/espera.db pedido-1
```

In the fourth, the code changes while an order is in progress. The old order finishes on the old code, and the new one starts
on the new code.

```sh
npm run example:versoes
npm run cli -- inspect examples/versoes.db
```

These commands already compile the project. To compile it and nothing else, use `npm run build`.

**Use `npm run cli`, not `npx perstet`.** The package is not published on npm. `npm run` only runs the code in this folder,
while `npx` could download and execute someone else's package with the same name.

## When to use it, and when not to

Perstet does a small part of what the established tools do.

| | What it needs | Choose it when |
|---|---|---|
| **Perstet** | A library and one SQLite file | Everything runs on one machine, and you don't want to operate another service |
| [Temporal](https://docs.temporal.io/) | A service backed by Cassandra, MySQL or PostgreSQL, self-hosted or bought as Temporal Cloud. SQLite is [for development and testing only](https://docs.temporal.io/temporal-service/persistence) | You have several machines or several languages, and the business depends on the system |
| [Inngest](https://www.inngest.com/docs) | A hosted platform or [a server of your own](https://www.inngest.com/docs/self-hosting), which uses SQLite by default on a single node and PostgreSQL to go beyond that | Functions are triggered by events or run on serverless, and you want steps in parallel |
| [BullMQ](https://docs.bullmq.io/), a job queue | Redis, or [PostgreSQL](https://docs.bullmq.io/guide/postgresql) | You have many short, independent jobs. To keep a job from starting over, your own code [saves which step it reached](https://docs.bullmq.io/patterns/process-step-jobs) |

Don't use Perstet if you need more than one machine, parallel steps within a workflow, a dashboard, or a product with
support. The [limits](#limits) are listed below.

What this table says about the other tools was checked against their official documentation in December 2026.

## Usage

```ts
import { createSqliteStore, createWorker, openDatabase, startExecution, workflow } from 'perstet';
import { inventory, payments, shipping } from './services.js';

interface OrderInput {
  readonly item: string;
  readonly amount: number;
}

const order = workflow('order', async ({ step }, { item, amount }: OrderInput) => {
  await step('reserve', () => inventory.reserve(item));
  const receipt = await step('charge', ({ idempotencyKey }) => payments.charge(amount, idempotencyKey));
  await step('ship', () => shipping.schedule(item));
  return receipt;
});

const db = openDatabase('shop.db');
const store = createSqliteStore(db);

// Choosing the ID yourself makes it impossible to create the same order twice.
startExecution(store, order, { item: 'keyboard', amount: 250 }, { executionId: 'order-1042' });

const stop = new AbortController();
process.once('SIGINT', () => stop.abort());
await createWorker(store, [order]).run(stop.signal);
db.close();
```

Importing from `'perstet'` works in files inside this folder, such as the ones in `examples/`, once the project is built.

There are four rules for writing a workflow:

- **Every effect goes inside a step.** Code outside the steps runs again each time the workflow resumes, so clocks, random
  numbers, network and disk access belong inside too.
- **Steps run one at a time,** each with a unique key, and whatever they return must fit in JSON.
- **Return expected failures instead of throwing them.** A thrown error ends the attempt, even inside a `try/catch`, and the
  worker tries again later. For an error that retrying cannot fix, throw `PermanentError`.
- **Open and close each resource within the same step.** When a workflow stops at a wait, none of its `catch` or `finally`
  blocks run. A file or connection opened outside the step would stay open.

### Waiting

A workflow can wait for some time to pass or for an answer from outside, for seconds or for months:

```ts
const order = workflow('order', async ({ step, sleep, waitForSignal }, { item }: OrderInput) => {
  await step('request-approval', () => messages.requestApproval(item));

  const approval = await waitForSignal<{ by: string }>('approval', { timeoutMs: 3 * 24 * 60 * 60 * 1000 });
  if (!approval.received) return 'cancelled'; // Time ran out with no answer.

  await sleep('packing', 60 * 60 * 1000);
  await step('ship', () => shipping.schedule(item, approval.value.by));
  return 'shipped';
});

// In another process, when the answer arrives:
sendSignal(store, 'order-1042', 'approval', { by: 'Ana' });
```

- **A waiting execution exists only in the database.** It takes up no worker, uses up no attempts and does not depend on any
  process being alive.
- **The wake-up time is recorded once.** It does not start over after a crash, and it does not change if the code does.
- **A signal can arrive before the wait.** It is stored and delivered when the workflow gets there.
- **The first signal for each key wins.** Sending it again is safe: `sendSignal` returns `'duplicate'` and changes nothing.
- **After the timeout or the end of the execution,** `sendSignal` throws `SignalTooLateError` and records nothing.
- **To signal another execution, call `sendSignal` inside a step,** like any other effect.
- **Waits follow the same rules as steps:** one at a time, always with `await`, and with a key that no other step or wait in
  the execution uses.
- **The signal's value comes from outside.** The engine guarantees that it is JSON, but not that it has the shape you expect.
  Check it before using it.

### Versions

An execution finishes on the version of the code it started on. To change the steps of a workflow that has executions in
progress, declare a new version and keep the old one registered in the worker:

```ts
// The code that was already running. With no version declared, it is version 1.
const orderV1 = workflow('order', async ({ step }, { item }: OrderInput) => {
  await step('reserve', () => inventory.reserve(item));
  await step('ship', () => shipping.schedule(item));
});

const order = workflow(
  'order',
  async ({ step }, { item }: OrderInput) => {
    await step('check', () => inventory.check(item));
    await step('reserve', () => inventory.reserve(item));
    await step('ship', () => shipping.schedule(item));
  },
  { version: 2 },
);

createWorker(store, [order, orderV1]);
```

| Change | New version? |
|---|---|
| Adding, removing, renaming or reordering a step or a wait, or turning one into the other | Yes |
| Changing a condition that decides which steps run | Yes |
| Changing the shape of the input or of what a step returns | Yes. Executions in progress have the old shape recorded |
| Fixing what a step does internally, with the same result shape | No |
| Changing how long a wait lasts | No. Executions already waiting keep the recorded time |

- **To repair an execution in `DEAD_LETTER`, fix the step in the version it started on** and use `replay`. A new version does
  not reach it.
- **Update the workers first, with both versions, and then whatever creates executions.** Nothing is lost in the opposite
  order: the new executions wait in the queue.
- **A worker never picks up a version it has not registered.** Those executions stay in the queue, using up no attempts, until
  a worker that knows the version shows up.
- **Delete the old version once `inspect` shows none of its executions** queued, running, waiting or in `DEAD_LETTER`.
- **The engine does not catch every oversight.** If the sequence of steps changes and the version does not, the execution goes
  to `DEAD_LETTER`. If only the shape of a result changes, the engine has no way to know.

### Cleaning up the history

The database keeps the input, the steps and the result of everything that has run. `purgeHistory` erases those of the
executions that finished longer ago than the limit you give:

```ts
import { purgeHistory } from 'perstet';

const { purged } = await purgeHistory(store, { olderThanMs: 30 * 24 * 60 * 60 * 1_000 });
```

- **The input, the steps, the result and the signals are gone for good.** To keep a copy, stop the workers and copy the
  database file first.
- **The ID stays.** Creating another execution with it is still refused, so a repeated order is not charged again.
- **Only completed executions are cleaned up,** and the age counts from when each one finished. Anything queued, running,
  waiting or in `DEAD_LETTER` is never touched.
- **Nothing is automatic.** Call it whenever you want, with workers running or not. If the cleanup is interrupted, no execution
  is left halfway, and the next call erases the rest.
- **Choose a limit longer than the time in which someone may still ask for the result or repeat a signal.** After the cleanup,
  `runExecution` throws `HistoryPurgedError`, and `sendSignal` throws `SignalTooLateError` where it used to answer
  `'duplicate'`.

## CLI

| Command | What it does |
|---|---|
| `npm run cli -- inspect <database>` | Lists the executions, what each one needs to move forward, and a summary per version |
| `npm run cli -- inspect <database> <execution>` | Shows the timeline of one execution |
| `npm run cli -- dlq <database>` | Lists the executions in `DEAD_LETTER` and why they are there |
| `npm run cli -- replay <database> <execution>` | Puts an execution in `DEAD_LETTER` back in the queue |
| `npm run cli -- signal <database> <execution> <key> [json]` | Sends a signal to an execution, with or without a value |
| `npm run cli -- purge <database> <days> [--confirm]` | Counts the executions completed more than `<days>` days ago. With `--confirm`, erases their history |
| `npm run cli -- help` | Shows the help |

`inspect` and `dlq` open the database read-only and can be used while workers are running. Long texts are cut short. When
inspecting one execution, `--full` shows everything, including error stacks, which may reveal paths on your machine.

In PowerShell, put quotes around the `--` when you use `--full` or `--confirm`. Without them, PowerShell drops the `--`, and
the option never reaches the CLI:

```sh
npm run cli '--' inspect examples/simples.db pedido-2 --full
```

`inspect` warns you when executions have been ready for 1 minute or more and none of the same version is running:

```text
WORKFLOW  VERSÃO  NA FILA  EM ANDAMENTO  À ESPERA  DEAD_LETTER  COMPLETED  NA FILA DESDE (UTC)
pedido    1       1        0             0         0            0          2026-12-25 20:17:06.091
pedido    2       0        0             1         0            0          -

2 execuções: 2 PENDING.

Atenção: há execuções prontas há 1 minuto ou mais, e nenhuma da mesma versão está em andamento.
  pedido, versão 1: 1 na fila, a mais antiga desde 2026-12-25 20:17:06.091
Um worker livre pegaria cada uma em cerca de 1 segundo. Confira se há algum rodando e se ele registra essas versões.
```

The columns count the executions of each version that are queued, running, waiting, dead-lettered and completed. The warning
says that one execution of version 1 is stuck in the queue, and asks you to check that a worker is running and registers that
version. The list of executions, which comes first, was left out.

It is a hint, because the database does not know which workers are up. They may also be busy with other executions.

`replay` only accepts an execution in `DEAD_LETTER`. One that is completed, queued or running is refused, and nothing changes.

The value of a `signal` is JSON in single quotes:

```sh
npm run cli -- signal shop.db order-1042 approval '{"by":"Ana"}'
```

Windows PowerShell 5.1 drops the inner quotes. There, write `'{\"by\":\"Ana\"}'`. In PowerShell 7, the command above works as
is. A repeated or late signal is not recorded, and the command says so and exits with code 1.

`purge` only erases with `--confirm`. Without it, it tells you how many executions would be cleaned up and changes nothing. If
PowerShell drops the `--`, that is what happens:

```sh
npm run cli -- purge shop.db 30
npm run cli '--' purge shop.db 30 --confirm
```

Cleaned-up executions leave the list in `inspect`, which says how many there are. Given the ID, `inspect` shows when the history
was erased.

The exit code is 0 when the command succeeds, 1 when the request fails and 2 when the command is written incorrectly.

## Guarantees

| Situation | What happens |
|---|---|
| Finished step | Never runs again. The resumed workflow uses the recorded result. |
| Interrupted step | May run again, always with the same idempotency key. |
| A worker dies | Its lease expires, within 30 s by default, and another worker takes over. |
| A worker freezes and comes back after losing its lease | The database rejects its writes. |
| Temporary failure | It is retried with growing delays, for up to 10 attempts in a row that neither finish a step nor reach a wait. |
| Waiting for time or for a signal | Never ends early, even with crashes, and takes up no worker. |
| Accepted signal | It is delivered to the wait with its key exactly once, even if the worker crashes or only comes back after the timeout. |
| Permanent error, or no attempts left | The execution goes to `DEAD_LETTER` and waits for a manual replay. |
| The code changed, with a new version declared | Each execution finishes on the version it started on. |
| No worker knows the execution's version | It waits in the queue, using up no attempts. |
| The code changed the order or the names of steps or waits, with no new version | The execution goes to `DEAD_LETTER`, without mixing up results. |
| The history was erased by a cleanup | The execution never runs again, and the ID stays taken. The database itself enforces it. |

## Limits

**The engine does not promise exactly-once execution.** Between the external effect and the write that records it, there is a
window that no engine can close on its own. That is why the external system has to recognize the idempotency key.

What has not been proven yet:

- **The chaos test runs for a short time.** It has run on Windows 11, where the project is developed, and on Linux and macOS, on
  GitHub Actions machines, for 60 s on each change. A rare defect may need more time to show up.
- **Power loss is not tested.** To withstand it, the database uses `synchronous = FULL` and, for macOS, `fullfsync`. But the
  chaos test only kills processes.
- **The chaos test shows what happened in one run.** It does not prove that there are no defects.

What is part of the design:

- **Each worker runs one execution at a time,** and each execution has one owner at a time. More parallelism takes more
  workers.
- **Declaring versions is up to whoever writes the workflow,** and the old code has to stay in the project while it still has
  executions.
- **When you update the library itself, stop the workers of the previous one first.** If one keeps running, the database
  protects the history, but the worker may stop picking up work or repeat an error every second until someone stops it.
- **A wait may end a little late.** By default, an idle worker checks the queue every second, and a busy one finishes what it
  is doing first. Time comes from the system clock, so setting it forward shortens the wait.
- **Anyone who can write to the database can send signals.** There is no authentication.
- **Everything runs on one machine.** SQLite accepts one write at a time and does not work on a network drive in this mode.
- **The history grows until you ask for a cleanup,** and the cleanup does not shrink the file: later writes reuse the free
  space. Each cleaned-up execution leaves a small row behind, which holds the ID.
- **Inputs, results and error messages are stored in the database as they are.** Don't put secrets in them: the cleanup is not a
  secure erase, and parts of what it erased may stay readable in the file for a while.

## Performance

Writing to disk is the limit. A step makes two writes, and each one returns only after it reaches the disk. Measured on **a
single machine**, with Windows, Node.js 22.14 and 12 logical cores:

| | 1 worker | 8 workers |
|---|---|---|
| Empty steps: only the cost of the engine | 576 steps/s (498 to 604) | 595 steps/s (530 to 656) |
| Steps that wait 20 ms | 45.0 steps/s (43.8 to 45.0) | 315 steps/s (313 to 323) |

Each value is the median of five repetitions, with the lowest and the highest in parentheses.

- **The engine adds 1.12 ms to an empty step,** at the median with 1 worker. One step in a hundred takes more than 3.57 ms.
- **With empty steps, more workers don't help.** The difference in the table is within the variation. With steps that wait, 8
  workers did 7 times the work of one.
- **The numbers depend on the disk.** On the same machine, in four runs where the report flagged the disk as unstable,
  1 worker with empty steps did 141 to 458 steps/s.

`npm run bench` measures yours. The method, every run and what the measurement does not prove are in
[docs/benchmark.md](docs/benchmark.md), in Portuguese.

## Architecture

| Part | Responsibility |
|---|---|
| `src/core/` | Workflows, steps and replay. Knows nothing about the database, the queue or the CLI. |
| `src/worker/` | Queue, leases, retries and dead-letter. Depends only on the core. |
| `src/store/` | SQLite: writing and querying. The only place that knows the driver. |
| `src/cli/` | Formats the queries. Reaches the database through `src/store/`. |

The only production dependency is `better-sqlite3`. The decisions, along with the alternatives that were rejected, are in the
architecture decision records, in Portuguese:

- [0001: Local SQLite with an append-only event log](docs/adr/0001-sqlite-append-only-event-log.md)
- [0002: Deterministic replay model](docs/adr/0002-deterministic-replay-model.md)
- [0003: Workers with leases, retries and dead-letter](docs/adr/0003-lease-based-worker-and-retries.md)
- [0004: Step execution contract](docs/adr/0004-step-execution-contract.md)
- [0005: Lease, retry and dead-letter policy](docs/adr/0005-worker-lease-and-retry-policy.md)
- [0006: Crash and chaos tests with real processes](docs/adr/0006-crash-and-chaos-testing.md)
- [0007: CLI, reading without changing the database, and build](docs/adr/0007-cli-read-only-access-and-build.md)
- [0008: Durable waits for time and signals](docs/adr/0008-durable-waits.md)
- [0009: Workflow versioning](docs/adr/0009-workflow-versioning.md)
- [0010: History cleanup](docs/adr/0010-history-purge.md)

## Chaos test

`npm run test:chaos` runs five workers in their own processes, kills one of them every few moments and freezes others for
longer than the lease. Every order also goes through two waits, and the test sends signals before, during and after the right
time. Halfway through, the code is updated: some workers learn the new version, and some only know the old one.

Meanwhile, two processes erase the history of whatever finished more than 1.5 s ago. They are killed too, even in the middle of a
transaction, and they write down what they are about to erase outside the database. At the end, the test joins those notes with
the history in the database and compares everything with an external record of the effects.

These are some of the counts from a real 60 s run, with seed 2026 and a 600 ms lease:

| What happened | Count |
|---|---|
| Executions completed | 1297 of 1297 |
| Steps completed | 3891 |
| Steps whose effect was repeated | 230 |
| Workers killed with `SIGKILL` | 132 |
| Leases expired, by crash or freeze | 231 |
| Live workers blocked after losing their lease | 99 |
| Waits interrupted by a crash or freeze | 95 |
| Executions completed on the new version | 431 |
| Executions that went through workers with different versions | 597 |
| Executions whose history was erased | 1279 |
| Cleanups killed with `SIGKILL` | 95 |
| Cleanups killed in the middle of a transaction | 63 |
| Calls made to an execution that was already cleaned up | 409 |

In that run, the test found no violation of the rules it checks. Among them: a finished step never runs again, a repeated step
always uses the same idempotency key, no two attempts overlap, no wait ends early, every accepted signal reaches its workflow
exactly once, every execution finishes on the version it started on, with the right result, and a cleanup erases a whole history
or nothing.

The report is printed in Portuguese and ends with `Resultado: aprovado` when the run passes. The
[Portuguese README](README.pt-BR.md#teste-de-caos) shows most of it.

The arguments are optional: `npm run test:chaos 2026 60` repeats the same random choices for 60 seconds. The order in which the
processes run changes every time, so the numbers do too.

## Development

```sh
npm test
npm run typecheck
npm run test:chaos
```

`npm test` includes tests that kill a process at 20 exact points, including the middle of a transaction. For every
pull request, GitHub Actions runs the tests, the type check and 60 s of the chaos test on Linux and macOS.

## License

[MIT](LICENSE)
