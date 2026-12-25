export interface Template {
  /** Execuções já concluídas. */
  readonly history: number;
  /** Execuções prontas para rodar. */
  readonly queue: number;
}

const LARGE = 30_000;
/** Mais do que o motor conseguiria esvaziar em uma rodada, mesmo sem esperar o disco. */
const SMALL_QUEUE = 5_000;

export const TEMPLATES = {
  small: { history: 0, queue: SMALL_QUEUE },
  largeHistory: { history: LARGE, queue: SMALL_QUEUE },
  largeQueue: { history: 0, queue: LARGE },
} as const satisfies Record<string, Template>;

export type TemplateId = keyof typeof TEMPLATES;

export interface Scenario {
  readonly template: TemplateId;
  readonly workers: number;
  /** Quanto cada passo espera. Zero é um passo vazio. */
  readonly stepMs: number;
}

/** Perto do que leva uma chamada de rede rápida. */
export const WAITING_STEP_MS = 20;

export const SCENARIOS = {
  empty1: { template: 'small', workers: 1, stepMs: 0 },
  empty2: { template: 'small', workers: 2, stepMs: 0 },
  empty4: { template: 'small', workers: 4, stepMs: 0 },
  empty8: { template: 'small', workers: 8, stepMs: 0 },
  waiting1: { template: 'small', workers: 1, stepMs: WAITING_STEP_MS },
  waiting8: { template: 'small', workers: 8, stepMs: WAITING_STEP_MS },
  largeHistory: { template: 'largeHistory', workers: 1, stepMs: 0 },
  largeQueue: { template: 'largeQueue', workers: 1, stepMs: 0 },
} as const satisfies Record<string, Scenario>;

export type ScenarioId = keyof typeof SCENARIOS;

/** Bancos em que `startExecution` é medido. */
export const CREATION_TEMPLATES = ['small', 'largeHistory'] as const satisfies readonly TemplateId[];

export type CreationTemplateId = (typeof CREATION_TEMPLATES)[number];
