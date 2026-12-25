import { expect, it } from 'vitest';
import * as perstet from '../src/index.js';

// Cada nome exportado é um compromisso com quem usa a biblioteca: incluir ou remover um deve ser uma decisão.
it('a biblioteca exporta só o que é preciso para usar o motor', () => {
  expect(Object.keys(perstet).sort()).toEqual([
    'ConcurrentStepError',
    'DuplicateStepKeyError',
    'ExecutionAlreadyExistsError',
    'ExecutionNotFoundError',
    'ExecutionSuspendedError',
    'HistoryConflictError',
    'LeaseLostError',
    'NonDeterminismError',
    'NotDeadLetteredError',
    'PermanentError',
    'SerializationError',
    'SignalTooLateError',
    'StoreBusyError',
    'WorkflowMismatchError',
    'createSqliteStore',
    'createWorker',
    'openDatabase',
    'runExecution',
    'sendSignal',
    'startExecution',
    'workflow',
  ]);
});
