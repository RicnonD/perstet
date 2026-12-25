export interface Summary {
  readonly median: number;
  readonly min: number;
  readonly max: number;
  /** Distância entre os extremos, em relação à mediana. Com 0.2, o maior e o menor diferem em 20% da mediana. */
  readonly spread: number;
}

export interface Comparison {
  /** Mediana do segundo dividida pela do primeiro. */
  readonly ratio: number;
  /** As faixas se sobrepõem: a diferença pode ser só o ruído entre as repetições. */
  readonly withinVariation: boolean;
}

/** Percentil pelo posto mais próximo: o resultado é sempre um valor medido, nunca uma interpolação. */
export function percentile(values: readonly number[], fraction: number): number {
  const sorted = values.toSorted((a, b) => a - b);
  const value = sorted[Math.max(Math.ceil(fraction * sorted.length), 1) - 1];
  if (value === undefined) throw new Error('Sem amostras para calcular o percentil.');
  return value;
}

export function perSecond(count: number, windowMs: number): number {
  if (!(windowMs > 0)) throw new Error(`Janela inválida: ${windowMs} ms.`);
  return (count * 1_000) / windowMs;
}

/** Resume um valor por repetição. */
export function summarize(values: readonly number[]): Summary {
  const median = percentile(values, 0.5);
  const min = percentile(values, 0);
  const max = percentile(values, 1);
  return { median, min, max, spread: max === min ? 0 : (max - min) / median };
}

export function compare(base: Summary, other: Summary): Comparison {
  return {
    ratio: other.median / base.median,
    withinVariation: other.min <= base.max && base.min <= other.max,
  };
}
