import type { Payload } from '../core/serialization.js';
import type { ExecutionEvent } from '../core/store.js';
import type { Wait } from '../core/wait.js';
import type { SignalResult } from '../core/workflow.js';
import type { DeadLetter, ExecutionDetails, ExecutionSummary, TimelineEntry } from '../store/sqlite-reader.js';
import type { AttemptFailed, AttemptStarted, Failure } from '../worker/queue.js';

/** Tamanho a partir do qual payloads e mensagens de erro são cortados. */
const MAX_TEXT = 200;
const STATUSES = ['PENDING', 'COMPLETED', 'DEAD_LETTER'] as const;
/**
 * Tempo na fila a partir do qual uma versão sem nada em andamento é citada como parada. Um worker livre consulta a fila a
 * cada segundo, por padrão, então 1 minuto não é uma demora normal.
 */
const STALLED_AFTER_MS = 60_000;

export function formatExecutions(executions: readonly ExecutionSummary[], now: number): string {
  if (executions.length === 0) return 'Nenhuma execução neste banco.';

  const totals = STATUSES.map((status) => ({
    status,
    count: executions.filter((execution) => execution.status === status).length,
  }));
  const summary = totals.filter(({ count }) => count > 0).map(({ status, count }) => `${count} ${status}`);
  const versions = summarizeVersions(executions, now);
  // As limpas já terminaram e podem ser milhares: na lista, esconderiam as que ainda importam.
  const listed = executions.filter(({ purgedAt }) => purgedAt === null);
  return [
    ...formatList(listed, now),
    ...formatVersions(versions),
    '',
    `${plural(executions.length, 'execução', 'execuções')}: ${summary.join(', ')}.`,
    ...formatPurged(executions.length - listed.length),
    ...formatStalled(versions, now),
  ].join('\n');
}

function formatList(executions: readonly ExecutionSummary[], now: number): string[] {
  if (executions.length === 0) return [];
  return [
    ...formatTable([
      ['EXECUÇÃO', 'WORKFLOW', 'VERSÃO', 'CRIADA EM (UTC)', 'ESTADO'],
      ...executions.map((execution) => [
        escapeControl(execution.id),
        escapeControl(execution.workflowName),
        String(execution.workflowVersion),
        formatTime(execution.createdAt),
        formatStatus(execution, now),
      ]),
    ]),
    '',
  ];
}

function formatPurged(count: number): string[] {
  if (count === 0) return [];
  const purged = plural(count, 'execução', 'execuções');
  return [`Fora da lista: ${purged} COMPLETED com o histórico apagado. Para conferir um ID, use inspect com ele.`];
}

/** As execuções de uma versão de um workflow, contadas pelo que falta para cada uma andar. */
interface VersionSummary {
  readonly workflowName: string;
  readonly version: number;
  ready: number;
  running: number;
  waiting: number;
  deadLetter: number;
  completed: number;
  /** Desde quando a mais antiga da fila está pronta. Ausente se a fila está vazia. */
  readySince?: number;
}

function summarizeVersions(executions: readonly ExecutionSummary[], now: number): VersionSummary[] {
  const summaries = new Map<string, VersionSummary>();
  for (const execution of executions) {
    const { workflowName, workflowVersion: version, status, leaseExpiresAt } = execution;
    const key = JSON.stringify([workflowName, version]);
    const summary = summaries.get(key) ?? {
      workflowName,
      version,
      ready: 0,
      running: 0,
      waiting: 0,
      deadLetter: 0,
      completed: 0,
    };
    summaries.set(key, summary);

    const since = readySince(execution, now);
    if (status === 'COMPLETED') summary.completed++;
    else if (status === 'DEAD_LETTER') summary.deadLetter++;
    else if (since !== undefined) {
      summary.ready++;
      summary.readySince = Math.min(summary.readySince ?? since, since);
    } else if (leaseExpiresAt !== null) summary.running++;
    else summary.waiting++;
  }
  return [...summaries.values()].sort(
    (a, b) => compareText(a.workflowName, b.workflowName) || a.version - b.version,
  );
}

/**
 * Desde quando qualquer worker poderia pegar a execução, ou `undefined` se ela não está pronta. Se o dono parou de renovar
 * o lease, conta do vencimento: até ali, ela estava em andamento.
 */
