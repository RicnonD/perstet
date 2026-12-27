import { isDeepStrictEqual } from 'node:util';
import type {
  AcquiredEntry,
  EffectEntry,
  Evidence,
  InsistenceEntry,
  JournalEntry,
  ProcessExit,
  StoredEvent,
  StoredExecution,
  StoredSignal,
} from './evidence.js';
import { expectedOutput, type PedidoInput, SIGNAL_KEY, SLEEP_KEY, STEPS, versionOf } from './pedido.js';

/** As garantias do motor, com o texto usado no relatório. */
export const RULES = {
  'completed-step-reran': 'Passo concluído nunca roda de novo',
  'idempotency-key': 'Passo repetido usa sempre a mesma chave de idempotência',
  'effects-match-history': 'Efeitos e histórico contam a mesma história',
  'gapless-seq': 'Histórico sem lacunas',
  'token-grows': 'Token de lease sempre cresce',
  'no-overlap': 'Nenhuma tentativa sobreposta',
  'wait-on-time': 'Nenhuma espera termina antes da hora',
  'signal-delivered': 'Todo sinal aceito chega ao workflow',
  'wait-once': 'Nenhuma espera ou sinal é consumido duas vezes',
  'known-version': 'Nenhum worker pega uma versão que não conhece',
  'own-version': 'Toda execução roda só na versão em que nasceu',
  'final-result': 'Toda execução termina com o resultado certo',
  'purge-on-time': 'Limpeza só alcança quem terminou há mais tempo que o prazo',
  'purge-whole': 'Limpeza apaga o histórico inteiro ou nada',
  'never-runs-again': 'Execução terminada ou limpa não roda de novo, e o ID continua ocupado',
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
  /** Vezes em que uma execução soltou o lease para esperar. */
  readonly suspensions: number;
  /** Execuções suspensas que voltaram à fila antes do prazo, por causa de um sinal. */
  readonly wokenBySignal: number;
  /** Sinais aceitos antes de o workflow chegar à espera. */
  readonly earlySignals: number;
  /** Esperas por sinal encerradas pelo prazo. */
  readonly timeouts: number;
  readonly duplicateSignals: number;
  readonly lateSignals: number;
  /** Esperas em que o lease venceu entre o começo e o fim: o worker caiu ou travou antes de suspender ou ao acordar. */
  readonly interruptedWaits: number;
  /** Execuções concluídas na versão nova. */
  readonly newVersion: number;
  /** Execuções que ficaram na fila enquanto um worker que não conhecia a versão delas pegava outra. */
  readonly passedOver: number;
  /** Execuções que passaram por workers com conjuntos diferentes de versões, como acontece em uma atualização. */
  readonly handedOver: number;
  /** Execuções que terminaram o teste com o histórico apagado. */
  readonly purged: number;
  /** Execuções concluídas que terminaram o teste com o histórico no banco. */
  readonly kept: number;
  /** Limpezas que se mataram no meio de uma transação. */
  readonly interruptedPurges: number;
  /** Chamadas feitas a uma execução que já constava como limpa. */
  readonly purgedInsistences: number;
}

export interface Verdict {
  readonly violations: readonly Violation[];
  readonly stats: Stats;
}

/** Nome da falha que os testes provocam nos passos. */
export const INJECTED_ERROR = 'InjectedError';

const LEASE_EXPIRED = 'LeaseExpiredError';

/**
 * Confronta o log de efeitos com o histórico do banco. O que uma limpeza apagou volta do log dela, para que uma execução
 * limpa passe pelas mesmas regras que as outras.
 *
 * A comparação usa posições do histórico e tokens, e não horários, porque dois processos podem gravar no mesmo
 * milissegundo. Dados ausentes também são violação: um log vazio não prova nada.
 */
