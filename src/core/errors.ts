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
    /** `undefined` na limpeza do histórico, que não é de uma execução só. */
    readonly executionId: string | undefined,
    options?: ErrorOptions,
  ) {
    super(
      executionId === undefined
        ? 'O banco está ocupado, e a limpeza parou antes do fim. Rode de novo para apagar o que falta.'
        : `O banco está ocupado, e nada foi gravado na execução "${executionId}".`,
      options,
    );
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

/**
 * A execução terminou, e uma limpeza apagou o histórico dela, com o resultado. Ela não roda de novo, e o ID continua
 * ocupado.
 */
export class HistoryPurgedError extends Error {
  override readonly name = 'HistoryPurgedError';

  constructor(
    readonly executionId: string,
    /** Hora da limpeza, em milissegundos desde 1970. */
    readonly purgedAt: number,
  ) {
    super(
      `A execução "${executionId}" já terminou, e o histórico dela foi apagado em ${new Date(purgedAt).toISOString()}. O resultado não está mais no banco.`,
    );
  }
}

/**
 * A rodada chegou a uma espera que ainda não terminou. Não é uma falha: a espera está gravada, e a execução continua
 * em uma nova rodada. Um worker cuida disso sozinho. Só quem chama `runExecution` diretamente recebe este erro.
 */
export class ExecutionSuspendedError extends Error {
  override readonly name = 'ExecutionSuspendedError';

  constructor(
    readonly executionId: string,
    readonly waitKey: string,
    /** Hora em que a espera acaba, em milissegundos desde 1970, ou `null` se só um sinal a encerra. */
    readonly until: number | null,
  ) {
    const limit = until === null ? 'sem prazo' : `até ${new Date(until).toISOString()}`;
    super(`A execução "${executionId}" está suspensa na espera "${waitKey}", ${limit}.`);
  }
}

/** O sinal chegou tarde: ninguém mais vai recebê-lo, e ele não foi gravado. */
export class SignalTooLateError extends Error {
  override readonly name = 'SignalTooLateError';

  constructor(
    readonly executionId: string,
    readonly signalKey: string,
    reason: string,
  ) {
    super(`O sinal "${signalKey}" não foi aceito pela execução "${executionId}": ${reason}.`);
  }
}

/** A execução pertence a outro workflow ou a outra versão dele. */
export class WorkflowMismatchError extends Error {
  override readonly name = 'WorkflowMismatchError';

  constructor(
    readonly executionId: string,
    /** Nome do workflow que criou a execução. */
    readonly expected: string,
    /** Nome do workflow com que se tentou usá-la. */
    readonly actual: string,
    readonly expectedVersion: number,
    readonly actualVersion: number,
  ) {
    super(
      `A execução "${executionId}" é do workflow "${expected}", versão ${expectedVersion}, e não pode ser usada com "${actual}", versão ${actualVersion}.`,
    );
  }
}

/** O que ocupa uma posição na sequência do workflow. */
export type OperationKind = 'step' | 'sleep' | 'signal';

const OPERATION_NAMES: Readonly<Record<OperationKind, string>> = {
  step: 'o passo',
  sleep: 'a espera',
  signal: 'a espera pelo sinal',
};

/** Os passos e as esperas chamados pelo workflow divergem dos que estão no histórico. */
export class NonDeterminismError extends Error {
  override readonly name = 'NonDeterminismError';

  constructor(
    readonly executionId: string,
    /** Posição da divergência, a partir de 1. Passos e esperas contam na mesma sequência. */
    readonly position: number,
    /** Chave do passo ou da espera no histórico. */
    readonly expected: string,
    /** Chave usada pelo workflow, ou `undefined` se ele terminou antes dessa posição. */
    readonly actual: string | undefined,
    readonly expectedKind: OperationKind,
    readonly actualKind: OperationKind | undefined,
  ) {
    const divergence =
      actualKind === undefined
        ? 'o workflow terminou antes disso'
        : `o workflow chamou ${OPERATION_NAMES[actualKind]} "${actual}"`;
    super(
      `Não-determinismo na execução "${executionId}": a posição ${position} do histórico é ${OPERATION_NAMES[expectedKind]} "${expected}", mas ${divergence}. Declare uma versão nova e mantenha a antiga.`,
    );
  }
}

/** Uma chave se repetiu. Passos e esperas dividem as mesmas chaves. */
export class DuplicateStepKeyError extends Error {
  override readonly name = 'DuplicateStepKeyError';

  constructor(
    readonly executionId: string,
    readonly stepKey: string,
  ) {
    super(`A chave "${stepKey}" foi usada por mais de um passo ou espera na execução "${executionId}".`);
  }
}

/** Um passo ou uma espera foi chamado em paralelo, dentro de outro passo, sem `await` ou depois do fim da rodada. */
export class ConcurrentStepError extends Error {
  override readonly name = 'ConcurrentStepError';

  constructor(
    readonly executionId: string,
    readonly stepKey: string,
    reason: string,
  ) {
    super(
      `"${stepKey}" fora de sequência na execução "${executionId}": ${reason}. Aguarde cada passo ou espera com await antes de seguir.`,
    );
  }
}
