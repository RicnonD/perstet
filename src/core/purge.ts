import { setImmediate as nextTurn, setTimeout as sleep } from 'node:timers/promises';

export interface PurgeHistoryOptions {
  /** Só saem as execuções que terminaram há mais tempo que isto, em milissegundos. */
  readonly olderThanMs: number;
}

export interface PurgeHistoryResult {
  /** Quantas execuções tiveram o histórico apagado por esta chamada. */
  readonly purged: number;
}

export interface PurgedBatch {
  readonly purged: number;
  /** De onde o próximo lote continua, ou `undefined` se não falta nada. */
  readonly next: number | undefined;
}

/** O que a limpeza precisa do armazenamento. Como em `ExecutionStore`, o que retornou já é durável. */
export interface HistoryPurger {
  now(): number;

  /**
   * Apaga, em uma transação curta, os eventos e os sinais de algumas execuções concluídas antes de `finishedBefore`. O
   * começo é `cursor`, o `next` do lote anterior. Cada execução é apagada por inteiro ou não é tocada.
   *
   * @throws {StoreBusyError} se outra conexão não liberou o banco a tempo. Nada deste lote é apagado.
   */
  purgeBatch(finishedBefore: number, cursor?: number): PurgedBatch;
}

/** Sem uma pausa, a limpeza retomaria a trava de escrita antes de um worker que espera por ela (docs/benchmark.md). */
const PAUSE_MS = 20;

/**
 * Apaga o histórico das execuções concluídas há mais tempo que `olderThanMs`: entrada, passos, resultado e sinais. Fica só a
 * linha da execução, para que o ID continue ocupado (ADR 0010). Não há como desfazer.
 *
 * Execuções na fila, em andamento, à espera ou em `DEAD_LETTER` nunca são tocadas. Pode rodar junto com os workers e ser
 * interrompida a qualquer momento: o que falta sai na próxima vez.
 *
 * @throws {RangeError} se `olderThanMs` não é um número de zero em diante.
 * @throws {StoreBusyError} se outra conexão não liberou o banco a tempo. O que já foi apagado continua apagado.
 */
export async function purgeHistory(
  store: HistoryPurger,
  { olderThanMs }: PurgeHistoryOptions,
): Promise<PurgeHistoryResult> {
  if (!Number.isFinite(olderThanMs) || olderThanMs < 0) {
    throw new RangeError(`olderThanMs precisa ser um número de milissegundos, de zero em diante: ${olderThanMs}.`);
  }
  // Fixado no começo: o que terminar durante a limpeza não entra nela.
  const finishedBefore = store.now() - olderThanMs;
  let purged = 0;
  let cursor: number | undefined;
  for (;;) {
    const batch = store.purgeBatch(finishedBefore, cursor);
    purged += batch.purged;
    if (batch.next === undefined) return { purged };
    cursor = batch.next;
    // Um lote que não apagou nada não disputou o banco com ninguém.
    await (batch.purged > 0 ? sleep(PAUSE_MS) : nextTurn());
  }
}
