import { parseArgs } from 'node:util';
import {
  ExecutionNotFoundError,
  NotDeadLetteredError,
  SignalTooLateError,
  StoreBusyError,
} from '../core/errors.js';
import { sendSignal } from '../core/signal.js';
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
  npm run cli -- inspect <banco>                        Lista as execuções, com um resumo por versão do workflow.
  npm run cli -- inspect <banco> <execução> [--full]    Mostra a linha do tempo de uma execução.
  npm run cli -- dlq <banco>                            Lista as execuções em DEAD_LETTER e o motivo.
  npm run cli -- replay <banco> <execução>              Devolve à fila uma execução em DEAD_LETTER.
  npm run cli -- signal <banco> <execução> <chave> [json]
                                                        Envia um sinal, com ou sem valor, para uma execução.
  npm run cli -- help                                   Mostra esta ajuda.

--full mostra os textos longos inteiros e a pilha dos erros, que pode expor caminhos desta máquina.
No PowerShell, use '--' entre aspas junto com --full, ou a opção não chega aqui.

O valor de um sinal é um JSON, como true, 42, '"texto"' ou '{"ok":true}'. O Windows PowerShell 5.1 descarta as aspas
de dentro. Nele, escreva '{\\"ok\\":true}'.

inspect e dlq não alteram o banco e podem ser usados com os workers rodando.`;

/** O comando foi escrito errado. A mensagem sai junto com as instruções de uso. */
class UsageError extends Error {}

/** O comando estava certo, mas não teve o efeito pedido. */
class RequestError extends Error {}

const COMMANDS = ['inspect', 'dlq', 'replay', 'signal'];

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
  const [command, path, executionId, signalKey, signalValue, ...extra] = positionals;
  // O comando existe porque, no PowerShell, `npm run cli -- --help` mostra a ajuda do npm.
  if (help || command === 'help') return USAGE;
  if (command === undefined) throw new UsageError('Informe um comando.');
  if (!COMMANDS.includes(command)) {
    throw new UsageError(`Comando desconhecido: "${command}".`);
  }
  if (path === undefined) throw new UsageError('Informe o caminho do banco.');
  if (
    extra.length > 0 ||
    (command !== 'signal' && signalKey !== undefined) ||
    (command === 'dlq' && executionId !== undefined)
  ) {
    throw new UsageError(`Argumentos demais para ${command}.`);
  }
  if (full && (command !== 'inspect' || executionId === undefined)) {
    throw new UsageError('--full só vale para inspect com uma execução.');
  }

  if (command === 'dlq') return withReader(path, (reader) => formatDeadLetters(reader.listDeadLetters()));
  if (command === 'replay' || command === 'signal') {
    if (executionId === undefined) throw new UsageError('Informe a execução.');
    if (command === 'replay') return replay(path, executionId, now);
    if (signalKey === undefined) throw new UsageError('Informe a chave do sinal.');
    return signal(path, executionId, signalKey, parseSignalValue(signalValue), now);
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

function parseSignalValue(text: string | undefined): unknown {
  if (text === undefined) return undefined;
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new UsageError(`O valor do sinal não é um JSON válido: ${text}`, { cause: error });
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
  const execution = withReader(path, (reader) => reader.findExecution(executionId));
  if (execution === undefined) throw new ExecutionNotFoundError(executionId);

  const db = openDatabase(path);
  try {
    createSqliteStore(db, { now }).requeue(executionId);
  } finally {
    db.close();
  }
  const code = `a versão ${execution.workflowVersion} de "${escapeControl(execution.workflowName)}"`;
  return `A execução "${escapeControl(executionId)}" voltou à fila. O próximo worker livre que registre ${code} a retoma, sem repetir os passos concluídos.`;
}

function signal(path: string, executionId: string, key: string, value: unknown, now: () => number): string {
  // Pelo mesmo motivo que em `replay`.
  const waited = withReader(path, (reader) => reader.findExecution(executionId)?.wait ?? null);

  const db = openDatabase(path);
  try {
    if (sendSignal(createSqliteStore(db, { now }), executionId, key, value) === 'duplicate') {
      throw new RequestError(`A execução "${executionId}" já tinha um sinal "${key}". Vale o primeiro, e este foi descartado.`);
    }
  } finally {
    db.close();
  }
  const [execution, name] = [escapeControl(executionId), escapeControl(key)];
  if (waited?.kind === 'signal' && waited.key === key) {
    return `O sinal "${name}" foi gravado, e a execução "${execution}" voltou à fila para recebê-lo.`;
  }
  return `O sinal "${name}" foi gravado. A execução "${execution}" ainda não esperava por ele e só o receberá se chegar a uma espera com essa chave.`;
}

function describeError(error: unknown): string {
  if (
    error instanceof RequestError ||
    error instanceof SignalTooLateError ||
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
