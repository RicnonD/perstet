import type { Evidence } from './evidence.js';
import { type ChaosOptions, type ChaosResult, LEASE_MS, PURGE_OLDER_THAN_MS, PURGERS, WORKERS } from './run.js';
import { type Rule, RULES } from './verify.js';

/** Quantas violações e quantas execuções afetadas são detalhadas. Um defeito costuma repetir a mesma em centenas. */
const MAX_DETAILS = 5;

/** O que o caos não chegou a provocar. Sem isso, um teste em que nada aconteceu seria aprovado. */
export function missingCoverage({ kills, purgeKills, stats }: ChaosResult): string[] {
  const required = {
    'execuções concluídas': stats.executions,
    'quedas de workers': kills,
    'passos repetidos': stats.repeatedSteps,
    'leases perdidos por workers vivos': stats.lostLeases,
    'execuções suspensas': stats.suspensions,
    'execuções acordadas por um sinal': stats.wokenBySignal,
    'sinais adiantados': stats.earlySignals,
    'prazos vencidos': stats.timeouts,
    'sinais repetidos': stats.duplicateSignals,
    'sinais recusados por atraso': stats.lateSignals,
    'esperas interrompidas por uma queda': stats.interruptedWaits,
    'execuções da versão nova': stats.newVersion,
    'execuções deixadas na fila por quem não conhece a versão': stats.passedOver,
    'execuções que passaram por workers de versões diferentes': stats.handedOver,
    'execuções limpas': stats.purged,
    'execuções inteiras no fim': stats.kept,
    'limpezas mortas': purgeKills,
    'limpezas mortas no meio de uma transação': stats.interruptedPurges,
    'insistências em execuções já limpas': stats.purgedInsistences,
  };
  return Object.entries(required).flatMap(([name, count]) => (count > 0 ? [] : [`não houve ${name}`]));
}

export function isApproved(result: ChaosResult): boolean {
  return result.violations.length === 0 && missingCoverage(result).length === 0;
}

export function formatReport(result: ChaosResult, { seed, seconds }: Pick<ChaosOptions, 'seed' | 'seconds'>): string {
  const { stats, kills, purgeKills, drainSeconds, evidence, violations } = result;
  const totals: readonly (readonly [string, string | number])[] = [
    ['Execuções concluídas', `${stats.executions} de ${evidence.inputs.length}`],
    ['Passos concluídos', stats.completedSteps],
    ['Efeitos disparados', stats.effects],
    ['Passos com efeito repetido', stats.repeatedSteps],
    ['Workers mortos com SIGKILL', kills],
    ['Leases vencidos (quedas e travamentos)', stats.expiredLeases],
    ['Workers vivos barrados por perder o lease', stats.lostLeases],
    ['Falhas provocadas nos passos', stats.recordedFailures],
    ['Efeitos atrasados de quem perdeu o lease', stats.staleEffects],
    ['Execuções suspensas em uma espera', stats.suspensions],
    ['Esperas interrompidas por queda ou travamento', stats.interruptedWaits],
    ['Execuções acordadas por um sinal', stats.wokenBySignal],
    ['Sinais que chegaram antes da espera', stats.earlySignals],
    ['Esperas encerradas pelo prazo', stats.timeouts],
    ['Sinais repetidos, descartados', stats.duplicateSignals],
    ['Sinais recusados por atraso', stats.lateSignals],
    ['Execuções concluídas na versão nova', stats.newVersion],
    ['Deixadas na fila por quem não conhece a versão', stats.passedOver],
    ['Passaram por workers de versões diferentes', stats.handedOver],
    ['Execuções com o histórico apagado', stats.purged],
    ['Execuções ainda inteiras no fim', stats.kept],
    ['Limpezas mortas com SIGKILL', purgeKills],
    ['Limpezas mortas no meio de uma transação', stats.interruptedPurges],
    ['Insistências em execuções já limpas', stats.purgedInsistences],
    ['Avisos de banco ocupado', stats.busyWarnings],
    ['Tempo para esvaziar a fila no fim', `${drainSeconds.toFixed(1)} s`],
  ];
  const width = Math.max(...totals.map(([label]) => label.length));

  const guarantees = Object.entries(RULES).map(([rule, description]) => {
    const count = violations.filter((violation) => violation.rule === (rule as Rule)).length;
    return count === 0 ? `  ok      ${description}` : `  FALHOU  ${description} (${count})`;
  });
  const missing = missingCoverage(result).map((reason) => `  Cobertura insuficiente: ${reason}. Aumente a duração.`);

  return [
    'Teste de caos',
    `  Semente ${seed}, ${seconds} s, ${WORKERS} workers, lease de ${LEASE_MS} ms`,
    `  ${PURGERS} limpezas do histórico ao mesmo tempo, com prazo de ${PURGE_OLDER_THAN_MS} ms`,
    `  Para repetir os sorteios: npm run test:chaos ${seed} ${seconds}`,
    '  A ordem entre os processos depende do sistema operacional e muda a cada vez.',
    '',
    ...totals.map(([label, value]) => `  ${label.padEnd(width)}  ${value}`),
    '',
    'Garantias',
    ...guarantees,
    ...missing,
    '',
    ...(violations.length > 0 ? [...formatViolations(result), ''] : []),
    `Resultado: ${isApproved(result) ? 'aprovado' : 'REPROVADO'}`,
  ].join('\n');
}

function formatViolations({ violations, evidence }: ChaosResult): string[] {
  // Um exemplo de cada tipo antes de repetir: o primeiro defeito não pode esconder os outros.
  const byRule = Object.keys(RULES).map((rule) => violations.filter((violation) => violation.rule === rule));
  const examples = byRule.flatMap((sameRule) => sameRule.slice(0, MAX_DETAILS));
  const affected = [...new Set(byRule.flatMap((sameRule) => sameRule[0]?.executionId ?? []))].slice(0, MAX_DETAILS);
  return [
    `Violações (até ${MAX_DETAILS} de cada tipo, de um total de ${violations.length})`,
    ...examples.map(({ rule, executionId, message }) => `  [${rule}] ${executionId ?? '-'}: ${message}`),
    ...affected.flatMap((executionId) => ['', ...formatExecution(evidence, executionId)]),
  ];
}

/** Tudo o que se sabe de uma execução. Os arquivos do teste são apagados, então isto precisa bastar para investigar. */
function formatExecution({ executions, journal }: Evidence, executionId: string): string[] {
  const execution = executions.find(({ id }) => id === executionId);
  if (execution === undefined) return [`${executionId}: não está no banco`];
  const { events, ...row } = execution;
  return [
    `${executionId}: ${JSON.stringify(row)}`,
    ...events.map(({ seq, type, stepKey, payload, createdAt }) =>
      ['  ', String(seq).padStart(3), createdAt, type, stepKey, payload].filter((part) => part !== null).join(' '),
    ),
    '  Log externo:',
    ...journal
      .filter((entry) => 'executionId' in entry && entry.executionId === executionId)
      .map((entry) => `    ${JSON.stringify(entry)}`),
  ];
}
