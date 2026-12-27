import { closeSync, openSync, readFileSync, writeSync } from 'node:fs';
import type { SqliteDatabase } from '../../src/store/database.js';
import type { PedidoInput, StepCall, WaitCall } from './pedido.js';
import type { ChildExit } from './processes.js';

/** Um efeito externo, com o que o banco dizia naquele instante. */
export interface EffectEntry extends StepCall {
  readonly type: 'effect';
  /** Token do lease com que a tentativa começou o passo. */
  readonly token: number;
  /** Posição, no histórico, do `STEP_STARTED` que deu origem a este efeito. */
  readonly startedSeq: number;
  /** Token do dono da execução no instante do efeito. Se for maior que `token`, este worker já tinha perdido o lease. */
  readonly ownerToken: number;
  readonly leaseExpiresAt: number | null;
  /** O passo já constava como concluído no instante do efeito. */
  readonly alreadyCompleted: boolean;
  /** O histórico da execução já tinha sido apagado no instante do efeito. */
  readonly purged: boolean;
}

export interface WaitEntry extends WaitCall {
  readonly type: 'wait';
  /** Hora do relógio que o motor usou neste processo. */
  readonly at: number;
}

/** Um worker pegou a execução, e estas eram as versões que ele registrava. */
export interface AcquiredEntry {
  readonly type: 'acquired';
  readonly executionId: string;
  readonly token: number;
  readonly versions: readonly number[];
  readonly at: number;
}

/** Um envio de sinal, anotado por quem enviou. */
export interface SignalEntry {
  readonly type: 'signal';
  readonly executionId: string;
  readonly key: string;
  readonly value: number;
  /** `late`: o motor recusou, porque a execução terminou ou o prazo acabou. */
  readonly outcome: 'accepted' | 'duplicate' | 'late';
  /** Antes e depois da chamada. O motor leu o relógio entre as duas horas. */
  readonly sentAt: number;
  readonly answeredAt: number;
}

/** Uma linha do histórico que uma limpeza está prestes a apagar. Se ela morrer antes do commit, a linha continua no banco. */
export type ErasingEntry = {
  readonly type: 'erasing';
  /** Número do processo de limpeza. */
  readonly purger: number;
  readonly olderThanMs: number;
  readonly executionId: string;
  readonly at: number;
} & ({ readonly event: StoredEvent } | { readonly signal: Omit<StoredSignal, 'executionId'> });

/** Uma chamada feita a uma execução que já terminou, anotada por quem chamou. */
export interface InsistenceEntry {
  readonly type: 'insistence';
  readonly executionId: string;
  readonly call: 'runExecution' | 'startExecution' | 'sendSignal';
  /** O que a chamada devolveu ou o nome do erro que ela lançou. */
  readonly answer: string;
  /** Se a execução constava como limpa logo antes e logo depois da chamada. */
  readonly purgedBefore: boolean;
  readonly purgedAfter: boolean;
  /** O que rodou do workflow por causa da chamada. */
  readonly ran: readonly string[];
}

export type JournalEntry =
  | EffectEntry
  | WaitEntry
  | SignalEntry
  | AcquiredEntry
  | ErasingEntry
  | InsistenceEntry
  /** A tentativa conseguiu registrar a própria falha. */
  | { readonly type: 'failed'; readonly executionId: string; readonly token: number }
  /** A tentativa vai devolver a execução à fila. `held`: ela ainda tinha o lease. */
  | { readonly type: 'release'; readonly executionId: string; readonly token: number; readonly held: boolean }
  /** Aviso recebido pelo `onError` do worker. */
  | { readonly type: 'warning'; readonly name: string; readonly message: string }
  /** O processo vai se matar neste ponto. */
  | { readonly type: 'crash'; readonly point: string };

/**
 * Log externo ao banco, um arquivo por processo. A escrita é síncrona: quando `write` retorna, a linha já está com o
 * sistema operacional e sobrevive a um `SIGKILL`.
 */
export class Journal {
  readonly #file: number;

  constructor(path: string) {
    this.#file = openSync(path, 'a');
  }

  write(entry: JournalEntry): void {
    writeSync(this.#file, `${JSON.stringify(entry)}\n`);
  }

  close(): void {
    closeSync(this.#file);
  }
}

export function readJournal(path: string): JournalEntry[] {
  const lines = readFileSync(path, 'utf8').split('\n').slice(0, -1);
  return lines.map((line) => JSON.parse(line) as JournalEntry);
}

export interface StoredEvent {
  readonly seq: number;
  readonly type: string;
  readonly stepKey: string | null;
  readonly payload: string | null;
  readonly createdAt: number;
}

export interface StoredSignal {
  readonly executionId: string;
  readonly key: string;
  readonly payload: string | null;
}

export interface StoredExecution {
  readonly id: string;
  readonly workflowVersion: number;
  readonly status: string;
  readonly leaseToken: number;
  readonly leaseExpiresAt: number | null;
  /** Hora em que uma limpeza apagou o histórico. */
  readonly purgedAt: number | null;
  readonly events: readonly StoredEvent[];
}

export interface ProcessExit extends ChildExit {
  /** Como `worker 3` ou `limpeza 1`. */
  readonly name: string;
  /** O teste mandou matar este processo. */
  readonly killed: boolean;
  /** A última coisa que o processo anotou foi que ia se matar. */
  readonly crashed: boolean;
}

/** Tudo o que o verificador compara. */
export interface Evidence {
  /** O que foi pedido ao motor. Vem de quem criou as execuções, e não do banco. */
  readonly inputs: readonly PedidoInput[];
  readonly executions: readonly StoredExecution[];
  readonly signals: readonly StoredSignal[];
  readonly journal: readonly JournalEntry[];
  readonly exits: readonly ProcessExit[];
  /** Problemas apontados pelo próprio SQLite. */
  readonly corruption: readonly string[];
}

/** Lê o estado final direto do SQLite, sem passar pelo motor que está sendo verificado. */
export function readEvidence(
  db: SqliteDatabase,
  inputs: readonly PedidoInput[],
  journal: readonly JournalEntry[],
  exits: readonly ProcessExit[] = [],
): Evidence {
  const selectEvents = db.prepare<[string], StoredEvent>(`
    SELECT seq, type, step_key AS stepKey, payload, created_at AS createdAt
    FROM events WHERE execution_id = ? ORDER BY seq
  `);
  const executions = db
    .prepare<[], Omit<StoredExecution, 'events'>>(`
      SELECT id, workflow_version AS workflowVersion, status, lease_token AS leaseToken,
        lease_expires_at AS leaseExpiresAt, purged_at AS purgedAt
      FROM executions ORDER BY rowid
    `)
    .all()
    .map((execution) => ({ ...execution, events: selectEvents.all(execution.id) }));

  const signals = db
    .prepare<[], StoredSignal>('SELECT execution_id AS executionId, signal_key AS key, payload FROM signals')
    .all();
  const integrity = db.prepare<[], string>('PRAGMA integrity_check').pluck().all();
  const orphans = db.pragma('foreign_key_check') as unknown[];
  return {
    inputs,
    executions,
    signals,
    journal,
    exits,
    corruption: [...integrity.filter((line) => line !== 'ok'), ...orphans.map((orphan) => JSON.stringify(orphan))],
  };
}
