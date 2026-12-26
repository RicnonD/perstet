import { createHash, randomUUID } from 'node:crypto';
import { setImmediate as nextTurn } from 'node:timers/promises';
import {
  ConcurrentStepError,
  DuplicateStepKeyError,
  ExecutionNotFoundError,
  ExecutionSuspendedError,
  HistoryPurgedError,
  NonDeterminismError,
  type OperationKind,
  PermanentError,
  WorkflowMismatchError,
} from './errors.js';
import { deserialize, type Payload, serialize } from './serialization.js';
import type { ExecutionEvent, ExecutionStore } from './store.js';
import { deadlineAfter, type Wait } from './wait.js';
import type {
  SignalResult,
  SleepFunction,
  StepContext,
  StepFunction,
  WaitForSignalFunction,
  Workflow,
} from './workflow.js';

export interface StartExecutionOptions {
  /** Padrão: um UUID. Um ID próprio, como o número do pedido, impede criar a mesma execução duas vezes. */
  readonly executionId?: string;
}

/**
 * Registra uma nova execução e devolve seu ID. Nenhum código do workflow roda até {@link runExecution}.
 *
 * A execução fica presa à versão de `workflow`: só um worker que a conheça vai rodá-la.
 *
 * @throws {ExecutionAlreadyExistsError} se o `executionId` informado já foi usado.
 * @throws {SerializationError} se a entrada não é representável em JSON.
 */
export function startExecution<Input, Output>(
  store: ExecutionStore,
  workflow: Workflow<Input, Output>,
  input: Input,
  options: StartExecutionOptions = {},
): string {
  const id = options.executionId ?? randomUUID();
  store.createExecution({
    id,
    workflowName: workflow.name,
    workflowVersion: workflow.version,
    input: serialize(input, `entrada do workflow "${workflow.name}"`),
  });
  return id;
}

/**
 * Executa ou retoma uma execução até o fim e devolve seu resultado. Se ela já terminou, devolve o
 * resultado salvo.
 *
 * Se a rodada falhar, por erro de um passo ou do workflow, o erro é propagado e a execução pode ser
 * retomada com uma nova chamada.
 *
 * @throws {ExecutionSuspendedError} se a execução chegou a uma espera que ainda não terminou. Chame de novo depois do
 * prazo ou do sinal, ou deixe um worker cuidar disso.
 * @throws {WorkflowMismatchError} se a execução é de outro workflow ou de outra versão, mesmo que já tenha terminado: o
 * resultado pode ter outro formato.
 * @throws {HistoryPurgedError} se a execução terminou e o histórico dela já foi apagado por `purgeHistory`.
 */
export async function runExecution<Input, Output>(
  store: ExecutionStore,
  workflow: Workflow<Input, Output>,
  executionId: string,
): Promise<Output> {
  const history = store.loadExecution(executionId);
  if (history === undefined) throw new ExecutionNotFoundError(executionId);
  const { workflowName, workflowVersion, purgedAt } = history;
  if (workflowName !== workflow.name || workflowVersion !== workflow.version) {
    throw new WorkflowMismatchError(executionId, workflowName, workflow.name, workflowVersion, workflow.version);
  }
  if (purgedAt !== null) throw new HistoryPurgedError(executionId, purgedAt);

  const last = history.events.at(-1);
  if (last?.type === 'WORKFLOW_COMPLETED') return deserialize(last.payload) as Output;

  return new Run(store, executionId, history.events).execute(workflow);
}

/** Um passo ou uma espera, como está no histórico. */
interface RecordedOperation {
  readonly kind: OperationKind;
  readonly key: string;
  /** Só nas esperas. */
  readonly wait?: Wait;
  /** Ausente se não terminou. Não basta olhar o payload: ele é `null` quando `fn` não retorna nada. */
  readonly completion?: { readonly payload: Payload };
}

