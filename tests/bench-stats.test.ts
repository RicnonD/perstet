import { describe, expect, it } from 'vitest';
import { compare, percentile, perSecond, summarize } from './bench/stats.js';

describe('percentil', () => {
  it('é sempre um valor medido, sem interpolar', () => {
    const values = Array.from({ length: 200 }, (_, index) => index + 1);

    expect(percentile(values, 0.5)).toBe(100);
    expect(percentile(values, 0.99)).toBe(198);
    expect(percentile(values, 1)).toBe(200);
  });

  it('ordena por valor, e não por texto, sem alterar a lista recebida', () => {
    const values = [10, 9, 100];

    expect(percentile(values, 0.5)).toBe(10);
    expect(values).toEqual([10, 9, 100]);
  });

  it('com poucas amostras, o p99 é a maior delas', () => {
    expect(percentile([3, 1, 2], 0.99)).toBe(3);
  });

  it('sem amostras, falha em vez de devolver zero', () => {
    expect(() => percentile([], 0.5)).toThrow('Sem amostras');
  });
});

describe('taxa', () => {
  it('converte a contagem de uma janela em valor por segundo', () => {
    expect(perSecond(120, 800)).toBe(150);
  });

  it('recusa uma janela sem duração', () => {
    expect(() => perSecond(1, 0)).toThrow('Janela inválida');
  });
});

describe('resumo das repetições', () => {
  it('informa a mediana, os extremos e a variação entre eles em relação à mediana', () => {
    expect(summarize([90, 100, 80, 120, 110])).toEqual({ median: 100, min: 80, max: 120, spread: 0.4 });
  });

  it('com valores todos zerados, não há variação', () => {
    expect(summarize([0, 0, 0]).spread).toBe(0);
  });
});

describe('comparação entre cenários', () => {
  const base = summarize([90, 100, 110]);

  it('divide as medianas e aponta quando as faixas não se tocam', () => {
    expect(compare(base, summarize([190, 200, 210]))).toEqual({ ratio: 2, withinVariation: false });
    expect(compare(base, summarize([40, 50, 60]))).toEqual({ ratio: 0.5, withinVariation: false });
  });

  it('se as faixas se sobrepõem, a diferença está dentro da variação', () => {
    expect(compare(base, summarize([108, 120, 130]))).toEqual({ ratio: 1.2, withinVariation: true });
    expect(compare(base, summarize([95, 96, 97])).withinVariation).toBe(true);
  });
});
