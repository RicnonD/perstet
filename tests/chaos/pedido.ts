import { type Workflow, workflow } from '../../src/core/workflow.js';

export const STEPS = ['reservar', 'cobrar', 'enviar'] as const;

export interface PedidoInput {
  readonly id: string;
  readonly valor: number;
}

/** O que um passo sabe ao disparar seu efeito. */
export interface StepCall {
  readonly executionId: string;
  readonly stepKey: string;
  readonly idempotencyKey: string;
}

/** Cada passo parte do total do anterior: um replay que devolvesse o valor errado mudaria o resultado final. */
function nextTotal(total: number, stepKey: (typeof STEPS)[number]): number {
  return (total * 31 + STEPS.indexOf(stepKey) + 1) % 1_000_003;
}

export function expectedOutput(input: PedidoInput): number {
  return STEPS.reduce((total, stepKey) => nextTotal(total, stepKey), input.valor);
}

/** O workflow que os processos filhos executam. `effect` faz o papel do sistema externo. */
export function createPedido(effect: (call: StepCall) => void | Promise<void>): Workflow<PedidoInput, number> {
  return workflow('pedido', async ({ step }, input: PedidoInput) => {
    let total = input.valor;
    for (const stepKey of STEPS) {
      const previous = total;
      total = await step(stepKey, async ({ idempotencyKey }) => {
        await effect({ executionId: input.id, stepKey, idempotencyKey });
        return nextTotal(previous, stepKey);
      });
    }
    return total;
  });
}
