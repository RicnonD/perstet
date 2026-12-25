import { inspect } from 'node:util';
import {
  ConcurrentStepError,
  DuplicateStepKeyError,
  HistoryConflictError,
  LeaseLostError,
  NonDeterminismError,
  PermanentError,
  SerializationError,
  StoreBusyError,
} from '../core/errors.js';
import type { Failure } from './queue.js';

/** Quantas causas encadeadas são guardadas. Também interrompe uma cadeia circular. */
const MAX_CAUSES = 5;

/**
 * Diz se repetir é inútil: o autor do passo avisou, ou o motor encontrou um defeito que só muda com código novo.
 *
 * O resto é tratado como passageiro, porque o tipo não distingue os casos. Uma falha de rede no `fetch`, por
 * exemplo, é um `TypeError`, igual a um bug comum.
 */
export function isPermanent(error: unknown): boolean {
  return (
    error instanceof PermanentError ||
    error instanceof NonDeterminismError ||
    error instanceof DuplicateStepKeyError ||
    error instanceof ConcurrentStepError ||
    error instanceof SerializationError
  );
}

/**
 * Diz se o worker perdeu o acesso à execução, em vez de ela ter falhado. O ID é conferido porque um passo pode
 * usar outra execução e propagar o erro dela, e isso é uma falha comum do passo.
 */
export function isUnavailable(error: unknown, executionId: string): boolean {
  return (
    (error instanceof LeaseLostError || error instanceof HistoryConflictError || error instanceof StoreBusyError) &&
    error.executionId === executionId
  );
}

/** Copia só os campos padrão: bibliotecas de HTTP costumam anexar ao erro a requisição, com credenciais. */
export function describeFailure(error: unknown, causesLeft = MAX_CAUSES): Failure {
  if (!(error instanceof Error)) {
    return { name: typeof error, message: typeof error === 'string' ? error : inspect(error, { depth: 0 }) };
  }
  return {
    name: String(error.name),
    message: String(error.message),
    ...(error.stack !== undefined && { stack: String(error.stack) }),
    ...(error.cause !== undefined && causesLeft > 0 && { cause: describeFailure(error.cause, causesLeft - 1) }),
  };
}