function readySince({ status, nextAttemptAt, leaseExpiresAt }: ExecutionSummary, now: number): number | undefined {
  if (status !== 'PENDING') return undefined;
  const since = leaseExpiresAt ?? nextAttemptAt;
  return since <= now ? since : undefined;
}

function formatVersions(versions: readonly VersionSummary[]): string[] {
  return formatTable([
    ['WORKFLOW', 'VERSÃO', 'NA FILA', 'EM ANDAMENTO', 'À ESPERA', 'DEAD_LETTER', 'COMPLETED', 'NA FILA DESDE (UTC)'],
    ...versions.map(({ workflowName, version, ready, running, waiting, deadLetter, completed, readySince: since }) => [
      escapeControl(workflowName),
      ...[version, ready, running, waiting, deadLetter, completed].map(String),
      since === undefined ? '-' : formatTime(since),
    ]),
  ]);
}

/**
 * É um indício, e não uma prova: o banco não sabe quais workers estão no ar nem o que registram. Com algo da mesma versão
 * em andamento, algum worker a conhece, e a fila só está cheia.
 */
function formatStalled(versions: readonly VersionSummary[], now: number): string[] {
  const stalled = versions.flatMap(({ workflowName, version, ready, running, readySince: since }) => {
    if (since === undefined || running > 0 || now - since < STALLED_AFTER_MS) return [];
    return [`  ${escapeControl(workflowName)}, versão ${version}: ${ready} na fila, a mais antiga desde ${formatTime(since)}`];
  });
  if (stalled.length === 0) return [];
  return [
    '',
    'Atenção: há execuções prontas há 1 minuto ou mais, e nenhuma da mesma versão está em andamento.',
    ...stalled,
    'Um worker livre pegaria cada uma em cerca de 1 segundo. Confira se há algum rodando e se ele registra essas versões.',
  ];
}

/** Ordem fixa, que não depende do idioma da máquina. */
function compareText(a: string, b: string): number {
  return a < b ? -1 : Number(a > b);
}

export function formatDeadLetters(deadLetters: readonly DeadLetter[]): string {
  if (deadLetters.length === 0) return 'Nenhuma execução em DEAD_LETTER.';
  return [
    ...formatTable([
      ['EXECUÇÃO', 'WORKFLOW', 'VERSÃO', 'FALHOU EM (UTC)', 'MOTIVO'],
      ...deadLetters.map(({ id, workflowName, workflowVersion, failedAt, failure }) => [
        escapeControl(id),
        escapeControl(workflowName),
        String(workflowVersion),
        formatTime(failedAt),
        formatFailure(failure, clip),
      ]),
    ]),
    '',
    `${plural(deadLetters.length, 'execução', 'execuções')} em DEAD_LETTER. Use replay para devolver uma delas à fila.`,
  ].join('\n');
}

export interface DetailsOptions {
  readonly now: number;
  /** Mostra payloads e mensagens inteiros e a pilha dos erros, que costuma expor caminhos da máquina. */
  readonly full: boolean;
}

export function formatDetails(execution: ExecutionDetails, { now, full }: DetailsOptions): string {
  const identity = [
    ['Workflow', `${escapeControl(execution.workflowName)}, versão ${execution.workflowVersion}`],
    ['Estado', formatStatus(execution, now)],
    ['Criada em', formatTime(execution.createdAt)],
  ];
  if (execution.purgedAt !== null) {
    return joinDetails(execution, [...identity, ['Histórico', `apagado em ${formatTime(execution.purgedAt)}`]], [
      'A entrada, os passos, o resultado e os sinais não estão mais no banco. O ID continua ocupado.',
    ]);
  }

  const show = full ? escapeControl : clip;
  const events = execution.timeline.map(({ event }) => event);
  const count = (type: ExecutionEvent['type']) => events.filter((event) => event.type === type).length;

  const failures = count('ATTEMPT_FAILED');
  const completedSteps = count('STEP_COMPLETED');
  const startedSteps = new Set(events.flatMap((event) => (event.type === 'STEP_STARTED' ? [event.stepKey] : [])));
  const unfinishedSteps = startedSteps.size - completedSteps;

  const fields = [
    ...identity,
    ['Tentativas', count('ATTEMPT_STARTED') + (failures > 0 ? `, com ${plural(failures, 'falha', 'falhas')}` : '')],
    [
      'Passos',
      plural(completedSteps, 'concluído', 'concluídos') +
        (unfinishedSteps > 0 ? `, ${unfinishedSteps} sem conclusão` : ''),
    ],
    ...events.flatMap((event) => {
      if (event.type === 'WORKFLOW_STARTED') return [['Entrada', formatPayload(event.payload, show)]];
      if (event.type === 'WORKFLOW_COMPLETED') return [['Resultado', formatPayload(event.payload, show)]];
      return [];
    }),
    ...execution.unusedSignals.map(({ key, payload, receivedAt }) => [
      'Sinal guardado',
      `${escapeControl(key)}, desde ${formatTime(receivedAt)}: ${formatPayload(payload, show)}`,
    ]),
  ];

  return joinDetails(execution, fields, ['Linha do tempo (UTC)', '', ...formatTimeline(execution, show, full)]);
}

