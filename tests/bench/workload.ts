import { type Workflow, workflow } from '../../src/core/workflow.js';

export const STEPS = ['a', 'b', 'c'] as const;

/** Um para o começo do passo e outro para o resultado. */
export const COMMITS_PER_STEP = 2;

/** Além dos passos, uma execução sem falhas grava a aquisição e a conclusão. */
export const COMMITS_PER_EXECUTION = COMMITS_PER_STEP * STEPS.length + 2;

/**
 * O workflow medido. Sem `work`, os passos não fazem nada e só sobra o custo do motor.
 *
 * `onStep` recebe o tempo de cada passo menos o de `work`: o que o motor acrescentou, em milissegundos.
 */
export function createWorkload(
  work?: () => Promise<unknown>,
  onStep: (engineMs: number) => void = () => {},
): Workflow<number, number> {
  return workflow('medicao', async ({ step }, input: number) => {
    let total = input;
    for (const key of STEPS) {
      const previous = total;
      let ownMs = 0;
      const startedAt = performance.now();
      total = await step(key, async () => {
        const calledAt = performance.now();
        await work?.();
        ownMs = performance.now() - calledAt;
        return previous + 1;
      });
      onStep(performance.now() - startedAt - ownMs);
    }
    return total;
  });
}
