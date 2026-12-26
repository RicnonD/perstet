import type { Payload } from './serialization.js';
import type { SignalOutcome } from './signal.js';
import type { Wait } from './wait.js';

/** Eventos do histórico de uma execução, na ordem em que aconteceram. */
export type ExecutionEvent =
  | { readonly type: 'WORKFLOW_STARTED'; readonly payload: Payload }
  | { readonly type: 'STEP_STARTED'; readonly stepKey: string }
  | { readonly type: 'STEP_COMPLETED'; readonly stepKey: string; readonly payload: Payload }
  // O conteúdo é um `Wait`, com a hora de acordar já calculada.
  | { readonly type: 'WAIT_STARTED'; readonly stepKey: string; readonly payload: Payload }
  | { readonly type: 'WAIT_COMPLETED'; readonly stepKey: string; readonly payload: Payload }
  | { readonly type: 'WORKFLOW_COMPLETED'; readonly payload: Payload }
  // Gravados pela fila. O replay os ignora, mas eles ocupam posições no mesmo histórico.
  | { readonly type: 'ATTEMPT_STARTED'; readonly payload: Payload }
  | { readonly type: 'ATTEMPT_FAILED'; readonly payload: Payload }
  | { readonly type: 'ATTEMPT_SUSPENDED' }
  | { readonly type: 'WORKFLOW_DEAD_LETTERED' }
  | { readonly type: 'WORKFLOW_REQUEUED' };

export interface NewExecution {
  readonly id: string;
  readonly workflowName: string;
  readonly workflowVersion: number;
  readonly input: Payload;
}

export interface ExecutionHistory {
  readonly workflowName: string;
  /** A versão em que a execução nasceu. Nunca muda. */
  readonly workflowVersion: number;
  /** Hora em que a limpeza apagou os eventos, ou `null`. Sem esta informação, `events` vazio pareceria uma execução nova. */
  readonly purgedAt: number | null;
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
   * O relógio das esperas, em milissegundos. É o mesmo que decide quando uma execução volta à fila: com dois relógios,
   * ela poderia acordar antes da hora calculada pelo núcleo.
   */
  now(): number;

  /**
   * Cria a execução e grava `WORKFLOW_STARTED` com `seq = 1`, na mesma transação.
   *
   * @throws {ExecutionAlreadyExistsError} se o ID já foi usado.
   */
  createExecution(execution: NewExecution): void;

  /** Tudo o que devolve é do mesmo instante, mesmo que outro processo esteja gravando ou limpando. */
  loadExecution(executionId: string): ExecutionHistory | undefined;

  /**
   * Acrescenta um evento na posição `seq`, que deve ser a seguinte à última conhecida por quem chama.
   *
   * Se falhar, nada é gravado.
   *
   * @throws {HistoryConflictError} se a posição já foi ocupada ou se o passo ou a espera já foi concluído.
   * @throws {HistoryPurgedError} se a execução terminou e o histórico dela foi apagado.
   * @throws {LeaseLostError} se a execução está com outro worker.
   * @throws {StoreBusyError} se outra conexão não liberou o banco a tempo.
   */
  appendEvent(executionId: string, seq: number, event: ExecutionEvent): void;

  /**
   * Conclui a espera `key`, gravando `WAIT_COMPLETED` na posição `seq`, ou suspende a execução até o prazo ou o sinal.
   * Quem decide é `resolveWait`, com o relógio e o sinal guardado lidos na mesma transação que grava. Assim, um sinal
   * não se perde entre a conferência e a suspensão.
   *
   * Devolve o conteúdo de `WAIT_COMPLETED`, ou `undefined` se a execução foi suspensa. Nesse caso, quem chamou já não
   * pode gravar nela.
   *
   * Lança os mesmos erros que `appendEvent`.
   */
  settleWait(executionId: string, seq: number, key: string, wait: Wait): { readonly payload: Payload } | undefined;

  /**
   * Guarda um sinal e, se a execução está suspensa à espera dele, devolve-a à fila na mesma transação. O histórico só
   * muda depois, quando a própria execução recebe o sinal.
   *
   * @throws {ExecutionNotFoundError} se a execução não existe.
   * @throws {SignalTooLateError} se a execução já terminou ou se o prazo da espera acabou.
   * @throws {StoreBusyError} se outra conexão não liberou o banco a tempo.
   */
  recordSignal(executionId: string, key: string, payload: Payload): SignalOutcome;
}