function joinDetails({ id }: ExecutionDetails, fields: readonly string[][], body: readonly string[]): string {
  return [`Execução ${escapeControl(id)}`, '', ...formatTable(fields).map((line) => `  ${line}`), '', ...body].join('\n');
}

function formatTimeline({ timeline }: ExecutionDetails, show: ShowText, full: boolean): string[] {
  const starts = new Map<string, number>();
  const rows = timeline.map(({ seq, at, event }) => {
    if (event.type === 'STEP_STARTED') starts.set(event.stepKey, (starts.get(event.stepKey) ?? 0) + 1);
    return [String(seq), formatTime(at), event.type, describeEvent({ at, event }, starts, show)];
  });
  const seqWidth = String(timeline.length).length;
  const lines = formatTable(rows.map(([seq = '', ...rest]) => [seq.padStart(seqWidth), ...rest]));

  return lines.flatMap((line, index) => {
    const event = timeline[index]?.event;
    const stack = full && event?.type === 'ATTEMPT_FAILED' ? formatStack(parse<AttemptFailed>(event).error) : [];
    return [`  ${line}`, ...stack.map((stackLine) => `       ${stackLine}`)];
  });
}

/** @param starts Quantas vezes cada passo começou até aqui. */
function describeEvent(
  { at, event }: Pick<TimelineEntry, 'at' | 'event'>,
  starts: ReadonlyMap<string, number>,
  show: ShowText,
): string {
  switch (event.type) {
    case 'WORKFLOW_STARTED':
      // A entrada já aparece no cabeçalho.
      return '';
    case 'WORKFLOW_COMPLETED':
      return formatPayload(event.payload, show);
    case 'STEP_STARTED': {
      const times = starts.get(event.stepKey) ?? 1;
      return escapeControl(event.stepKey) + (times > 1 ? ` (${times}ª vez)` : '');
    }
    case 'STEP_COMPLETED':
      return `${escapeControl(event.stepKey)} → ${formatPayload(event.payload, show)}`;
    case 'WAIT_STARTED':
      return describeWait(event.stepKey, parse<Wait>(event));
    case 'WAIT_COMPLETED': {
      // Uma espera por tempo não tem resultado.
      if (event.payload === null) return escapeControl(event.stepKey);
      const result = parse<SignalResult<unknown>>(event);
      const key = `sinal ${escapeControl(event.stepKey)}`;
      return result.received ? `${key} → ${show(JSON.stringify(result.value) ?? 'undefined')}` : `${key}: o prazo acabou`;
    }
    case 'ATTEMPT_STARTED': {
      const { attempt, leaseToken } = parse<AttemptStarted>(event);
      return `tentativa ${attempt}, lease ${leaseToken}`;
    }
    case 'ATTEMPT_FAILED': {
      const { attempt, error, retryAt } = parse<AttemptFailed>(event);
      // Depois de uma queda, quem registra a falha já é o próximo worker, que começa em seguida.
      const next = retryAt === null || retryAt <= at ? '' : ` (nova tentativa em ${formatTime(retryAt)})`;
      return `tentativa ${attempt}, ${formatFailure(error, show)}${next}`;
    }
    case 'ATTEMPT_SUSPENDED':
    case 'WORKFLOW_DEAD_LETTERED':
    case 'WORKFLOW_REQUEUED':
      return '';
  }
}

