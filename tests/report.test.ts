import { describe, expect, it } from 'vitest';
import { formatReport, missingCoverage } from './chaos/report.js';
import type { ChaosResult } from './chaos/run.js';

const result: ChaosResult = {
  violations: [],
  stats: {
    executions: 900,
    completedSteps: 2_700,
    effects: 2_850,
    repeatedSteps: 150,
    staleEffects: 0,
    expiredLeases: 90,
    recordedFailures: 80,
    lostLeases: 12,
    busyWarnings: 0,
    suspensions: 1_500,
    wokenBySignal: 300,
    earlySignals: 200,
    timeouts: 250,
    duplicateSignals: 90,
    lateSignals: 40,
    interruptedWaits: 20,
    newVersion: 300,
    passedOver: 40,
    handedOver: 25,
    purged: 870,
    kept: 30,
    interruptedPurges: 35,
    purgedInsistences: 400,
  },
  kills: 130,
  purgeKills: 60,
  drainSeconds: 1.25,
  evidence: {
    inputs: Array.from({ length: 900 }, (_, index) => ({ id: `pedido-${index + 1}`, valor: 1 })),
    executions: [
      {
        id: 'pedido-7',
        workflowVersion: 1,
        status: 'PENDING',
        leaseToken: 1,
        leaseExpiresAt: null,
        purgedAt: null,
        events: [{ seq: 1, type: 'STEP_STARTED', stepKey: 'cobrar', payload: null, createdAt: 0 }],
      },
    ],
    signals: [],
    journal: [{ type: 'release', executionId: 'pedido-7', token: 1, held: true }],
    exits: [],
    corruption: [],
  },
};
const options = { seed: 'abc', seconds: 60 };

describe('relatório do caos', () => {
  it('informa a semente, os totais e cada garantia', () => {
    const report = formatReport(result, options);

    expect(report).toContain('npm run test:chaos abc 60');
    expect(report).toContain('900 de 900');
    expect(report).toMatch(/ok +Passo concluído nunca roda de novo/);
    expect(report).toContain('Resultado: aprovado');
  });

  it('com uma violação, reprova e mostra o histórico e os efeitos da execução afetada', () => {
    const violations = [{ rule: 'final-result', executionId: 'pedido-7', message: 'não terminou' }] as const;

    const report = formatReport({ ...result, violations }, options);

    expect(report).toMatch(/FALHOU +Toda execução termina com o resultado certo \(1\)/);
    expect(report).toContain('não terminou');
    expect(report).toContain('STEP_STARTED cobrar');
    expect(report).toContain('"type":"release"');
    expect(report).toContain('Resultado: REPROVADO');
  });

  it.each([
    ['quedas de workers', { kills: 0 }],
    ['execuções concluídas', { stats: { ...result.stats, executions: 0 } }],
    ['passos repetidos', { stats: { ...result.stats, repeatedSteps: 0 } }],
    ['leases perdidos', { stats: { ...result.stats, lostLeases: 0 } }],
    ['execuções suspensas', { stats: { ...result.stats, suspensions: 0 } }],
    ['execuções acordadas por um sinal', { stats: { ...result.stats, wokenBySignal: 0 } }],
    ['sinais adiantados', { stats: { ...result.stats, earlySignals: 0 } }],
    ['prazos vencidos', { stats: { ...result.stats, timeouts: 0 } }],
    ['sinais repetidos', { stats: { ...result.stats, duplicateSignals: 0 } }],
    ['sinais recusados por atraso', { stats: { ...result.stats, lateSignals: 0 } }],
    ['esperas interrompidas por uma queda', { stats: { ...result.stats, interruptedWaits: 0 } }],
    ['execuções da versão nova', { stats: { ...result.stats, newVersion: 0 } }],
    ['execuções deixadas na fila', { stats: { ...result.stats, passedOver: 0 } }],
    ['execuções que passaram por workers de versões diferentes', { stats: { ...result.stats, handedOver: 0 } }],
    ['execuções limpas', { stats: { ...result.stats, purged: 0 } }],
    ['execuções inteiras no fim', { stats: { ...result.stats, kept: 0 } }],
    ['limpezas mortas', { purgeKills: 0 }],
    ['limpezas mortas no meio de uma transação', { stats: { ...result.stats, interruptedPurges: 0 } }],
    ['insistências em execuções já limpas', { stats: { ...result.stats, purgedInsistences: 0 } }],
  ])('sem %s, o caos não exercitou o motor e é reprovado', (name, changes) => {
    const idle: ChaosResult = { ...result, ...changes };

    expect(missingCoverage(result)).toEqual([]);
    expect(missingCoverage(idle)).toEqual([expect.stringContaining(name)]);
    expect(formatReport(idle, options)).toContain('Resultado: REPROVADO');
  });
});
