import { type ChildProcess, fork } from 'node:child_process';
import { writeSync } from 'node:fs';
import { inspect } from 'node:util';

export interface ChildExit {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stderr: string;
}

export interface RunningChild {
  readonly process: ChildProcess;
  /** Resolve quando o processo termina, seja qual for o motivo. */
  readonly exited: Promise<ChildExit>;
}

/** Código de saída de um filho que falhou por conta própria. O 1 não serve: no Windows, é também o do `SIGKILL`. */
const UNEXPECTED_ERROR = 70;

/**
 * Processos filhos que não sobrevivem ao teste.
 *
 * O pai nunca manda mensagens: a configuração vai na linha de comando, e as respostas, em arquivos. Assim, não há como
 * escrever para um filho recém-morto (`EPIPE`). O canal entre os processos só serve para o filho perceber que o pai
 * morreu.
 */
export class ChildProcesses {
  readonly #running = new Set<RunningChild>();

  start(scriptPath: string, config: object): RunningChild {
    const process = fork(scriptPath, [JSON.stringify(config)], {
      execArgv: [],
      stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    });
    const exited = new Promise<ChildExit>((resolve) => {
      let stderr = '';
      process.stderr?.setEncoding('utf8').on('data', (chunk: string) => {
        stderr += chunk;
      });
      // Se o processo nem começou, `close` pode não vir.
      process.on('error', (error) => resolve({ code: null, signal: null, stderr: inspect(error) }));
      process.once('close', (code, signal) => resolve({ code, signal, stderr }));
    });
    const child: RunningChild = { process, exited };
    this.#running.add(child);
    void exited.then(() => this.#running.delete(child));
    return child;
  }

  /** Mata todos e espera cada um sair. No Windows, os arquivos deles só podem ser apagados depois disso. */
  async killAll(): Promise<void> {
    await Promise.all(
      [...this.#running].map((child) => {
        child.process.kill('SIGKILL');
        return child.exited;
      }),
    );
  }
}

/** Ponto de entrada de um processo filho. Ele sai quando `main` termina, falha ou quando o pai morre. */
export function runAsChild<Config>(main: (config: Config) => Promise<void>): void {
  const fail = (error: unknown): never => {
    // Escrita síncrona: no Windows, `console.error` pode se perder quando o processo sai logo em seguida.
    writeSync(2, `${inspect(error)}\n`);
    process.exit(UNEXPECTED_ERROR);
  };
  process.on('uncaughtException', fail);
  process.on('disconnect', () => process.exit(UNEXPECTED_ERROR));
  main(JSON.parse(process.argv[2] ?? '{}') as Config).then(() => process.exit(0), fail);
}