function describeWait(key: string, { kind, until }: Wait): string {
  return `${kind === 'signal' ? 'sinal ' : ''}${escapeControl(key)}, ${formatLimit(until)}`;
}

function formatLimit(until: number | null): string {
  return until === null ? 'sem prazo' : `até ${formatTime(until)}`;
}

function formatStatus(execution: ExecutionSummary, now: number): string {
  const { status, nextAttemptAt, leaseExpiresAt, wait } = execution;
  if (status !== 'PENDING') return status;
  const since = readySince(execution, now);
  if (since !== undefined) {
    if (leaseExpiresAt === null) return `PENDING: na fila desde ${formatTime(since)}`;
    return `PENDING: lease vencido em ${formatTime(since)}, à espera de outro worker`;
  }
  if (leaseExpiresAt !== null) return 'PENDING: em andamento';
  if (wait !== null) {
    const key = `"${escapeControl(wait.key)}"`;
    if (wait.kind === 'sleep') return `PENDING: espera ${key} ${formatLimit(wait.until)}`;
    return `PENDING: espera o sinal ${key}${wait.until === null ? ',' : ''} ${formatLimit(wait.until)}`;
  }
  return `PENDING: nova tentativa em ${formatTime(nextAttemptAt)}`;
}

function formatFailure({ name, message, cause }: Failure, show: ShowText): string {
  const reason = cause === undefined ? '' : ` (causa: ${formatFailure(cause, show)})`;
  return `${escapeControl(name)}: ${show(message)}${reason}`;
}

function formatStack({ stack, cause }: Failure): string[] {
  const own = stack === undefined ? [] : stack.split(/\r?\n/).map(escapeControl);
  const [first, ...rest] = cause === undefined ? [] : formatStack(cause);
  return first === undefined ? own : [...own, `Causa: ${first}`, ...rest];
}

function formatPayload(payload: Payload, show: ShowText): string {
  return payload === null ? 'undefined' : show(payload);
}

type EngineEvent = 'ATTEMPT_STARTED' | 'ATTEMPT_FAILED' | 'WAIT_STARTED' | 'WAIT_COMPLETED';

/** Lê o conteúdo que o próprio motor gravou no evento. */
function parse<T>(event: Extract<ExecutionEvent, { type: EngineEvent }>): T {
  return JSON.parse(event.payload as string) as T;
}

type ShowText = (text: string) => string;

function clip(text: string): string {
  if (text.length <= MAX_TEXT) return escapeControl(text);
  // Um emoji ocupa duas posições: se o corte caiu no meio, sai a metade que sobrou.
  const kept = text.slice(0, MAX_TEXT).replace(/[\uD800-\uDBFF]$/, '');
  return `${escapeControl(kept)}… [cortado: ${kept.length} de ${text.length} caracteres; veja tudo com --full]`;
}

/**
 * Troca caracteres de controle e de direção do texto por `\n`, `\u001b` e afins. IDs e mensagens vêm de fora e, sem
 * isto, poderiam apagar a tela ou falsificar outras linhas.
 */
export function escapeControl(text: string): string {
  return text.replace(/[\p{Cc}\u2028-\u202e\u2066-\u2069]/gu, (character) => {
    if (character === '\n') return '\\n';
    return `\\u${character.charCodeAt(0).toString(16).padStart(4, '0')}`;
  });
}

/** Horário em UTC, para que a mesma execução apareça igual em qualquer máquina. */
function formatTime(ms: number): string {
  return new Date(ms).toISOString().replace('T', ' ').replace('Z', '');
}

/** Alinha as colunas. A última não recebe espaços no fim. */
function formatTable(rows: readonly (readonly string[])[]): string[] {
  const widths: number[] = [];
  for (const row of rows) {
    for (const [column, cell] of row.entries()) widths[column] = Math.max(widths[column] ?? 0, cell.length);
  }
  return rows.map((row) =>
    row
      .map((cell, column) => cell.padEnd(widths[column] ?? 0))
      .join('  ')
      .trimEnd(),
  );
}

export function plural(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}