export function verify({ inputs, executions: stored, signals, journal, exits, corruption }: Evidence): Verdict {
  const violations: Violation[] = corruption.map((message) => ({ rule: 'integrity', message }));
  const effects = journal.filter((entry) => entry.type === 'effect');

  const inputsById = new Map(inputs.map((input) => [input.id, input]));
  const storedIds = new Set(stored.map((execution) => execution.id));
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
  for (const [executionId, entries] of journalById) {
    if (storedIds.has(executionId) || !entries.some(({ type }) => type === 'erasing')) continue;
    violations.push({ rule: 'purge-whole', executionId, message: 'a linha da execução sumiu junto com o histórico' });
  }

  const signalsById = groupBy(signals, ({ executionId }) => executionId);
  const waits: WaitStats[] = [];
  const executions: StoredExecution[] = [];
  for (const row of stored) {
    const report = (rule: Rule, message: string) => violations.push({ rule, executionId: row.id, message });
    const input = inputsById.get(row.id);
    const entries = journalById.get(row.id) ?? [];
    const history = restoreHistory(row, signalsById.get(row.id) ?? [], entries, report);
    const execution = { ...row, events: history.events };
    executions.push(execution);
    if (input === undefined) report('final-result', 'ninguém pediu esta execução');
    else {
      verifyResult(execution, input, entries, report);
      waits.push(...verifyWaits(execution, input, entries, history.signals, report));
      verifyVersions(execution, versionOf(input), entries, report);
      verifyInsistences(input, entries, report);
    }
    verifyHistory(execution, entries, report);
    verifyPurge(execution, entries, report);
  }

  const effectsByStep = groupBy(effects, ({ executionId, stepKey }) => JSON.stringify([executionId, stepKey]));
  verifyKeys(effectsByStep, violations);
  verifyWarnings(journal, violations);
  for (const exit of exits.filter((candidate) => !isExpectedExit(candidate))) {
    const message = `o processo "${exit.name}" saiu com código ${exit.code} e sinal ${exit.signal}. ${exit.stderr}`.trim();
    violations.push({ rule: 'unexpected-failure', message });
  }

  const count = <T>(items: readonly T[], matches: (item: T) => boolean) => items.filter(matches).length;
  const events = executions.flatMap((execution) => execution.events);
  const acquisitions = journal.filter((entry) => entry.type === 'acquired');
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
      suspensions: count(events, ({ type }) => type === 'ATTEMPT_SUSPENDED'),
      wokenBySignal: count(waits, (wait) => wait.wokenBySignal),
      earlySignals: count(waits, (wait) => wait.earlySignal),
      timeouts: count(waits, (wait) => wait.timedOut),
      duplicateSignals: count(journal, (entry) => entry.type === 'signal' && entry.outcome === 'duplicate'),
      lateSignals: count(journal, (entry) => entry.type === 'signal' && entry.outcome === 'late'),
      interruptedWaits: count(waits, (wait) => wait.interrupted),
      newVersion: count(executions, ({ status, workflowVersion }) => status === 'COMPLETED' && workflowVersion > 1),
      passedOver: count(executions, (execution) => wasPassedOver(execution, acquisitions)),
      handedOver: count([...groupBy(acquisitions, ({ executionId }) => executionId).values()], (sameExecution) =>
        sameExecution.some(({ versions }) => !isDeepStrictEqual(versions, sameExecution[0]?.versions)),
      ),
      purged: count(executions, ({ purgedAt }) => purgedAt !== null),
      kept: count(executions, ({ status, purgedAt }) => status === 'COMPLETED' && purgedAt === null),
      interruptedPurges: count(exits, ({ crashed }) => crashed),
      purgedInsistences: count(journal, (entry) => entry.type === 'insistence' && entry.purgedBefore),
    },
  };
}

/**
 * Nenhum processo termina sozinho. A única saída normal é o `SIGKILL`, enviado pelo teste ou por ele mesmo, depois de
 * anotar a queda. Quem se mata no Windows sai com o código 1.
 */
export function isExpectedExit({ killed, crashed, code, signal }: ProcessExit): boolean {
  return ((killed || crashed) && signal === 'SIGKILL') || (crashed && code === 1);
}

type Report = (rule: Rule, message: string) => void;

interface History {
  readonly events: readonly StoredEvent[];
  readonly signals: readonly StoredSignal[];
}

/**
 * Refaz o histórico com o que está no banco e com o que as limpezas anotaram antes de apagar. Se uma delas morreu antes do
 * commit, a mesma linha aparece também no banco ou no log de outra, e as cópias precisam ser iguais.
 */