/** Uma rodada: percorre o workflow desde o início, reaproveitando os passos e as esperas concluídos no histórico. */
class Run {
  readonly #store: ExecutionStore;
  readonly #executionId: string;
  readonly #input: Payload;
  readonly #recorded: readonly RecordedOperation[];
  readonly #usedKeys = new Set<string>();
  #nextSeq: number;
  /** Passo ou espera em andamento. Depois de uma suspensão, continua preenchida e barra o que ainda tentar rodar. */
  #keyInProgress: string | undefined;
  /** Resolve, sem nunca rejeitar, quando o passo ou a espera mais recente termina. */
  #lastSettled: Promise<unknown> = Promise.resolve();
  #workflowReturned = false;
  /** Primeira falha da rodada. Fica guardada porque o workflow pode capturar o erro e tentar seguir. */
  #failure: { readonly error: unknown } | undefined;
  #suspend: (error: ExecutionSuspendedError) => void = () => {};
  /** Rejeita quando a rodada é suspensa. */
  readonly #suspension = new Promise<never>((_resolve, reject) => {
    this.#suspend = reject;
  });

  constructor(store: ExecutionStore, executionId: string, events: readonly ExecutionEvent[]) {
    this.#store = store;
    this.#executionId = executionId;
    this.#input = events[0]?.type === 'WORKFLOW_STARTED' ? events[0].payload : null;
    this.#recorded = readRecordedOperations(events);
    this.#nextSeq = events.length + 1;
  }

  /**
   * Na suspensão, a promise da espera nunca termina, e o workflow fica parado naquele `await` até ser descartado pelo
   * coletor de lixo. Um erro lançado ali rodaria os `catch` e `finally` do autor antes da hora.
   */
  execute<Input, Output>(workflow: Workflow<Input, Output>): Promise<Output> {
    return Promise.race([this.#runToEnd(workflow), this.#suspension]);
  }

  async #runToEnd<Input, Output>(workflow: Workflow<Input, Output>): Promise<Output> {
    let output: Output | undefined;
    try {
      const context = { step: this.#step, sleep: this.#sleep, waitForSignal: this.#waitForSignal };
      output = await workflow.fn(context, deserialize(this.#input) as Input);
    } catch (error) {
      this.#fail(error);
    }
    this.#workflowReturned = true;

    if (this.#keyInProgress !== undefined) {
      this.#fail(
        new ConcurrentStepError(this.#executionId, this.#keyInProgress, 'o workflow terminou com ele em andamento'),
      );
      // O efeito do passo pode já ter acontecido: espera para gravar o resultado em vez de perdê-lo.
      // Se foi uma espera que suspendeu a rodada, isto não termina, e nada mais é gravado.
      await this.#lastSettled;
    }
    if (this.#failure !== undefined) throw this.#failure.error;

    const missing = this.#recorded[this.#usedKeys.size];
    if (missing !== undefined) {
      const position = this.#usedKeys.size + 1;
      throw new NonDeterminismError(this.#executionId, position, missing.key, undefined, missing.kind, undefined);
    }

    const payload = serialize(output, `retorno do workflow "${workflow.name}"`);
    this.#append({ type: 'WORKFLOW_COMPLETED', payload });
    return deserialize(payload) as Output;
  }

  readonly #step: StepFunction = <T>(key: string, fn: (context: StepContext) => T | Promise<T>): Promise<T> =>
    this.#perform('step', key, (recorded) => this.#runStep(key, fn, recorded));

  readonly #sleep: SleepFunction = (key, ms) => this.#wait('sleep', key, ms) as Promise<void>;

  readonly #waitForSignal: WaitForSignalFunction = <T>(key: string, options: { readonly timeoutMs?: number } = {}) =>
    this.#wait('signal', key, options.timeoutMs) as Promise<SignalResult<T>>;

  #wait(kind: Wait['kind'], key: string, durationMs: number | undefined): Promise<unknown> {
    const result = this.#perform(kind, key, (recorded) => this.#runWait(kind, key, durationMs, recorded));
    // Uma espera sem `await` já reprova a rodada. Sem isto, o erro dela ainda derrubaria o processo.
    result.catch(() => {});
    return result;
  }

  /** Roda um passo ou uma espera na sua vez. */
  async #perform<T>(
    kind: OperationKind,
    key: string,
    operation: (recorded: RecordedOperation | undefined) => Promise<T>,
  ): Promise<T> {
    // Até o primeiro `await`, tudo aqui é síncrono: a ordem das validações é a ordem das chamadas.
    try {
      const recorded = this.#admit(kind, key);
      // Marcado antes de chamar `fn`, que pode tentar abrir outro passo já na sua parte síncrona.
      this.#keyInProgress = key;
      try {
        const result = operation(recorded);
        this.#lastSettled = result.catch(() => {});
        return await result;
      } finally {
        this.#keyInProgress = undefined;
      }
    } catch (error) {
      this.#fail(error);
      throw error;
    }
  }

  /** Valida a chamada contra a rodada e o histórico. Devolve o que está gravado nesta posição, se houver. */
  #admit(kind: OperationKind, key: string): RecordedOperation | undefined {
    if (this.#workflowReturned) {
      throw new ConcurrentStepError(this.#executionId, key, 'o workflow já terminou');
    }
    if (this.#failure !== undefined) throw this.#failure.error;
    if (this.#keyInProgress !== undefined) {
      throw new ConcurrentStepError(this.#executionId, key, `"${this.#keyInProgress}" ainda está em andamento`);
    }
    if (this.#usedKeys.has(key)) throw new DuplicateStepKeyError(this.#executionId, key);

    const recorded = this.#recorded[this.#usedKeys.size];
    if (recorded !== undefined && (recorded.key !== key || recorded.kind !== kind)) {
      const position = this.#usedKeys.size + 1;
      throw new NonDeterminismError(this.#executionId, position, recorded.key, key, recorded.kind, kind);
    }
    this.#usedKeys.add(key);
    return recorded;
  }

  async #runStep<T>(
    key: string,
    fn: (context: StepContext) => T | Promise<T>,
    recorded: RecordedOperation | undefined,
  ): Promise<T> {
    if (recorded?.completion !== undefined) return deserialize(recorded.completion.payload) as T;

    this.#append({ type: 'STEP_STARTED', stepKey: key });
    const result = await fn({ idempotencyKey: idempotencyKey(this.#executionId, key) });
    const payload = serialize(result, `retorno do passo "${key}"`);
    this.#append({ type: 'STEP_COMPLETED', stepKey: key, payload });
    // Devolve o valor relido, e não `result`, para que a primeira execução veja o mesmo que o replay verá.
    return deserialize(payload) as T;
  }

  async #runWait(
    kind: Wait['kind'],
    key: string,
    durationMs: number | undefined,
    recorded: RecordedOperation | undefined,
  ): Promise<unknown> {
    if (recorded?.completion !== undefined) return deserialize(recorded.completion.payload);
    const wait = recorded?.wait ?? this.#startWait(kind, key, durationMs);

    // Dá ao resto do workflow a chance de rodar. Um passo em paralelo ou um `await` esquecido aparece agora, enquanto a
    // rodada ainda pode falhar, e não só quando a espera terminar.
    await nextTurn();
    if (this.#failure !== undefined) throw this.#failure.error;

    const completion = this.#store.settleWait(this.#executionId, this.#nextSeq, key, wait);
    if (completion === undefined) {
      this.#suspend(new ExecutionSuspendedError(this.#executionId, key, wait.until));
      return new Promise<never>(() => {});
    }
    this.#nextSeq++;
    return deserialize(completion.payload);
  }

  #startWait(kind: Wait['kind'], key: string, durationMs: number | undefined): Wait {
    const until = kind === 'signal' && durationMs === undefined ? null : deadlineAfter(this.#store.now(), durationMs as number);
    if (until === undefined) {
      // Repetir não conserta: a duração vem do código ou de um resultado já gravado.
      throw new PermanentError(`A espera "${key}" precisa de uma duração em milissegundos, de zero em diante: ${durationMs}.`);
    }
    const wait: Wait = { kind, until };
    this.#append({ type: 'WAIT_STARTED', stepKey: key, payload: JSON.stringify(wait) });
    return wait;
  }

  #append(event: ExecutionEvent): void {
    this.#store.appendEvent(this.#executionId, this.#nextSeq, event);
    this.#nextSeq++;
  }

  #fail(error: unknown): void {
    this.#failure ??= { error };
  }
}

/** Passos e esperas na ordem em que começaram. Várias tentativas do mesmo passo contam como um só. */
function readRecordedOperations(events: readonly ExecutionEvent[]): RecordedOperation[] {
  // Um Map mantém a posição original da chave quando o valor é substituído.
  const operations = new Map<string, RecordedOperation>();
  for (const event of events) {
    if (event.type === 'STEP_STARTED') {
      operations.set(event.stepKey, { kind: 'step', key: event.stepKey });
    } else if (event.type === 'WAIT_STARTED') {
      const wait = deserialize(event.payload) as Wait;
      operations.set(event.stepKey, { kind: wait.kind, key: event.stepKey, wait });
    } else if (event.type === 'STEP_COMPLETED' || event.type === 'WAIT_COMPLETED') {
      const started = operations.get(event.stepKey) ?? { kind: 'step', key: event.stepKey };
      operations.set(event.stepKey, { ...started, completion: { payload: event.payload } });
    }
  }
  return [...operations.values()];
}

/** O JSON da lista separa as duas partes sem ambiguidade. O hash dá tamanho fixo e só caracteres ASCII. */
function idempotencyKey(executionId: string, stepKey: string): string {
  return createHash('sha256').update(JSON.stringify([executionId, stepKey])).digest('hex');
}
