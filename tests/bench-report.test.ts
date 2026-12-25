import { describe, expect, it } from 'vitest';
import { type BenchResult, type RunMetrics, toMetrics } from './bench/metrics.js';
import { formatReport } from './bench/report.js';
import { SCENARIOS, type ScenarioId } from './bench/scenarios.js';
import type { RunEvidence, WorkerReport } from './bench/verify.js';

const REPETITION: RunMetrics = {
  executionsPerSecond: 150,
  stepsPerSecond: 450,
  stepP50: 1.5,
  stepP99: 4,
  stepMax: 12,
  busiestShare: 1,
  busyErrors: 0,
  storedExecutions: 165,
  storedSteps: 495,
};

/** Cinco repetições em torno de `stepsPerSecond`, fora de ordem, com 10% de variação para cada lado. */
function around(stepsPerSecond: number, changes: Partial<RunMetrics> = {}): RunMetrics[] {
  return [1, 0.95, 1.1, 0.9, 1.05].map((factor) => ({
    ...REPETITION,
    stepsPerSecond: stepsPerSecond * factor,
    executionsPerSecond: (stepsPerSecond * factor) / 3,
    ...changes,
  }));
}

function createResult(changes: Partial<Record<ScenarioId, RunMetrics[]>> = {}): BenchResult {
  return {
    runs: {
      empty1: around(450),
      empty2: around(440, { busiestShare: 0.75 }),
      empty4: around(460, { busiestShare: 0.65 }),
      empty8: around(430, { busiestShare: 0.48, stepP99: 191 }),
      waiting1: around(40),
      waiting8: around(300, { busiestShare: 0.13 }),
      largeHistory: around(445),
      largeQueue: around(150),
      ...changes,
    },
    creation: {
      small: [{ perSecond: 1_250.4, p50: 0.7, p99: 1.8, created: 500 }],
      largeHistory: [{ perSecond: 1_200, p50: 0.75, p99: 2, created: 480 }],
    },
    reference: [
      { perSecond: 1_500, p50: 0.6 },
      { perSecond: 1_400, p50: 0.55 },
      { perSecond: 1_600, p50: 0.65 },
    ],
  };
}

const context = {
  date: new Date(2026, 11, 25),
  platform: 'win32',
  node: 'v22.14.0',
  cores: 12,
  repetitions: 5,
  warmupMs: 300,
  windowMs: 800,
};

/** A linha da tabela que começa com `label`, na seção cujo título contém `section`. */
function row(report: string, section: string, label: string): string[] {
  const lines = report.split('\n');
  const start = lines.findIndex((line) => line.startsWith('###') && line.includes(section));
  const line = lines.slice(start + 1).find((candidate) => candidate.startsWith(`| ${label}`));
  if (start === -1 || line === undefined) throw new Error(`Não há "${label}" em "${section}":\n${report}`);
  return line.split('|').slice(1, -1).map((cell) => cell.trim());
}

describe('medidas de uma rodada', () => {
  const report = (worker: number, latencies: number[]): WorkerReport => ({
    worker,
    outcomes: { completed: 0, idle: 0, suspended: 0, 'retry-scheduled': 0, 'dead-lettered': 0, abandoned: 0 },
    steps: 0,
    busyErrors: worker,
    latencies,
  });
  const evidence: RunEvidence = {
    workers: 2,
    exits: [],
    reports: [report(1, [1, 2, 3]), report(2, [9])],
    before: { executions: 10, completed: 1, completedSteps: 3, failedAttempts: 0, leased: 0 },
    after: { executions: 10, completed: 5, completedSteps: 15, failedAttempts: 0, leased: 0 },
    measured: { executions: 2, steps: 6 },
  };

  it('a vazão vem do banco, e a latência, de todos os workers juntos', () => {
    expect(toMetrics(evidence, 500)).toEqual({
      executionsPerSecond: 4,
      stepsPerSecond: 12,
      stepP50: 2,
      stepP99: 9,
      stepMax: 9,
      busiestShare: 0.75,
      busyErrors: 3,
      storedExecutions: 4,
      storedSteps: 12,
    });
  });
});