function restoreHistory(
  { id, purgedAt, events: storedEvents }: StoredExecution,
  storedSignals: readonly StoredSignal[],
  journal: readonly JournalEntry[],
  report: Report,
): History {
  const events = new Map(storedEvents.map((event) => [event.seq, event]));
  const signals = new Map(storedSignals.map((signal) => [signal.key, signal]));
  const restore = <K, T>(rows: Map<K, T>, key: K, row: T) => {
    const copy = rows.get(key);
    if (copy === undefined) rows.set(key, row);
    else if (!isDeepStrictEqual(copy, row)) {
      report('purge-whole', `há duas versões da mesma linha: ${JSON.stringify(copy)} e ${JSON.stringify(row)}`);
    }
  };

  const rowsBy = new Map<number, Set<string | number>>();
  for (const entry of journal) {
    if (entry.type !== 'erasing') continue;
    if ('event' in entry) restore(events, entry.event.seq, entry.event);
    else restore(signals, entry.signal.key, { executionId: id, ...entry.signal });
    const rows = rowsBy.get(entry.purger) ?? new Set();
    rowsBy.set(entry.purger, rows.add('event' in entry ? entry.event.seq : entry.signal.key));
  }

  const left = storedEvents.length + storedSignals.length;
  const total = events.size + signals.size;
  if (purgedAt === null) {
    if (total > left) report('purge-whole', `${total - left} linhas sumiram, mas a execução não está marcada como limpa`);
  } else {
    if (left > 0) {
      report('purge-whole', `sobraram ${storedEvents.length} eventos e ${storedSignals.length} sinais depois da limpeza`);
    }
    // Uma só transação apaga tudo, então quem a confirmou anotou todas as linhas.
    if (![...rowsBy.values()].some((rows) => rows.size === total)) {
      report('purge-whole', 'nenhuma limpeza anotou sozinha o histórico inteiro');
    }
  }
  return { events: [...events.values()].sort((a, b) => a.seq - b.seq), signals: [...signals.values()] };
}

/** Confere quem as limpezas alcançaram, inclusive as que morreram antes do commit, e se algo foi gravado depois delas. */
function verifyPurge(
  { status, purgedAt, events }: StoredExecution,
  journal: readonly JournalEntry[],
  report: Report,
): void {
  const erasing = journal.filter((entry) => entry.type === 'erasing');
  if (purgedAt === null && erasing.length === 0) return;
  if (purgedAt !== null && status !== 'COMPLETED') report('purge-on-time', `foi limpa, mas está com status ${status}`);

  const finishedAt = events.find(({ type }) => type === 'WORKFLOW_COMPLETED')?.createdAt;
  if (finishedAt === undefined) {
    report('purge-on-time', 'uma limpeza alcançou uma execução que não terminou');
  } else {
    // O prazo é fixado antes de a limpeza marcar ou apagar qualquer coisa. No instante exato dele, a execução ainda fica.
    const early = erasing.find(({ at, olderThanMs }) => at - finishedAt <= olderThanMs);
    if (early !== undefined) {
      const { purger, at, olderThanMs } = early;
      report('purge-on-time', `a limpeza ${purger} ia apagar ${at - finishedAt} ms depois do fim, com prazo de ${olderThanMs}`);
    }
    const olderThanMs = Math.min(...erasing.map((entry) => entry.olderThanMs));
    if (purgedAt !== null && purgedAt - finishedAt <= olderThanMs) {
      report('purge-on-time', `foi marcada ${purgedAt - finishedAt} ms depois do fim, com prazo de ${olderThanMs}`);
    }
  }

  for (const { seq, type, createdAt } of events) {
    if (purgedAt !== null && createdAt >= purgedAt) report('never-runs-again', `seq ${seq}: ${type} depois da limpeza`);
  }
}

type Answers = Readonly<Record<InsistenceEntry['call'], string>>;

/** O que o motor responde sobre uma execução limpa (ADR 0010). */
const PURGED_ANSWERS: Answers = {
  runExecution: 'HistoryPurgedError',
  startExecution: 'ExecutionAlreadyExistsError',
  sendSignal: 'SignalTooLateError',
};

/** Confere o que o motor respondeu a quem insistiu em uma execução terminada. */
function verifyInsistences(input: PedidoInput, journal: readonly JournalEntry[], report: Report): void {
  const [signal] = acceptedSignals(journal);
  const answers: Answers = {
    runExecution: String(expectedOutput(input, signal?.value)),
    startExecution: 'ExecutionAlreadyExistsError',
    sendSignal: signal === undefined ? 'SignalTooLateError' : 'duplicate',
  };
  for (const entry of journal) {
    if (entry.type !== 'insistence') continue;
    const { call, answer, purgedBefore, purgedAfter, ran } = entry;
    // Se a limpeza passou durante a chamada, valem as duas respostas.
    const expected = [...(purgedBefore ? [] : [answers[call]]), ...(purgedAfter ? [PURGED_ANSWERS[call]] : [])];
    if (!expected.includes(answer)) {
      report('never-runs-again', `${call} respondeu ${answer}, e deveria ser ${expected.join(' ou ')}`);
    }
    if (ran.length > 0) report('never-runs-again', `${call} fez rodar [${ran.join(', ')}]`);
  }
}

