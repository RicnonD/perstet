import type { CreationTemplateId, ScenarioId } from './scenarios.js';
import { percentile, perSecond } from './stats.js';
import type { RunEvidence } from './verify.js';

/** O que uma repetição mediu. */
export interface RunMetrics {
  readonly executionsPerSecond: number;
  readonly stepsPerSecond: number;
  /** Custo do motor em um passo, em milissegundos. */
  readonly stepP50: number;
  readonly stepP99: number;
  readonly stepMax: number;
  /** Parte dos passos da janela feita pelo worker que mais trabalhou, de 0 a 1. */
  readonly busiestShare: number;
  readonly busyErrors: number;
  /** O que o banco ganhou na rodada inteira, com o aquecimento. */
  readonly storedExecutions: number;
  readonly storedSteps: number;
}

export interface CreationMetrics {
  readonly perSecond: number;
  readonly p50: number;
  readonly p99: number;
  /** Com o aquecimento. */
  readonly created: number;
}

/** Transações mínimas, no mesmo disco e com a mesma configuração do motor. */
export interface ReferenceMetrics {
  readonly perSecond: number;
  readonly p50: number;
}

/** Uma medida por repetição, em cada cenário. */
export interface BenchResult {
  readonly runs: Readonly<Record<ScenarioId, readonly RunMetrics[]>>;
  readonly creation: Readonly<Record<CreationTemplateId, readonly CreationMetrics[]>>;
  readonly reference: readonly ReferenceMetrics[];
}

/** Só faz sentido para uma rodada que `findRunProblems` aprovou. */
export function toMetrics({ reports, before, after, measured }: RunEvidence, windowMs: number): RunMetrics {
  const latencies = reports.flatMap((report) => report.latencies);
  return {
    executionsPerSecond: perSecond(measured.executions, windowMs),
    stepsPerSecond: perSecond(measured.steps, windowMs),
    stepP50: percentile(latencies, 0.5),
    stepP99: percentile(latencies, 0.99),
    stepMax: percentile(latencies, 1),
    busiestShare: Math.max(...reports.map((report) => report.latencies.length)) / latencies.length,
    busyErrors: reports.reduce((total, report) => total + report.busyErrors, 0),
    storedExecutions: after.completed - before.completed,
    storedSteps: after.completedSteps - before.completedSteps,
  };
}
