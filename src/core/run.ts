import { createHash, randomUUID } from 'node:crypto';
import {
  ConcurrentStepError,
  DuplicateStepKeyError,
  ExecutionNotFoundError,
  NonDeterminismError,
  WorkflowMismatchError,
} from './errors.js';
import { deserialize, type Payload, serialize } from './serialization.js';
import type { ExecutionEvent, ExecutionStore } from './store.js';
import type { StepContext, StepFunction, Workflow } from './workflow.js';

export interface StartExecutionOptions {
  /** Padrão: um UUID. Um ID próprio, como o número do pedido, impede criar a mesma execução duas vezes. */
  readonly executionId?: string;
}

/**
 * Registra uma nova execução e devolve seu ID. Nenhum código do workflow roda até {@link runExecution}.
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
 */
export async function runExecution<Input, Output>(
  store: ExecutionStore,
  workflow: Workflow<Input, Output>,
  executionId: string,
): Promise<Output> {
  const history = store.loadExecution(executionId);
  if (history === undefined) throw new ExecutionNotFoundError(executionId);
  if (history.workflowName !== workflow.name) {
    throw new WorkflowMismatchError(executionId, history.workflowName, workflow.name);
  }

  const last = history.events.at(-1);
  if (last?.type === 'WORKFLOW_COMPLETED') return deserialize(last.payload) as Output;

  return new Run(store, executionId, history.events).execute(workflow);
}

interface RecordedStep {
  readonly key: string;
  /** Ausente se o passo foi interrompido. Não basta olhar o payload: ele é `null` quando `fn` não retorna nada. */
  readonly completion?: { readonly payload: Payload };
}

/** Uma rodada: percorre o workflow desde o início, reaproveitando os passos concluídos no histórico. */
class Run {
  readonly #store: ExecutionStore;
  readonly #executionId: string;
  readonly #input: Payload;
  readonly #recordedSteps: readonly RecordedStep[];
  readonly #usedKeys = new Set<string>();
  #nextSeq: number;
  #keyInProgress: string | undefined;
  /** Resolve, sem nunca rejeitar, quando o passo mais recente termina. */
  #lastStepSettled: Promise<unknown> = Promise.resolve();
  #workflowReturned = false;
  /** Primeira falha da rodada. Fica guardada porque o workflow pode capturar o erro e tentar seguir. */
  #failure: { readonly error: unknown } | undefined;

  constructor(store: ExecutionStore, executionId: string, events: readonly ExecutionEvent[]) {
    this.#store = store;
    this.#executionId = executionId;
    this.#input = events[0]?.type === 'WORKFLOW_STARTED' ? events[0].payload : null;
    this.#recordedSteps = readRecordedSteps(events);
    this.#nextSeq = events.length + 1;
  }

  async execute<Input, Output>(workflow: Workflow<Input, Output>): Promise<Output> {
    let output: Output | undefined;
    try {
      output = await workflow.fn({ step: this.#step }, deserialize(this.#input) as Input);
    } catch (error) {
      this.#fail(error);
    }
    this.#workflowReturned = true;

    if (this.#keyInProgress !== undefined) {
      this.#fail(
        new ConcurrentStepError(this.#executionId, this.#keyInProgress, 'o workflow terminou com ele em andamento'),
      );
      // O efeito do passo pode já ter acontecido: espera para gravar o resultado em vez de perdê-lo.
      await this.#lastStepSettled;
    }
    if (this.#failure !== undefined) throw this.#failure.error;

    const missing = this.#recordedSteps[this.#usedKeys.size];
    if (missing !== undefined) {
      throw new NonDeterminismError(this.#executionId, this.#usedKeys.size + 1, missing.key, undefined);
    }

    const payload = serialize(output, `retorno do workflow "${workflow.name}"`);
    this.#append({ type: 'WORKFLOW_COMPLETED', payload });
    return deserialize(payload) as Output;
  }

  readonly #step: StepFunction = async <T>(key: string, fn: (context: StepContext) => T | Promise<T>): Promise<T> => {
    // Até o primeiro `await`, tudo aqui é síncrono: a ordem das validações é a ordem das chamadas.
    try {
      const recorded = this.#admit(key);
      // Marcado antes de chamar `fn`, que pode tentar abrir outro passo já na sua parte síncrona.
      this.#keyInProgress = key;
      try {
        const result = this.#resolve(key, fn, recorded);
        this.#lastStepSettled = result.catch(() => {});
        return await result;
      } finally {
        this.#keyInProgress = undefined;
      }
    } catch (error) {
      this.#fail(error);
      throw error;
    }
  };

  /** Valida a chamada contra a rodada e o histórico. Devolve o passo gravado nesta posição, se houver. */
  #admit(key: string): RecordedStep | undefined {
    if (this.#workflowReturned) {
      throw new ConcurrentStepError(this.#executionId, key, 'o workflow já terminou');
    }
    if (this.#failure !== undefined) throw this.#failure.error;
    if (this.#keyInProgress !== undefined) {
      throw new ConcurrentStepError(this.#executionId, key, `"${this.#keyInProgress}" ainda está em andamento`);
    }
    if (this.#usedKeys.has(key)) throw new DuplicateStepKeyError(this.#executionId, key);

    const recorded = this.#recordedSteps[this.#usedKeys.size];
    if (recorded !== undefined && recorded.key !== key) {
      throw new NonDeterminismError(this.#executionId, this.#usedKeys.size + 1, recorded.key, key);
    }
    this.#usedKeys.add(key);
    return recorded;
  }

  async #resolve<T>(
    key: string,
    fn: (context: StepContext) => T | Promise<T>,
    recorded: RecordedStep | undefined,
  ): Promise<T> {
    if (recorded?.completion !== undefined) return deserialize(recorded.completion.payload) as T;

    this.#append({ type: 'STEP_STARTED', stepKey: key });
    const result = await fn({ idempotencyKey: idempotencyKey(this.#executionId, key) });
    const payload = serialize(result, `retorno do passo "${key}"`);
    this.#append({ type: 'STEP_COMPLETED', stepKey: key, payload });
    // Devolve o valor relido, e não `result`, para que a primeira execução veja o mesmo que o replay verá.
    return deserialize(payload) as T;
  }

  #append(event: ExecutionEvent): void {
    this.#store.appendEvent(this.#executionId, this.#nextSeq, event);
    this.#nextSeq++;
  }

  #fail(error: unknown): void {
    this.#failure ??= { error };
  }
}

/** Passos na ordem em que começaram. Várias tentativas do mesmo passo contam como um só. */
function readRecordedSteps(events: readonly ExecutionEvent[]): RecordedStep[] {
  // Um Map mantém a posição original da chave quando o valor é substituído.
  const steps = new Map<string, RecordedStep>();
  for (const event of events) {
    if (event.type === 'STEP_STARTED') {
      steps.set(event.stepKey, { key: event.stepKey });
    } else if (event.type === 'STEP_COMPLETED') {
      steps.set(event.stepKey, { key: event.stepKey, completion: { payload: event.payload } });
    }
  }
  return [...steps.values()];
}

/** O JSON da lista separa as duas partes sem ambiguidade. O hash dá tamanho fixo e só caracteres ASCII. */
function idempotencyKey(executionId: string, stepKey: string): string {
  return createHash('sha256').update(JSON.stringify([executionId, stepKey])).digest('hex');
}