function verifyResult(
  execution: StoredExecution,
  input: PedidoInput,
  journal: readonly JournalEntry[],
  report: Report,
): void {
  const { status, leaseExpiresAt, events } = execution;
  if (status !== 'COMPLETED') report('final-result', `terminou o teste com status ${status}`);
  if (leaseExpiresAt !== null) report('final-result', 'terminou o teste com o lease preso');

  const expected = expectedOutput(input, acceptedSignals(journal)[0]?.value);
  const last = events.at(-1);
  if (last?.type !== 'WORKFLOW_COMPLETED') {
    report('final-result', `o último evento é ${last?.type ?? 'nenhum'}`);
  } else if (last.payload !== String(expected)) {
    report('final-result', `o resultado é ${last.payload}, e deveria ser ${expected}`);
  }

  const completed = events.filter((event) => event.type === 'STEP_COMPLETED').map((event) => event.stepKey);
  if (completed.join() !== STEPS[versionOf(input)].join()) report('final-result', `os passos concluídos são [${completed.join(', ')}]`);
}

function acceptedSignals(journal: readonly JournalEntry[]) {
  return journal.filter((entry) => entry.type === 'signal').filter(({ outcome }) => outcome === 'accepted');
}

/** Confere quem pegou a execução e com que código ela rodou. */
function verifyVersions(
  { workflowVersion, events }: StoredExecution,
  version: number,
  journal: readonly JournalEntry[],
  report: Report,
): void {
  if (workflowVersion !== version) {
    report('own-version', `foi criada na versão ${version}, mas está no banco como ${workflowVersion}`);
  }
  const owners = new Set<number>();
  for (const entry of journal) {
    if (entry.type === 'effect' && entry.version !== version) {
      report('own-version', `"${entry.stepKey}" rodou com o código da versão ${entry.version}, e não da ${version}`);
    }
    if (entry.type !== 'acquired') continue;
    owners.add(entry.token);
    if (!entry.versions.includes(version)) {
      const known = entry.versions.join(', ');
      report('known-version', `o token ${entry.token} foi para um worker que só conhece [${known}], e não a ${version}`);
    }
  }

  // Quem gravou alguma coisa já tinha anotado que pegou a execução. O lease vencido é gravado pelo dono seguinte.
  let token = 0;
  for (const { seq, type, payload } of events) {
    if (type === 'ATTEMPT_STARTED') token = (JSON.parse(payload ?? '{}') as { leaseToken: number }).leaseToken;
    else if (type !== 'WORKFLOW_STARTED' && !owners.has(token)) {
      if (type === 'ATTEMPT_FAILED' && failureName(payload) === LEASE_EXPIRED) continue;
      report('known-version', `seq ${seq}: ${type} com o token ${token}, que nenhum worker anotou`);
    }
  }
}

/** Compara horários de processos diferentes, o que basta para contar, mas não para reprovar. */
function wasPassedOver({ workflowVersion, events }: StoredExecution, acquisitions: readonly AcquiredEntry[]): boolean {
  const createdAt = events[0]?.createdAt ?? Number.POSITIVE_INFINITY;
  const takenAt = events.find(({ type }) => type === 'ATTEMPT_STARTED')?.createdAt ?? Number.POSITIVE_INFINITY;
  return acquisitions.some(({ versions, at }) => !versions.includes(workflowVersion) && at >= createdAt && at < takenAt);
}

interface WaitStats {
  readonly wokenBySignal: boolean;
  readonly earlySignal: boolean;
  readonly timedOut: boolean;
  readonly interrupted: boolean;
}

/** Confere cada espera contra o que o workflow anotou ao passar por ela e o que quem enviou os sinais anotou. */
function verifyWaits(
  execution: StoredExecution,
  { esperas }: PedidoInput,
  journal: readonly JournalEntry[],
  storedSignals: readonly StoredSignal[],
  report: Report,
): WaitStats[] {
  const accepted = acceptedSignals(journal);
  if (accepted.length > 1) report('wait-once', `${accepted.length} sinais foram aceitos para a mesma espera`);
  const sent = accepted.map(({ key, value }) => `${key}=${value}`).join();
  const stored = storedSignals.map(({ key, payload }) => `${key}=${payload}`).join();
  if (sent !== stored) report('signal-delivered', `o motor aceitou [${sent}], mas o banco guarda [${stored}]`);
  if (esperas === undefined) return [];

  return [
    verifyWait(execution, SLEEP_KEY, esperas.separacaoMs, journal, report),
    verifyWait(execution, SIGNAL_KEY, esperas.prazoMs, journal, report),
  ].filter((stats) => stats !== undefined);
}

