import { type SignalResult, type Workflow, workflow } from '../../src/core/workflow.js';

export const STEPS = ['reservar', 'cobrar', 'enviar'] as const;
/** Espera por tempo, entre `reservar` e `cobrar`. */
export const SLEEP_KEY = 'separacao';
/** Espera por sinal, entre `cobrar` e `enviar`. */
export const SIGNAL_KEY = 'aprovacao';

export interface PedidoInput {
  readonly id: string;
  readonly valor: number;
  /** Quanto dura a separação e quanto tempo a aprovação tem para chegar. Sem isto, o pedido não espera por nada. */
  readonly esperas?: { readonly separacaoMs: number; readonly prazoMs: number };
}

/** O que um passo sabe ao disparar seu efeito. */
export interface StepCall {
  readonly executionId: string;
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

type Stage = (typeof STEPS)[number] | typeof SIGNAL_KEY;

/** Cada etapa parte do total da anterior: um replay que devolvesse o valor errado mudaria o resultado final. */
function nextTotal(total: number, stage: Stage, value = 0): number {
  return (total * 31 + [...STEPS, SIGNAL_KEY].indexOf(stage) + 1 + value) % 1_000_003;
}

/** Sem resposta, a aprovação ainda muda o total, mas de um jeito que nenhum valor enviado imita. */
function approvalOf(result: SignalResult<number>): number {
  return result.received ? result.value : -1;
}

/** @param approval O valor aprovado, ou `undefined` se o prazo acabou sem ele. */
export function expectedOutput(input: PedidoInput, approval?: number): number {
  const charged = nextTotal(nextTotal(input.valor, 'reservar'), 'cobrar');
  const result = approval === undefined ? ({ received: false } as const) : { received: true as const, value: approval };
  const approved = input.esperas === undefined ? charged : nextTotal(charged, SIGNAL_KEY, approvalOf(result));
  return nextTotal(approved, 'enviar');
}

/**
 * O workflow que os processos filhos executam. `effect` faz o papel do sistema externo. `onWait` roda fora dos passos, e
 * por isso só pode anotar o que viu.
 */
export function createPedido(
  effect: (call: StepCall) => void | Promise<void>,
  onWait: (call: WaitCall) => void = () => {},
): Workflow<PedidoInput, number> {
  return workflow('pedido', async ({ step, sleep, waitForSignal }, input: PedidoInput) => {
    const { id: executionId, esperas } = input;
    const run = (stepKey: (typeof STEPS)[number], total: number) =>
      step(stepKey, async ({ idempotencyKey }) => {
        await effect({ executionId, stepKey, idempotencyKey });
        return nextTotal(total, stepKey);
      });

    let total = await run('reservar', input.valor);
    if (esperas !== undefined) {
      onWait({ executionId, key: SLEEP_KEY, moment: 'before' });
      await sleep(SLEEP_KEY, esperas.separacaoMs);
      onWait({ executionId, key: SLEEP_KEY, moment: 'after' });
    }
    total = await run('cobrar', total);
    if (esperas !== undefined) {
      onWait({ executionId, key: SIGNAL_KEY, moment: 'before' });
      const result = await waitForSignal<number>(SIGNAL_KEY, { timeoutMs: esperas.prazoMs });
      onWait({ executionId, key: SIGNAL_KEY, moment: 'after', result });
      total = nextTotal(total, SIGNAL_KEY, approvalOf(result));
    }
    return run('enviar', total);
  });
}
