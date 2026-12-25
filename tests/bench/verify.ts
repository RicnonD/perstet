import type { RunOutcome } from '../../src/worker/worker.js';
import type { ChildExit } from '../chaos/processes.js';
import { STEPS } from './workload.js';

/** O que um worker contou por conta própria, sem consultar o banco. */
export interface WorkerReport {
  readonly worker: number;
  /** Inclui o aquecimento, como `steps`. */
  readonly outcomes: Readonly<Record<RunOutcome, number>>;
  readonly steps: number;
  /** Vezes em que o banco continuou ocupado depois de todo o `busy_timeout`. */
  readonly busyErrors: number;
  /** Custo do motor em cada passo terminado na janela, em milissegundos. */
  readonly latencies: readonly number[];
}

/** O que o banco registra em um instante. */
export interface Totals {
  readonly executions: number;
  readonly completed: number;
  readonly completedSteps: number;
  readonly failedAttempts: number;
  readonly leased: number;
}

export interface RunEvidence {
  /** Quantos workers foram pedidos, numerados a partir de 1. */
  readonly workers: number;
  readonly exits: readonly (ChildExit & { readonly worker: number })[];
  readonly reports: readonly WorkerReport[];
  readonly before: Totals;
  readonly after: Totals;
  /** Eventos que o banco datou dentro da janela. */
  readonly measured: { readonly executions: number; readonly steps: number };
}

export interface CreationEvidence {
  /** Chamadas de `startExecution` que retornaram. */
  readonly created: number;
  readonly before: number;
  readonly after: number;
}

/**
 * Confronta o que os workers contaram com o que está no banco. Uma lista vazia aprova a rodada.
 *
 * Dados ausentes também são um problema: um worker calado ou uma janela vazia não medem nada, e virariam um zero ou uma
 * média melhor do que a real.
 */
export function findRunProblems(evidence: RunEvidence): string[] {
  const { workers, exits, reports, before, after, measured } = evidence;
  const problems: string[] = [];
  const check = (passed: boolean, problem: string) => {
    if (!passed) problems.push(problem);
  };

  for (let worker = 1; worker <= workers; worker++) {
    const exit = exits.find((candidate) => candidate.worker === worker);
    const report = reports.find((candidate) => candidate.worker === worker);
    if (exit === undefined) problems.push(`o worker ${worker} não terminou`);
    else if (exit.code !== 0) {
      problems.push(`o worker ${worker} saiu com código ${exit.code} e sinal ${exit.signal}. ${exit.stderr}`.trim());
    }
    check(report !== undefined, `o worker ${worker} não reportou o que fez`);
    check((report?.outcomes.idle ?? 0) === 0, `a fila esvaziou para o worker ${worker} antes do fim`);
  }
  check(measured.executions > 0, 'nenhuma execução terminou na janela');
  check(measured.steps > 0, 'nenhum passo terminou na janela');

  const sum = (count: (report: WorkerReport) => number) =>
    reports.reduce((total, report) => total + count(report), 0);
  const completed = sum(({ outcomes }) => outcomes.completed);
  const steps = sum((report) => report.steps);
  const storedCompleted = after.completed - before.completed;
  const storedSteps = after.completedSteps - before.completedSteps;
  check(
    completed === storedCompleted,
    `os workers concluíram ${completed} execuções, mas o banco registra ${storedCompleted}`,
  );
  check(steps === storedSteps, `os workers concluíram ${steps} passos, mas o banco registra ${storedSteps}`);

  // Só uma execução abandonada, por banco ocupado, pode deixar passos concluídos sem chegar ao fim.
  const expectedSteps = storedCompleted * STEPS.length;
  const mayHaveExtraSteps = sum(({ outcomes }) => outcomes.abandoned) > 0;
  check(
    storedSteps === expectedSteps || (mayHaveExtraSteps && storedSteps > expectedSteps),
    `${storedCompleted} execuções concluídas deveriam ter ${expectedSteps} passos, e não ${storedSteps}`,
  );

  // O banco data o passo antes do commit, e o worker, depois. Em cada borda da janela, só o passo em andamento de cada
  // worker pode cair em lados diferentes.
  const latencies = sum((report) => report.latencies.length);
  check(
    Math.abs(latencies - measured.steps) <= workers,
    `há ${latencies} latências para ${measured.steps} passos na janela`,
  );

  const failures = after.failedAttempts - before.failedAttempts;
  check(failures === 0, `o histórico ganhou ${failures} ${failures === 1 ? 'falha' : 'falhas'}`);
  check(
    after.leased === 0,
    after.leased === 1 ? 'sobrou 1 execução com lease' : `sobraram ${after.leased} execuções com lease`,
  );
  check(
    after.executions === before.executions,
    `o banco tinha ${before.executions} execuções e terminou com ${after.executions}`,
  );
  return problems;
}

export function findCreationProblems({ created, before, after }: CreationEvidence): string[] {
  if (created === 0) return ['nenhuma execução foi criada'];
  const stored = after - before;
  return stored === created ? [] : [`foram criadas ${created} execuções, mas o banco registra ${stored}`];
}