function verifyWait(
  { events }: StoredExecution,
  key: string,
  durationMs: number,
  journal: readonly JournalEntry[],
  report: Report,
): WaitStats | undefined {
  const [started, completed] = (['WAIT_STARTED', 'WAIT_COMPLETED'] as const).map((type) => {
    const found = events.filter((event) => event.type === type && event.stepKey === key);
    if (found.length === 0) report('signal-delivered', `falta ${type} de "${key}" no histórico`);
    if (found.length > 1) report('wait-once', `há ${found.length} ${type} de "${key}" no histórico`);
    return found[0];
  });
  const log = journal.filter((entry) => entry.type === 'wait').filter((entry) => entry.key === key);
  const passages = log.filter(({ moment }) => moment === 'after');
  if (passages.length === 0) report('signal-delivered', `o workflow nunca passou de "${key}"`);
  if (started === undefined || completed === undefined) return undefined;
  const { until } = JSON.parse(started.payload ?? '{}') as { until: number };

  // O workflow chegou à espera antes de a hora ser calculada, então ela não pode ser menor que isto.
  const reachedAt = Math.min(...log.filter(({ moment }) => moment === 'before').map(({ at }) => at));
  if (!(until >= reachedAt + durationMs)) {
    report('wait-on-time', `"${key}" ia até ${until}, mas começou em ${reachedAt} e dura ${durationMs} ms`);
  }

  const [signal] = key === SIGNAL_KEY ? acceptedSignals(journal) : [];
  for (const { at, result } of passages) {
    if (result?.received !== true && at < until) {
      report('wait-on-time', `o workflow passou de "${key}" ${until - at} ms antes da hora`);
    }
    if (!isDeepStrictEqual(result, passages[0]?.result)) {
      report('wait-once', `"${key}" devolveu ${JSON.stringify(passages[0]?.result)} e depois ${JSON.stringify(result)}`);
    }
    if (key !== SIGNAL_KEY) continue;
    const expected = signal === undefined ? { received: false } : { received: true, value: signal.value };
    if (!isDeepStrictEqual(result, expected)) {
      report('signal-delivered', `"${key}" devolveu ${JSON.stringify(result)}, e deveria ser ${JSON.stringify(expected)}`);
    }
  }

  let wokenBySignal = false;
  const span = events.filter(({ seq }) => seq > started.seq && seq < completed.seq);
  for (const [index, { type }] of span.entries()) {
    const next = span[index + 1];
    if (type !== 'ATTEMPT_SUSPENDED' || next === undefined || next.createdAt >= until) continue;
    if (signal !== undefined && signal.sentAt <= next.createdAt) wokenBySignal = true;
    else report('wait-on-time', `seq ${next.seq}: a execução voltou à fila ${until - next.createdAt} ms antes da hora`);
  }
  if (key === SIGNAL_KEY) verifyDeadline(journal, started, until, events, report);

  return {
    wokenBySignal,
    earlySignal: signal !== undefined && signal.answeredAt < started.createdAt,
    timedOut: passages[0]?.result?.received === false,
    interrupted: span.some(({ type, payload }) => type === 'ATTEMPT_FAILED' && failureName(payload) === LEASE_EXPIRED),
  };
}

/** Um sinal é aceito até o prazo e recusado a partir dele, tenha ou não algum worker notado que venceu. */
function verifyDeadline(
  journal: readonly JournalEntry[],
  started: StoredEvent,
  until: number,
  events: readonly StoredEvent[],
  report: Report,
): void {
  const finishedAt = events.find(({ type }) => type === 'WORKFLOW_COMPLETED')?.createdAt ?? Number.POSITIVE_INFINITY;
  for (const entry of journal) {
    if (entry.type !== 'signal') continue;
    if (entry.outcome === 'accepted' && entry.sentAt >= until && entry.sentAt > started.createdAt) {
      report('signal-delivered', `um sinal foi aceito ${entry.sentAt - until} ms depois do prazo`);
    }
    if (entry.outcome === 'late' && entry.answeredAt < Math.min(until, finishedAt)) {
      report('signal-delivered', `um sinal foi recusado ${until - entry.answeredAt} ms antes do prazo`);
    }
  }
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
      } else if (type === 'WORKFLOW_COMPLETED' || type === 'ATTEMPT_SUSPENDED') {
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
    const stale = isStale(effect, tokenAt.get(completions.get(stepKey) ?? 0));
    if (effect.alreadyCompleted && !stale) {
      report('completed-step-reran', `${name}: o passo já estava concluído, e o worker ainda era o dono`);
    }
    if (effect.purged && !stale) {
      report('never-runs-again', `${name}: o histórico já tinha sido apagado, e o worker ainda era o dono`);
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
export function isBusyWarning(name: string): boolean {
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
