/** Um valor não pode ser salvo em JSON sem perder informação. */
export class SerializationError extends Error {
  override readonly name = 'SerializationError';

  constructor(
    /** O que estava sendo serializado, por exemplo `retorno do passo "cobrar"`. */
    subject: string,
    /** Posição do valor rejeitado, no formato `$.itens[2].criadoEm`. */
    readonly path: string,
    reason: string,
  ) {
    super(`Não é possível serializar ${subject}: ${reason} em ${path}.`);
  }
}

export class ExecutionAlreadyExistsError extends Error {
  override readonly name = 'ExecutionAlreadyExistsError';

  constructor(readonly executionId: string) {
    super(`Já existe uma execução com o ID "${executionId}".`);
  }
}

/** Outro processo gravou no histórico desta execução depois que ele foi lido. */
export class HistoryConflictError extends Error {
  override readonly name = 'HistoryConflictError';

  constructor(
    readonly executionId: string,
    options?: ErrorOptions,
  ) {
    super(`O histórico da execução "${executionId}" foi alterado por outro processo. Nada foi gravado.`, options);
  }
}

/**
 * Lance em um passo para avisar que repetir não adianta, como em uma entrada inválida. O worker manda a execução
 * direto para dead-letter. Se o workflow tem um caminho alternativo, devolva a falha como valor (ADR 0004).
 */
export class PermanentError extends Error {
  override readonly name = 'PermanentError';
}

/** A execução está com outro worker, então quem chamou não pode gravar nela. */
export class LeaseLostError extends Error {
  override readonly name = 'LeaseLostError';

  constructor(readonly executionId: string) {
    super(`A execução "${executionId}" está com outro worker. Nada foi gravado.`);
  }
}

/** O banco ficou ocupado além do tempo de espera. Não é uma falha da execução. */
export class StoreBusyError extends Error {
  override readonly name = 'StoreBusyError';

  constructor(
    readonly executionId: string,
    options?: ErrorOptions,
  ) {
    super(`O banco está ocupado, e nada foi gravado na execução "${executionId}".`, options);
  }
}

/** Só uma execução em `DEAD_LETTER` pode voltar à fila manualmente. */
export class NotDeadLetteredError extends Error {
  override readonly name = 'NotDeadLetteredError';

  constructor(readonly executionId: string) {
    super(`A execução "${executionId}" não está em dead-letter.`);
  }
}

export class ExecutionNotFoundError extends Error {
  override readonly name = 'ExecutionNotFoundError';

  constructor(readonly executionId: string) {
    super(`Não existe execução com o ID "${executionId}".`);
  }
}

/** A execução pertence a outro workflow. */
export class WorkflowMismatchError extends Error {
  override readonly name = 'WorkflowMismatchError';

  constructor(
    readonly executionId: string,
    readonly expected: string,
    readonly actual: string,
  ) {
    super(`A execução "${executionId}" foi criada pelo workflow "${expected}" e não pode ser retomada por "${actual}".`);
  }
}

/** Os passos chamados pelo workflow divergem dos que estão no histórico. */
export class NonDeterminismError extends Error {
  override readonly name = 'NonDeterminismError';

  constructor(
    readonly executionId: string,
    /** Posição do passo divergente, a partir de 1. */
    readonly position: number,
    /** Chave do passo no histórico. */
    readonly expected: string,
    /** Chave usada pelo workflow, ou `undefined` se ele terminou antes desse passo. */
    readonly actual: string | undefined,
  ) {
    const divergence = actual === undefined ? 'o workflow terminou antes dele' : `o workflow chamou "${actual}"`;
    super(
      `Não-determinismo na execução "${executionId}": o passo ${position} do histórico é "${expected}", mas ${divergence}.`,
    );
  }
}

export class DuplicateStepKeyError extends Error {
  override readonly name = 'DuplicateStepKeyError';

  constructor(
    readonly executionId: string,
    readonly stepKey: string,
  ) {
    super(`A chave de passo "${stepKey}" foi usada mais de uma vez na execução "${executionId}".`);
  }
}

/** Um passo foi chamado em paralelo, dentro de outro, sem `await` ou depois do fim do workflow. */
export class ConcurrentStepError extends Error {
  override readonly name = 'ConcurrentStepError';

  constructor(
    readonly executionId: string,
    readonly stepKey: string,
    reason: string,
  ) {
    super(
      `Passo "${stepKey}" fora de sequência na execução "${executionId}": ${reason}. Aguarde cada passo com await antes de seguir.`,
    );
  }
}
