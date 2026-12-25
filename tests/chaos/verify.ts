import type { EffectEntry, Evidence, JournalEntry, StoredExecution, WorkerExit } from './evidence.js';
import { expectedOutput, type PedidoInput, STEPS } from './pedido.js';

/** As garantias do motor, com o texto usado no relatório. */
export const RULES = {
  'completed-step-reran': 'Passo concluído nunca roda de novo',
  'idempotency-key': 'Passo repetido usa sempre a mesma chave de idempotência',
  'effects-match-history': 'Efeitos e histórico contam a mesma história',
  'gapless-seq': 'Histórico sem lacunas',
  'token-grows': 'Token de lease sempre cresce',
  'no-overlap': 'Nenhuma tentativa sobreposta',
  'final-result': 'Toda execução termina com o resultado certo',
  integrity: 'Banco íntegro (integrity_check)',
  'unexpected-failure': 'Nenhuma falha além das provocadas',
} as const;

export type Rule = keyof typeof RULES;

export interface Violation {
  readonly rule: Rule;
  readonly message: string;
  readonly executionId?: string;
}

export interface Stats {
  readonly executions: number;
  readonly completedSteps: number;
  readonly effects: number;
  /** Passos que dispararam o efeito mais de uma vez. */
  readonly repeatedSteps: number;
  /** Efeitos de um worker que já tinha perdido o lease. O token protege o banco, não o mundo externo (ADR 0003). */
  readonly staleEffects: number;
  /** Tentativas encerradas porque o lease venceu, por queda ou por travamento. */
  readonly expiredLeases: number;
  /** Tentativas que registraram a própria falha. */
  readonly recordedFailures: number;
  /** Vezes em que um worker vivo foi barrado por ter perdido o lease. */
  readonly lostLeases: number;
  readonly busyWarnings: number;
}

export interface Verdict {
  readonly violations: readonly Violation[];
  readonly stats: Stats;
}

/** Nome da falha que os testes provocam nos passos. */
export const INJECTED_ERROR = 'InjectedError';

const LEASE_EXPIRED = 'LeaseExpiredError';

/**
 * Confronta o log de efeitos com o histórico do banco.
 *
 * A comparação usa posições do histórico e tokens, e não horários, porque dois processos podem gravar no mesmo
 * milissegundo. Dados ausentes também são violação: um log vazio não prova nada.
 */
export function verify({ inputs, executions, journal, exits, corruption }: Evidence): Verdict {
  const violations: Violation[] = corruption.map((message) => ({ rule: 'integrity', message }));
  const effects = journal.filter((entry) => entry.type === 'effect');

  const inputsById = new Map(inputs.map((input) => [input.id, input]));
  const storedIds = new Set(executions.map((execution) => execution.id));
  for (const { id } of inputs) {
    if (!storedIds.has(id)) violations.push({ rule: 'final-result', executionId: id, message: 'não existe no banco' });
  }
  for (const { executionId } of effects) {
    if (storedIds.has(executionId)) continue;
    violations.push({ rule: 'effects-match-history', executionId, message: 'há efeito, mas a execução não existe' });
  }

  const journalById = groupBy(
    journal.filter((entry) => 'executionId' in entry),
    (entry) => entry.executionId,
  );
  for (const execution of executions) {
    const report = (rule: Rule, message: string) => violations.push({ rule, executionId: execution.id, message });
    const input = inputsById.get(execution.id);
    if (input === undefined) report('final-result', 'ninguém pediu esta execução');
    else verifyResult(execution, input, report);
    verifyHistory(execution, journalById.get(execution.id) ?? [], report);
  }

  const effectsByStep = groupBy(effects, ({ executionId, stepKey }) => JSON.stringify([executionId, stepKey]));
  verifyKeys(effectsByStep, violations);
  verifyWarnings(journal, violations);
  for (const exit of exits.filter((candidate) => !isExpectedExit(candidate))) {
    const message = `o worker ${exit.worker} saiu com código ${exit.code} e sinal ${exit.signal}. ${exit.stderr}`.trim();
    violations.push({ rule: 'unexpected-failure', message });
  }

  const count = <T>(items: readonly T[], matches: (item: T) => boolean) => items.filter(matches).length;
  const events = executions.flatMap((execution) => execution.events);
  const failures = events.filter((event) => event.type === 'ATTEMPT_FAILED').map(({ payload }) => failureName(payload));
  return {
    violations,
    stats: {
      executions: count(executions, ({ status }) => status === 'COMPLETED'),
      completedSteps: count(events, ({ type }) => type === 'STEP_COMPLETED'),
      effects: effects.length,
      repeatedSteps: count([...effectsByStep.values()], (sameStep) => sameStep.length > 1),
      staleEffects: count(effects, ({ token, ownerToken }) => token < ownerToken),
      expiredLeases: count(failures, (name) => name === LEASE_EXPIRED),
      recordedFailures: count(failures, (name) => name !== LEASE_EXPIRED),
      lostLeases: count(journal, (entry) => entry.type === 'warning' && entry.name === 'LeaseLostError'),
      busyWarnings: count(journal, (entry) => entry.type === 'warning' && isBusyWarning(entry.name)),
    },
  };
}

