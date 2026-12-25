import type { ExecutionStore } from '../core/store.js';

/** Descrição de um erro para o histórico. */
export interface Failure {
  readonly name: string;
  readonly message: string;
  readonly stack?: string;
  readonly cause?: Failure;
}

/** Conteúdo de `ATTEMPT_STARTED` no histórico. */
export interface AttemptStarted {
  /** Tentativas seguidas sem concluir nenhum passo, contando esta. */
  readonly attempt: number;
  readonly leaseToken: number;
}

/** Conteúdo de `ATTEMPT_FAILED` no histórico. */
export interface AttemptFailed {
  readonly attempt: number;
  readonly error: Failure;
  /** Hora da próxima tentativa, ou `null` se a execução foi para `DEAD_LETTER`. */
  readonly retryAt: number | null;
}

export interface AcquireOptions {
  /** Só execuções destes workflows, nestas versões, são entregues. As outras ficam na fila, intocadas. */
  readonly workflows: readonly { readonly name: string; readonly version: number }[];
  readonly leaseMs: number;
  /** Uma execução abandonada nesta tentativa vai para `DEAD_LETTER` em vez de ser entregue de novo. */
  readonly maxAttempts: number;
}

/**
 * Posse temporária de uma execução (ADR 0003).
 *
 * Toda escrita confere, na mesma transação, se o token ainda é o atual, e lança `LeaseLostError` se outro worker
 * assumiu. Um prazo vencido não impede a escrita enquanto ninguém assumir: descartar um resultado que ainda pode
 * ser gravado só faria o passo repetir seu efeito.
 */
export interface Lease {
  readonly executionId: string;
  readonly workflowName: string;
  readonly workflowVersion: number;
  /** Maior que o de qualquer dono anterior desta execução. */
  readonly token: number;
  /** Armazenamento preso a este lease, para `runExecution`. Cada gravação também renova o prazo. */
  readonly store: ExecutionStore;

  /** Tentativas seguidas sem concluir nenhum passo, contando a atual. Volta a 1 quando um passo é concluído. */
  currentAttempt(): number;

  /** Estende o prazo a partir de agora. */
  renew(): void;

  /** Registra a falha, abre mão do lease e agenda a próxima tentativa. */
  retryIn(delayMs: number, failure: Failure): void;

  /** Registra a falha, abre mão do lease e tira a execução da fila até um replay manual. */
  deadLetter(failure: Failure): void;

  /** Devolve a execução à fila sem registrar falha nem gastar a tentativa. Não faz nada se o lease já foi perdido. */
  release(): void;
}

/** Tudo o que o worker precisa do armazenamento. Como em `ExecutionStore`, o que retornou já é durável. */
export interface ExecutionQueue {
  /**
   * Entrega a execução disponível que espera há mais tempo, qualquer que seja a versão, e registra a tentativa. Se o
   * dono anterior deixou o prazo vencer, registra também essa falha.
   */
  acquire(options: AcquireOptions): Lease | undefined;

  /**
   * Replay manual: devolve à fila uma execução em `DEAD_LETTER`, com a contagem de tentativas zerada. Os passos
   * concluídos não se repetem.
   *
   * @throws {ExecutionNotFoundError} se a execução não existe.
   * @throws {NotDeadLetteredError} se ela não está em `DEAD_LETTER`.
   */
  requeue(executionId: string): void;
}
