import type { Payload } from './serialization.js';

/** Eventos do histórico de uma execução, na ordem em que aconteceram. */
export type ExecutionEvent =
  | { readonly type: 'WORKFLOW_STARTED'; readonly payload: Payload }
  | { readonly type: 'STEP_STARTED'; readonly stepKey: string }
  | { readonly type: 'STEP_COMPLETED'; readonly stepKey: string; readonly payload: Payload }
  | { readonly type: 'WORKFLOW_COMPLETED'; readonly payload: Payload };

export interface NewExecution {
  readonly id: string;
  readonly workflowName: string;
  readonly input: Payload;
}

export interface ExecutionHistory {
  readonly workflowName: string;
  /** O evento no índice `i` tem `seq = i + 1`. O primeiro é sempre `WORKFLOW_STARTED`. */
  readonly events: readonly ExecutionEvent[];
}

/**
 * Tudo o que o núcleo precisa do armazenamento. Quem implementa fica fora de `src/core/`.
 *
 * Os métodos são síncronos: quando retornam, a gravação já é durável.
 */
export interface ExecutionStore {
  /**
   * Cria a execução e grava `WORKFLOW_STARTED` com `seq = 1`, na mesma transação.
   *
   * @throws {ExecutionAlreadyExistsError} se o ID já foi usado.
   */
  createExecution(execution: NewExecution): void;

  loadExecution(executionId: string): ExecutionHistory | undefined;

  /**
   * Acrescenta um evento na posição `seq`, que deve ser a seguinte à última conhecida por quem chama.
   *
   * @throws {HistoryConflictError} se a posição já foi ocupada ou se o passo já foi concluído. Nada é gravado.
   */
  appendEvent(executionId: string, seq: number, event: ExecutionEvent): void;
}
