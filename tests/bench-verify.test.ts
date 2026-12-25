import { describe, expect, it } from 'vitest';
import { findCreationProblems, findRunProblems, type RunEvidence, type WorkerReport } from './bench/verify.js';

const exited = { code: 0, signal: null, stderr: '' };

function report(worker: number, changes: Partial<WorkerReport> = {}): WorkerReport {
  return {
    worker,
    outcomes: { completed: 10, idle: 0, suspended: 0, 'retry-scheduled': 0, 'dead-lettered': 0, abandoned: 0 },
    steps: 30,
    busyErrors: 0,
    latencies: Array.from({ length: 24 }, () => 1.5),
    ...changes,
  };
}

/** Dois workers concluíram 10 execuções de 3 passos cada um, 8 delas dentro da janela. */
const correct: RunEvidence = {
  workers: 2,
  exits: [
    { worker: 1, ...exited },
    { worker: 2, ...exited },
  ],
  reports: [report(1), report(2)],
  before: { executions: 100, completed: 5, completedSteps: 15, failedAttempts: 0, leased: 0 },
  after: { executions: 100, completed: 25, completedSteps: 75, failedAttempts: 0, leased: 0 },
  measured: { executions: 16, steps: 48 },
};

describe('conferência de uma rodada', () => {
  it('aprova quando os workers e o banco contam a mesma história', () => {
    expect(findRunProblems(correct)).toEqual([]);
  });

  it('aceita um passo de diferença por worker nas bordas da janela, porque o horário é lido em dois pontos', () => {
    expect(findRunProblems({ ...correct, measured: { executions: 16, steps: 50 } })).toEqual([]);
    expect(findRunProblems({ ...correct, measured: { executions: 16, steps: 46 } })).toEqual([]);
  });

  it.each<[string, Partial<RunEvidence>, string]>([
    ['nenhuma execução na janela', { measured: { executions: 0, steps: 48 } }, 'nenhuma execução terminou na janela'],
    ['nenhum passo na janela', { measured: { executions: 16, steps: 0 } }, 'nenhum passo terminou na janela'],
    ['um worker que não reportou', { reports: [report(1)] }, 'o worker 2 não reportou'],
    [
      'um worker que terminou sozinho, com erro',
      { exits: [{ worker: 1, ...exited }, { worker: 2, code: 70, signal: null, stderr: 'TypeError: x' }] },
      'o worker 2 saiu com código 70 e sinal null. TypeError: x',
    ],
    [
      'um worker que não terminou',
      { exits: [{ worker: 1, ...exited }] },
      'o worker 2 não terminou',
    ],
    [
      'a fila esvaziou',
      { reports: [report(1), report(2, { outcomes: { ...report(2).outcomes, idle: 1 } })] },
      'a fila esvaziou para o worker 2 antes do fim',
    ],
    [
      'execuções a mais no banco',
      { after: { ...correct.after, completed: 26, completedSteps: 78 } },
      'os workers concluíram 20 execuções, mas o banco registra 21',
    ],
    [
      'passos a menos no banco',
      { after: { ...correct.after, completedSteps: 74 } },
      'os workers concluíram 60 passos, mas o banco registra 59',
    ],
    [
      'execuções concluídas sem todos os passos',
      { reports: [report(1), report(2, { steps: 29 })], after: { ...correct.after, completedSteps: 74 } },
      '20 execuções concluídas deveriam ter 60 passos, e não 59',
    ],
    [
      'latências que não cobrem os passos da janela',
      { measured: { executions: 16, steps: 51 } },
      'há 48 latências para 51 passos na janela',
    ],
    ['uma falha', { after: { ...correct.after, failedAttempts: 1 } }, 'o histórico ganhou 1 falha'],
    ['um lease sem dono', { after: { ...correct.after, leased: 1 } }, 'sobrou 1 execução com lease'],
    [
      'uma execução que sumiu',
      { after: { ...correct.after, executions: 99 } },
      'o banco tinha 100 execuções e terminou com 99',
    ],
  ])('reprova: %s', (_name, changes, problem) => {
    expect(findRunProblems({ ...correct, ...changes })).toContainEqual(expect.stringContaining(problem));
  });

  it('com banco ocupado, uma execução abandonada pode deixar passos concluídos sem terminar', () => {
    const abandoned = report(2, { outcomes: { ...report(2).outcomes, abandoned: 1 }, steps: 31, busyErrors: 1 });
    const after = { ...correct.after, completedSteps: 76 };

    expect(findRunProblems({ ...correct, reports: [report(1), abandoned], after })).toEqual([]);
  });
});

describe('conferência da criação', () => {
  it('compara as chamadas com as execuções novas no banco', () => {
    expect(findCreationProblems({ created: 40, before: 5_000, after: 5_040 })).toEqual([]);
    expect(findCreationProblems({ created: 40, before: 5_000, after: 5_039 })).toEqual([
      'foram criadas 40 execuções, mas o banco registra 39',
    ]);
  });

  it('reprova se nada foi criado', () => {
    expect(findCreationProblems({ created: 0, before: 5_000, after: 5_000 })).toEqual(['nenhuma execução foi criada']);
  });
});
