import { parseArgs } from 'node:util';
import { ExecutionNotFoundError, NotDeadLetteredError, StoreBusyError } from '../core/errors.js';
import { isSqliteError, openDatabase } from '../store/database.js';
import { type ExecutionReader, openReader, UnreadableDatabaseError } from '../store/sqlite-reader.js';
import { createSqliteStore } from '../store/sqlite-store.js';
import { escapeControl, formatDeadLetters, formatDetails, formatExecutions } from './format.js';

export interface CliResult {
  /** 0: deu certo. 1: o pedido falhou. 2: o comando foi escrito errado. */
  readonly exitCode: 0 | 1 | 2;
  readonly stdout: string;
  readonly stderr: string;
}

const USAGE = `Uso:
  npm run cli -- inspect <banco>                        Lista as execuções.
  npm run cli -- inspect <banco> <execução> [--full]    Mostra a linha do tempo de uma execução.
  npm run cli -- dlq <banco>                            Lista as execuções em DEAD_LETTER e o motivo.
  npm run cli -- replay <banco> <execução>              Devolve à fila uma execução em DEAD_LETTER.
  npm run cli -- help                                   Mostra esta ajuda.

--full mostra os textos longos inteiros e a pilha dos erros, que pode expor caminhos desta máquina.
No PowerShell, use '--' entre aspas junto com --full, ou a opção não chega aqui.

inspect e dlq não alteram o banco e podem ser usados com os workers rodando.`;

/** O comando foi escrito errado. A mensagem sai junto com as instruções de uso. */
class UsageError extends Error {}

/**
 * Roda um comando e devolve o que imprimir, sem tocar no processo.
 *
 * Erros que o usuário pode causar viram mensagem. Os demais são propagados, porque indicam um defeito.
 */
export function runCli(args: readonly string[], now: () => number = Date.now): CliResult {
  try {
    return { exitCode: 0, stdout: `${runCommand(args, now)}\n`, stderr: '' };
  } catch (error) {
    if (error instanceof UsageError) {
      return { exitCode: 2, stdout: '', stderr: `Erro: ${escapeControl(error.message)}\n\n${USAGE}\n` };
    }
    return { exitCode: 1, stdout: '', stderr: `Erro: ${escapeControl(describeError(error))}\n` };
  }
}

function runCommand(args: readonly string[], now: () => number): string {
  const { help, full, positionals } = parse(args);
  const [command, path, executionId, ...extra] = positionals;
  // O comando existe porque, no PowerShell, `npm run cli -- --help` mostra a ajuda do npm.
  if (help || command === 'help') return USAGE;
  if (command === undefined) throw new UsageError('Informe um comando.');
  if (command !== 'inspect' && command !== 'dlq' && command !== 'replay') {
    throw new UsageError(`Comando desconhecido: "${command}".`);
  }
  if (path === undefined) throw new UsageError('Informe o caminho do banco.');
  if (extra.length > 0 || (command === 'dlq' && executionId !== undefined)) {
    throw new UsageError(`Argumentos demais para ${command}.`);
  }
  if (full && (command !== 'inspect' || executionId === undefined)) {
    throw new UsageError('--full só vale para inspect com uma execução.');
  }

  if (command === 'dlq') return withReader(path, (reader) => formatDeadLetters(reader.listDeadLetters()));
  if (command === 'replay') {
    if (executionId === undefined) throw new UsageError('Informe a execução.');
    return replay(path, executionId, now);
  }
  return withReader(path, (reader) => {
    if (executionId === undefined) return formatExecutions(reader.listExecutions(), now());
    const execution = reader.findExecution(executionId);
    if (execution === undefined) throw new ExecutionNotFoundError(executionId);
    return formatDetails(execution, { now: now(), full });
  });
}

function parse(args: readonly string[]) {
  try {
    const { values, positionals } = parseArgs({
      args: [...args],
      allowPositionals: true,
      options: { full: { type: 'boolean', default: false }, help: { type: 'boolean', short: 'h', default: false } },
    });
    return { ...values, positionals };
  } catch (error) {
    // As mensagens do Node são em inglês e citam detalhes do parser.
    throw new UsageError('Opção desconhecida ou escrita de forma incorreta.', { cause: error });
  }
}

function withReader<T>(path: string, read: (reader: ExecutionReader) => T): T {
  const reader = openReader(path);
  try {
    return read(reader);
  } finally {
    reader.close();
  }
}

function replay(path: string, executionId: string, now: () => number): string {
  // Confere antes, em somente leitura: abrir para escrita criaria o arquivo e, no banco de outro programa, as tabelas.
  withReader(path, () => {});

  const db = openDatabase(path);
  try {
    createSqliteStore(db, { now }).requeue(executionId);
  } finally {
    db.close();
  }
  return `A execução "${escapeControl(executionId)}" voltou à fila. O próximo worker livre a retoma, sem repetir os passos concluídos.`;
}

function describeError(error: unknown): string {
  if (
    error instanceof UnreadableDatabaseError ||
    error instanceof ExecutionNotFoundError ||
    error instanceof NotDeadLetteredError ||
    error instanceof StoreBusyError
  ) {
    return error.message;
  }
  // Banco ocupado, corrompido ou sem permissão, por exemplo.
  if (isSqliteError(error)) return `O SQLite não conseguiu ler ou gravar o banco: ${error.message} (${error.code}).`;
  throw error;
}
