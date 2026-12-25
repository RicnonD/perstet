import type { Payload } from '../core/serialization.js';
import type { ExecutionEvent } from '../core/store.js';
import type { Wait } from '../core/wait.js';
import type { SignalResult } from '../core/workflow.js';
import type { DeadLetter, ExecutionDetails, ExecutionSummary, TimelineEntry } from '../store/sqlite-reader.js';
import type { AttemptFailed, AttemptStarted, Failure } from '../worker/queue.js';

/** Tamanho a partir do qual payloads e mensagens de erro são cortados. */
const MAX_TEXT = 200;
const STATUSES = ['PENDING', 'COMPLETED', 'DEAD_LETTER'] as const;

export function formatExecutions(executions: readonly ExecutionSummary[], now: number): string {
  if (executions.length === 0) return 'Nenhuma execução neste banco.';

  const totals = STATUSES.map((status) => ({
    status,
    count: executions.filter((execution) => execution.status === status).length,
  }));
  const summary = totals.filter(({ count }) => count > 0).map(({ status, count }) => `${count} ${status}`);
  return [
    ...formatTable([
      ['EXECUÇÃO', 'WORKFLOW', 'CRIADA EM (UTC)', 'ESTADO'],
      ...executions.map((execution) => [
        escapeControl(execution.id),
        escapeControl(execution.workflowName),
        formatTime(execution.createdAt),
        formatStatus(execution, now),
      ]),
    ]),
    '',
    `${plural(executions.length, 'execução', 'execuções')}: ${summary.join(', ')}.`,
  ].join('\n');
}

export function formatDeadLetters(deadLetters: readonly DeadLetter[]): string {
  if (deadLetters.length === 0) return 'Nenhuma execução em DEAD_LETTER.';
  return [
    ...formatTable([
      ['EXECUÇÃO', 'WORKFLOW', 'FALHOU EM (UTC)', 'MOTIVO'],
      ...deadLetters.map(({ id, workflowName, failedAt, failure }) => [
        escapeControl(id),
        escapeControl(workflowName),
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
  const show = full ? escapeControl : clip;
  const events = execution.timeline.map(({ event }) => event);
  const count = (type: ExecutionEvent['type']) => events.filter((event) => event.type === type).length;

  const failures = count('ATTEMPT_FAILED');
  const completedSteps = count('STEP_COMPLETED');
  const startedSteps = new Set(events.flatMap((event) => (event.type === 'STEP_STARTED' ? [event.stepKey] : [])));
  const unfinishedSteps = startedSteps.size - completedSteps;

  const fields = [
    ['Workflow', escapeControl(execution.workflowName)],
    ['Estado', formatStatus(execution, now)],
    ['Criada em', formatTime(execution.createdAt)],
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

  return [
    `Execução ${escapeControl(execution.id)}`,
    '',
    ...formatTable(fields).map((line) => `  ${line}`),
    '',
    'Linha do tempo (UTC)',
    '',
    ...formatTimeline(execution, show, full),
  ].join('\n');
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

function formatStatus({ status, nextAttemptAt, leaseExpiresAt, wait }: ExecutionSummary, now: number): string {
  if (status !== 'PENDING') return status;
  if (leaseExpiresAt !== null) {
    return leaseExpiresAt > now ? 'PENDING: em andamento' : 'PENDING: lease vencido, à espera de outro worker';
  }
  // Vencido o prazo, ela só espera um worker livre, como qualquer outra da fila.
  if (wait !== null && nextAttemptAt > now) {
    const key = `"${escapeControl(wait.key)}"`;
    if (wait.kind === 'sleep') return `PENDING: espera ${key} ${formatLimit(wait.until)}`;
    return `PENDING: espera o sinal ${key}${wait.until === null ? ',' : ''} ${formatLimit(wait.until)}`;
  }
  return nextAttemptAt > now ? `PENDING: nova tentativa em ${formatTime(nextAttemptAt)}` : 'PENDING: na fila';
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

function plural(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}
