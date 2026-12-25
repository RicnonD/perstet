import type { BenchResult, CreationMetrics, RunMetrics } from './metrics.js';
import { type Scenario, type ScenarioId, SCENARIOS, type Template, TEMPLATES, WAITING_STEP_MS } from './scenarios.js';
import { compare, type Summary, summarize } from './stats.js';
import { COMMITS_PER_EXECUTION, COMMITS_PER_STEP, STEPS } from './workload.js';

export interface ReportContext {
  readonly date: Date;
  readonly platform: string;
  readonly node: string;
  readonly cores: number;
  readonly repetitions: number;
  readonly warmupMs: number;
  readonly windowMs: number;
}

const PLATFORMS: Readonly<Record<string, string>> = { win32: 'Windows', linux: 'Linux', darwin: 'macOS' };

/** Em uma máquina livre, a referência do disco variou cerca de 10%. Com outros programas gravando, mais de 90%. */
const UNSTABLE_DISK_SPREAD = 0.5;

type Format = (value: number) => string;

/** Não mostra mais algarismos do que a medição sustenta: três, ou os inteiros a partir de 100. */
const number: Format = (value) =>
  value.toLocaleString(
    'pt-BR',
    value >= 100 ? { maximumFractionDigits: 0 } : { minimumSignificantDigits: 3, maximumSignificantDigits: 3 },
  );
const percent: Format = (value) => `${Math.round(value * 100)}%`;
const times: Format = (value) =>
  `${value.toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}×`;

const describeSummary = ({ median, min, max }: Summary, format: Format = number, unit = ''): string =>
  `${format(median)}${unit} (${format(min)} a ${format(max)})`;

const describeEffect = (base: Summary, other: Summary): string => {
  const { ratio, withinVariation } = compare(base, other);
  return `${times(ratio)}${withinVariation ? ' (dentro da variação)' : ''}`;
};

const table = (header: readonly string[], rows: readonly (readonly string[])[]): string[] =>
  [header, header.map(() => '---'), ...rows].map((cells) => `| ${cells.join(' | ')} |`);

/**
 * O relatório inteiro em Markdown, pronto para substituir o trecho de resultados de `docs/benchmark.md`. Só cita o
 * sistema, a versão do Node e o número de núcleos: o arquivo é público.
 */
