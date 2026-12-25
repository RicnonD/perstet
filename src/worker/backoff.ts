export interface BackoffPolicy {
  /** Espera depois da primeira falha. Dobra a cada tentativa. */
  readonly baseDelayMs: number;
  readonly maxDelayMs: number;
}

/**
 * Espera antes de tentar de novo, depois que a tentativa `attempt` (a partir de 1) falhou.
 *
 * Metade é fixa e metade é sorteada: o sorteio evita que execuções que falharam juntas voltem juntas, e a parte
 * fixa garante um intervalo mínimo para o serviço externo se recuperar.
 */
export function backoffDelay(attempt: number, policy: BackoffPolicy, random: () => number): number {
  const ceiling = Math.min(policy.maxDelayMs, policy.baseDelayMs * 2 ** (attempt - 1));
  return Math.round(ceiling / 2 + (random() * ceiling) / 2);
}