/** Um worker nunca termina sozinho: a única saída normal é o `SIGKILL` enviado pelo teste. */
export function isExpectedExit({ killed, signal }: WorkerExit): boolean {
  return killed && signal === 'SIGKILL';
}

type Report = (rule: Rule, message: string) => void;

function verifyResult(execution: StoredExecution, input: PedidoInput, report: Report): void {
  const { status, leaseExpiresAt, events } = execution;
  if (status !== 'COMPLETED') report('final-result', `terminou o teste com status ${status}`);
  if (leaseExpiresAt !== null) report('final-result', 'terminou o teste com o lease preso');

  const last = events.at(-1);
  if (last?.type !== 'WORKFLOW_COMPLETED') {
    report('final-result', `o último evento é ${last?.type ?? 'nenhum'}`);
  } else if (last.payload !== String(expectedOutput(input))) {
    report('final-result', `o resultado é ${last.payload}, e deveria ser ${expectedOutput(input)}`);
  }

  const completed = events.filter((event) => event.type === 'STEP_COMPLETED').map((event) => event.stepKey);
  if (completed.join() !== STEPS.join()) report('final-result', `os passos concluídos são [${completed.join(', ')}]`);
}

interface Attempt {
  readonly token: number;
  /** Ausente enquanto a tentativa está em andamento. */
  end?: { readonly failure?: string; readonly at: number };
}

/** Refaz as tentativas a partir do histórico e confere se cada efeito cabe exatamente nelas. */
function verifyHistory(execution: StoredExecution, journal: readonly JournalEntry[], report: Report): void {
  const { events, leaseToken } = execution;
  const effects = journal.filter((entry) => entry.type === 'effect');
  const effectsByStart = groupBy(effects, (effect) => effect.startedSeq);
  // Só vale a devolução de quem ainda tinha o lease: a de um worker atrasado não encerra a tentativa de ninguém.
  const released = new Set(journal.flatMap((entry) => (entry.type === 'release' && entry.held ? [entry.token] : [])));

  const attempts = new Map<number, Attempt>();
  /** Token da tentativa que gravou cada posição. */
  const tokenAt = new Map<number, number>();
  const lastStart = new Map<string | null, number>();
  const completions = new Map<string | null, number>();
  let current: Attempt | undefined;

  for (const [index, event] of events.entries()) {
    const { seq, type, stepKey, payload, createdAt } = event;
    if (seq !== index + 1) report('gapless-seq', `o evento na posição ${index + 1} tem seq ${seq}`);

    if (type === 'ATTEMPT_STARTED') {
      if (current !== undefined && current.end === undefined && !released.has(current.token)) {
        report('no-overlap', `seq ${seq}: começou uma tentativa sem a do token ${current.token} ter terminado`);
      }
      const { leaseToken: token } = JSON.parse(payload ?? '{}') as { leaseToken: number };
      const previous = current?.token ?? 0;
      // Cada aquisição soma um e grava este evento. Um salto seria uma aquisição sem registro.
      if (token !== previous + 1) report('token-grows', `seq ${seq}: o token foi de ${previous} para ${token}`);
      current = { token };
      attempts.set(token, current);
    } else if (type !== 'WORKFLOW_STARTED') {
      if (current === undefined || current.end !== undefined) {
        report('no-overlap', `seq ${seq}: ${type} fora de qualquer tentativa`);
      } else if (type === 'ATTEMPT_FAILED') {
        current.end = { failure: failureName(payload), at: createdAt };
      } else if (type === 'WORKFLOW_COMPLETED') {
        current.end = { at: createdAt };
      }
    }
    if (current !== undefined) tokenAt.set(seq, current.token);

    if (type === 'STEP_STARTED' || type === 'STEP_COMPLETED') {
      if (completions.has(stepKey)) {
        report('completed-step-reran', `seq ${seq}: ${type} de "${stepKey}", concluído em ${completions.get(stepKey)}`);
      }
      if (type === 'STEP_STARTED') {
        lastStart.set(stepKey, seq);
      } else {
        completions.set(stepKey, seq);
        if (!effectsByStart.has(lastStart.get(stepKey) ?? 0)) {
          report('effects-match-history', `seq ${seq}: "${stepKey}" foi concluído sem nenhum efeito registrado`);
        }
      }
    }
    if (type === 'ATTEMPT_FAILED' && ![LEASE_EXPIRED, INJECTED_ERROR].includes(failureName(payload))) {
      report('unexpected-failure', `seq ${seq}: a tentativa falhou com ${payload}`);
    }
  }
  if (leaseToken !== (current?.token ?? 0)) {
    report('token-grows', `o token da fila é ${leaseToken}, e o da última tentativa é ${current?.token ?? 0}`);
  }

  for (const sameStart of effectsByStart.values()) {
    if (sameStart.length > 1) {
      report('effects-match-history', `o STEP_STARTED de seq ${sameStart[0]?.startedSeq} gerou ${sameStart.length} efeitos`);
    }
  }
  for (const effect of effects) {
    const { stepKey, token, startedSeq, ownerToken, leaseExpiresAt } = effect;
    const name = `efeito de "${stepKey}" com token ${token}`;

    const start = events.find((event) => event.seq === startedSeq);
    if (start?.type !== 'STEP_STARTED' || start.stepKey !== stepKey || tokenAt.get(startedSeq) !== token) {
      report('effects-match-history', `${name}: não há STEP_STARTED correspondente em seq ${startedSeq}`);
    }
    if (ownerToken < token) report('token-grows', `${name}: a execução constava com o token ${ownerToken}`);
    if (effect.alreadyCompleted && !isStale(effect, tokenAt.get(completions.get(stepKey) ?? 0))) {
      report('completed-step-reran', `${name}: o passo já estava concluído, e o worker ainda era o dono`);
    }
    // O prazo visto no efeito só pode ter aumentado depois: vencer antes dele é tomar o lease de um dono vivo.
    const end = attempts.get(token)?.end;
    if (ownerToken === token && end?.failure === LEASE_EXPIRED && end.at < (leaseExpiresAt ?? 0)) {
      report('no-overlap', `${name}: o lease foi tomado ${(leaseExpiresAt ?? 0) - end.at} ms antes de vencer`);
    }
  }
  for (const entry of journal) {
    if (entry.type !== 'failed') continue;
    const end = attempts.get(entry.token)?.end;
    if (end?.failure === undefined || end.failure === LEASE_EXPIRED) {
      report('no-overlap', `o worker com token ${entry.token} registrou uma falha em uma tentativa que não era dele`);
    }
  }
}