describe('relatório da medição', () => {
  it('diz onde e como foi medido, sem nada que identifique a máquina', () => {
    const [intro] = formatReport(createResult(), context).split('\n');

    expect(intro).toContain('25/12/2026');
    expect(intro).toContain('Windows, Node v22.14.0, 12 núcleos lógicos');
    expect(intro).toContain('5 vezes');
    expect(intro).toContain('300 ms de aquecimento e 800 ms medidos');
  });

  it('mostra a mediana com o menor e o maior valor, e não só a melhor repetição', () => {
    const cells = row(formatReport(createResult(), context), 'Passos vazios', '1 ');

    expect(cells.slice(0, 3)).toEqual(['1', '150 (135 a 165)', '450 (405 a 495)']);
  });

  it('escreve os números em português e a fatia do worker mais ocupado em porcentagem', () => {
    const cells = row(formatReport(createResult(), context), 'Passos vazios', '8 ');

    expect(cells).toContain('1,50 (1,50 a 1,50)');
    expect(cells).toContain('191 (191 a 191)');
    expect(cells.at(-1)).toBe('48% (48% a 48%)');
  });

  it('põe lado a lado o efeito de 8 workers em passos vazios e em passos que esperam', () => {
    const report = formatReport(createResult(), context);

    expect(row(report, '1 para 8 workers', 'Vazio').at(-1)).toBe('0,96× (dentro da variação)');
    expect(row(report, '1 para 8 workers', 'Espera de 20 ms').at(-1)).toBe('7,50×');
  });

  it('compara cada banco grande com o pequeno', () => {
    const report = formatReport(createResult(), context);

    expect(row(report, 'Tamanho do banco', 'Pequeno').at(-1)).toBe('referência');
    expect(row(report, 'Tamanho do banco', '30.000 execuções concluídas').at(-1)).toBe('0,99× (dentro da variação)');
    expect(row(report, 'Tamanho do banco', '30.000 execuções na fila').at(-1)).toBe('0,33×');
  });

  it('informa o custo de criar execuções', () => {
    const cells = row(formatReport(createResult(), context), 'startExecution', 'Pequeno');

    expect(cells).toContain('1.250 (1.250 a 1.250)');
    expect(cells).toContain('0,700 (0,700 a 0,700)');
  });

  it('diz quanto do passo é o preço dos commits no disco', () => {
    const report = formatReport(createResult(), context);

    expect(report).toContain('0,600 ms (0,550 a 0,650)');
    expect(report).toContain('1.500 (1.400 a 1.600) commits/s');
    // Dois commits de 0,6 ms em um passo de 1,5 ms.
    expect(report).toContain('80% do p50 de um passo vazio');
  });

  it('avisa quando o próprio disco variou demais durante a medição', () => {
    const unstable = [1_500, 300, 1_600].map((perSecond) => ({ perSecond, p50: 0.6 }));

    expect(formatReport(createResult(), context)).not.toContain('instável');
    expect(formatReport({ ...createResult(), reference: unstable }, context).split('\n')[2]).toContain('Disco instável');
  });

  it('aponta o cenário que mais variou', () => {
    const unstable = createResult({ empty4: [...around(460).slice(1), { ...REPETITION, stepsPerSecond: 1_000 }] });

    expect(formatReport(createResult(), context)).toContain('20%');
    expect(formatReport(unstable, context)).toMatch(/maior variação.*passos vazios, 4 workers/i);
  });

  it('soma o que foi conferido no banco e os avisos de banco ocupado', () => {
    const report = formatReport(createResult({ empty8: around(430, { busyErrors: 2 }) }), context);
    const scenarios = Object.keys(SCENARIOS).length;

    expect(report).toContain(`${(scenarios * 5 * 165).toLocaleString('pt-BR')} execuções`);
    expect(report).toContain(`${(scenarios * 5 * 495).toLocaleString('pt-BR')} passos`);
    expect(report).toContain('980 execuções criadas');
    expect(report).toContain('Avisos de banco ocupado: 10');
  });
});
