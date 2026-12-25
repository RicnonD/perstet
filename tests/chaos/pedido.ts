import { type SignalResult, type Workflow, type WorkflowContext, workflow } from '../../src/core/workflow.js';

type Step = 'reservar' | 'cobrar' | 'enviar';

/**
 * As duas versões do workflow. A nova troca a ordem dos passos, e a ordem muda o resultado. Rodar uma execução com o código
 * da outra acusa não-determinismo ou, se nada foi gravado ainda, termina com o total errado.
 */
export const STEPS = {
  1: ['reservar', 'cobrar', 'enviar'],
  2: ['cobrar', 'reservar', 'enviar'],
} as const satisfies Record<number, readonly [Step, Step, Step]>;

export type Version = keyof typeof STEPS;

/** Espera por tempo, entre o primeiro passo e o segundo. */
export const SLEEP_KEY = 'separacao';
/** Espera por sinal, entre o segundo passo e o terceiro. */
export const SIGNAL_KEY = 'aprovacao';

export interface PedidoInput {
  readonly id: string;
  readonly valor: number;
  /** Versão do workflow em que a execução foi criada. Padrão: 1. */
  readonly versao?: Version;
  /** Quanto dura a separação e quanto tempo a aprovação tem para chegar. Sem isto, o pedido não espera por nada. */
  readonly esperas?: { readonly separacaoMs: number; readonly prazoMs: number };
}

/** O que um passo sabe ao disparar seu efeito. */
export interface StepCall {
  readonly executionId: string;
  /** Versão do código que está rodando, e não a que a execução deveria ter. */
  readonly version: number;
  readonly stepKey: string;
  readonly idempotencyKey: string;
}

/** O workflow chegou a uma espera ou passou dela. Acontece de novo a cada rodada. */
export interface WaitCall {
  readonly executionId: string;
  readonly key: string;
  readonly moment: 'before' | 'after';
  readonly result?: SignalResult<number>;
}

type Stage = Step | typeof SIGNAL_KEY;

const STAGES: readonly Stage[] = ['reservar', 'cobrar', 'enviar', SIGNAL_KEY];

export function versionOf({ versao = 1 }: PedidoInput): Version {
  return versao;
}

/** Cada etapa parte do total da anterior: um replay que devolvesse o valor errado mudaria o resultado final. */
function nextTotal(total: number, stage: Stage, value = 0): number {
  return (total * 31 + STAGES.indexOf(stage) + 1 + value) % 1_000_003;
}

/** Sem resposta, a aprovação ainda muda o total, mas de um jeito que nenhum valor enviado imita. */
function approvalOf(result: SignalResult<number>): number {
  return result.received ? result.value : -1;
}

/** @param approval O valor aprovado, ou `undefined` se o prazo acabou sem ele. */
export function expectedOutput(input: PedidoInput, approval?: number): number {
  const [first, second, third] = STEPS[versionOf(input)];
  const total = nextTotal(nextTotal(input.valor, first), second);
  const result = approval === undefined ? ({ received: false } as const) : { received: true as const, value: approval };
  const approved = input.esperas === undefined ? total : nextTotal(total, SIGNAL_KEY, approvalOf(result));
  return nextTotal(approved, third);
}

/**
 * O workflow que os processos filhos executam. `effect` faz o papel do sistema externo. `onWait` roda fora dos passos, e
 * por isso só pode anotar o que viu.
 */
export function createPedido(
  effect: (call: StepCall) => void | Promise<void>,
  onWait: (call: WaitCall) => void = () => {},
  version: Version = 1,
): Workflow<PedidoInput, number> {
  const [first, second, third] = STEPS[version];
  const body = async ({ step, sleep, waitForSignal }: WorkflowContext, input: PedidoInput) => {
    const { id: executionId, esperas } = input;
    const run = (stepKey: Step, total: number) =>
      step(stepKey, async ({ idempotencyKey }) => {
        await effect({ executionId, version, stepKey, idempotencyKey });
        return nextTotal(total, stepKey);
      });

    let total = await run(first, input.valor);
    if (esperas !== undefined) {
      onWait({ executionId, key: SLEEP_KEY, moment: 'before' });
      await sleep(SLEEP_KEY, esperas.separacaoMs);
      onWait({ executionId, key: SLEEP_KEY, moment: 'after' });
    }
    total = await run(second, total);
    if (esperas !== undefined) {
      onWait({ executionId, key: SIGNAL_KEY, moment: 'before' });
      const result = await waitForSignal<number>(SIGNAL_KEY, { timeoutMs: esperas.prazoMs });
      onWait({ executionId, key: SIGNAL_KEY, moment: 'after', result });
      total = nextTotal(total, SIGNAL_KEY, approvalOf(result));
    }
    return run(third, total);
  };
  return workflow('pedido', body, { version });
}