/** O efeito veio de quem já não era o dono: o passo foi concluído por um token maior, que já estava em vigor. */
function isStale({ token, ownerToken }: EffectEntry, completedBy: number | undefined): boolean {
  return completedBy !== undefined && token < completedBy && completedBy <= ownerToken;
}

function verifyKeys(effectsByStep: ReadonlyMap<string, readonly EffectEntry[]>, violations: Violation[]): void {
  const owners = new Map<string, string>();
  for (const [step, sameStep] of effectsByStep) {
    const executionId = sameStep[0]?.executionId ?? '';
    const keys = new Set(sameStep.map((effect) => effect.idempotencyKey));
    if (keys.size > 1) {
      violations.push({ rule: 'idempotency-key', executionId, message: `${step} usou ${keys.size} chaves diferentes` });
    }
    for (const key of keys) {
      const owner = owners.get(key);
      if (owner !== undefined) {
        violations.push({ rule: 'idempotency-key', executionId, message: `${step} usou a mesma chave que ${owner}` });
      }
      owners.set(key, step);
    }
  }
}

function verifyWarnings(journal: readonly JournalEntry[], violations: Violation[]): void {
  for (const entry of journal) {
    if (entry.type !== 'warning' || entry.name === 'LeaseLostError' || isBusyWarning(entry.name)) continue;
    const message = `o worker avisou ${entry.name}: ${entry.message}`;
    // Quem tem o lease é o único a gravar, então um conflito significa que dois se consideravam donos.
    const rule = entry.name === 'HistoryConflictError' ? 'no-overlap' : 'unexpected-failure';
    violations.push({ rule, message });
  }
}

/** `StoreBusyError` vem das gravações, e `SQLITE_BUSY`, da consulta à fila. */
function isBusyWarning(name: string): boolean {
  return name === 'StoreBusyError' || name.startsWith('SQLITE_BUSY');
}

function failureName(payload: string | null): string {
  return (JSON.parse(payload ?? '{}') as { error?: { name?: string } }).error?.name ?? 'desconhecida';
}

function groupBy<K, T>(items: readonly T[], keyOf: (item: T) => K): Map<K, T[]> {
  const groups = new Map<K, T[]>();
  for (const item of items) {
    const key = keyOf(item);
    const group = groups.get(key);
    if (group === undefined) groups.set(key, [item]);
    else group.push(item);
  }
  return groups;
}