export function formatReport({ runs, creation, reference }: BenchResult, context: ReportContext): string {
  const summaryOf = (id: ScenarioId, metric: keyof RunMetrics) => summarize(runs[id].map((run) => run[metric]));
  const throughputOf = (id: ScenarioId) => summaryOf(id, 'stepsPerSecond');
  const cellsOf = (id: ScenarioId) => [
    describeSummary(summaryOf(id, 'executionsPerSecond')),
    describeSummary(throughputOf(id)),
    describeSummary(summaryOf(id, 'stepP50')),
    describeSummary(summaryOf(id, 'stepP99')),
    describeSummary(summaryOf(id, 'stepMax')),
  ];
  const workersTable = (ids: readonly ScenarioId[]) =>
    table(
      ['Workers', ...RUN_HEADER, 'Parte do worker mais ocupado'],
      ids.map((id) => [
        String(SCENARIOS[id].workers),
        ...cellsOf(id),
        describeSummary(summaryOf(id, 'busiestShare'), percent),
      ]),
    );
  const scalingRow = (label: string, one: ScenarioId, eight: ScenarioId) => [
    label,
    describeSummary(throughputOf(one)),
    describeSummary(throughputOf(eight)),
    describeEffect(throughputOf(one), throughputOf(eight)),
  ];
  const sizeRow = (id: ScenarioId) => [
    describeTemplate(TEMPLATES[SCENARIOS[id].template]),
    ...cellsOf(id),
    id === 'empty1' ? 'referência' : describeEffect(throughputOf('empty1'), throughputOf(id)),
  ];
  const creationOf = (id: keyof typeof creation, metric: keyof CreationMetrics) =>
    summarize(creation[id].map((sample) => sample[metric]));
  const creationRow = (id: keyof typeof creation) => [
    describeTemplate(TEMPLATES[id]),
    describeSummary(creationOf(id, 'perSecond')),
    describeSummary(creationOf(id, 'p50')),
    describeSummary(creationOf(id, 'p99')),
    id === 'small' ? 'referência' : describeEffect(creationOf('small', 'perSecond'), creationOf(id, 'perSecond')),
  ];

  const minimalCommit = summarize(reference.map(({ p50 }) => p50));
  const commitsPerSecond = summarize(reference.map(({ perSecond }) => perSecond));
  const commitShare = (COMMITS_PER_STEP * minimalCommit.median) / summaryOf('empty1', 'stepP50').median;
  const ids = Object.keys(SCENARIOS) as ScenarioId[];
  const mostUnstable = ids.reduce((worst, id) => (throughputOf(id).spread > throughputOf(worst).spread ? id : worst));
  const allRuns = Object.values(runs).flat();
  const total = (metric: keyof RunMetrics) =>
    allRuns.reduce((sum, run) => sum + run[metric], 0).toLocaleString('pt-BR');
  const created = Object.values(creation).flat().reduce((sum, sample) => sum + sample.created, 0);

  const warning =
    commitsPerSecond.spread > UNSTABLE_DISK_SPREAD
      ? [
          '> **Disco instável durante a medição.** A referência variou ' +
            `${percent(commitsPerSecond.spread)} entre as repetições, provavelmente por outros programas gravando. ` +
            'Compare só diferenças grandes e, de preferência, repita com a máquina livre.',
          '',
        ]
      : [];

  return [
    `Medido em ${context.date.toLocaleDateString('pt-BR')}: ` +
      `${PLATFORMS[context.platform] ?? context.platform}, Node ${context.node}, ${context.cores} núcleos lógicos. ` +
      `Cada cenário rodou ${context.repetitions} vezes, com ${context.warmupMs} ms de aquecimento e ` +
      `${context.windowMs} ms medidos.`,
    '',
    ...warning,
    'Cada célula traz a mediana das repetições e, entre parênteses, o menor e o maior valor.',
    '',
    '### Passos vazios: só o custo do motor',
    '',
    ...workersTable(['empty1', 'empty2', 'empty4', 'empty8']),
    '',
    `### Passos que esperam ${WAITING_STEP_MS} ms: mais perto do uso comum`,
    '',
    ...workersTable(['waiting1', 'waiting8']),
    '',
    '### De 1 para 8 workers, nos dois casos',
    '',
    ...table(
      ['Passo', '1 worker (passos/s)', '8 workers (passos/s)', 'Efeito'],
      [
        scalingRow('Vazio', 'empty1', 'empty8'),
        scalingRow(`Espera de ${WAITING_STEP_MS} ms`, 'waiting1', 'waiting8'),
      ],
    ),
    '',
    '### Tamanho do banco, com 1 worker e passos vazios',
    '',
    ...table(['Banco', ...RUN_HEADER, 'Efeito nos passos/s'], [
      sizeRow('empty1'),
      sizeRow('largeHistory'),
      sizeRow('largeQueue'),
    ]),
    '',
    '### Criar execuções com `startExecution`, uma por vez',
    '',
    ...table(['Banco', 'Execuções/s', 'p50 (ms)', 'p99 (ms)', 'Efeito'], [
      creationRow('small'),
      creationRow('largeHistory'),
    ]),
    '',
    '### Disco, variação e conferência',
    '',
    `- **Disco:** um commit mínimo leva ${describeSummary(minimalCommit, number, ' ms')} na mediana, ou ` +
      `${describeSummary(commitsPerSecond)} commits/s seguidos. Um passo faz ${COMMITS_PER_STEP} commits, e uma ` +
      `execução de ${STEPS.length} passos, ${COMMITS_PER_EXECUTION}. Os do passo respondem por ` +
      `${percent(commitShare)} do p50 de um passo vazio, com 1 worker.`,
    `- **Maior variação entre repetições:** ${percent(throughputOf(mostUnstable).spread)} da mediana, em ` +
      `${describeScenario(SCENARIOS[mostUnstable])}.`,
    `- **Conferência:** ${total('storedExecutions')} execuções e ${total('storedSteps')} passos lidos dos bancos, ` +
      `com o aquecimento, iguais ao que os workers contaram, e ${created.toLocaleString('pt-BR')} execuções criadas. ` +
      `Avisos de banco ocupado: ${total('busyErrors')}.`,
  ].join('\n');
}

const RUN_HEADER = ['Execuções/s', 'Passos/s', 'Passo p50 (ms)', 'Passo p99 (ms)', 'Maior passo (ms)'];

function describeTemplate({ history, queue }: Template): string {
  if (history > 0) return `${history.toLocaleString('pt-BR')} execuções concluídas`;
  if (queue > TEMPLATES.small.queue) return `${queue.toLocaleString('pt-BR')} execuções na fila`;
  return `Pequeno: ${queue.toLocaleString('pt-BR')} na fila`;
}

function describeScenario({ template, workers, stepMs }: Scenario): string {
  const steps = stepMs === 0 ? 'passos vazios' : `passos de ${stepMs} ms`;
  const size = template === 'small' ? '' : `, ${describeTemplate(TEMPLATES[template])}`;
  return `${steps}, ${workers} ${workers === 1 ? 'worker' : 'workers'}${size}`;
}
