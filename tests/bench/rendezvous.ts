import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { MeasuredWindow } from './database.js';
import type { WorkerReport } from './verify.js';

/** O horário comum a todos os workers. Eles começam assim que o recebem, e o trabalho antes de `from` é aquecimento. */
export type Start = MeasuredWindow;

/**
 * Como o pai e os workers se falam: só por arquivos, para que o pai nunca escreva para um processo morto (ADR 0006).
 *
 * Cada arquivo aparece já completo, porque é escrito com outro nome e depois renomeado.
 */
export class Rendezvous {
  readonly #directory: string;

  constructor(directory: string) {
    this.#directory = directory;
  }

  get databasePath(): string {
    return join(this.#directory, 'medicao.db');
  }

  announceReady(worker: number): void {
    this.#write(`pronto-${worker}`, true);
  }

  isReady(worker: number): boolean {
    return existsSync(join(this.#directory, `pronto-${worker}`));
  }

  announceStart(start: Start): void {
    this.#write('largada', start);
  }

  readStart(): Start | undefined {
    return this.#read<Start>('largada');
  }

  writeReport(report: WorkerReport): void {
    this.#write(`relato-${report.worker}`, report);
  }

  readReport(worker: number): WorkerReport | undefined {
    return this.#read<WorkerReport>(`relato-${worker}`);
  }

  #write(name: string, content: unknown): void {
    const path = join(this.#directory, name);
    writeFileSync(`${path}.parcial`, JSON.stringify(content));
    renameSync(`${path}.parcial`, path);
  }

  #read<T>(name: string): T | undefined {
    const path = join(this.#directory, name);
    return existsSync(path) ? (JSON.parse(readFileSync(path, 'utf8')) as T) : undefined;
  }
}
