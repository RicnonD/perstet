import { serialize } from './serialization.js';
import type { ExecutionStore } from './store.js';

/** `duplicate`: a execução já tinha um sinal com esta chave. Vale o primeiro, e o novo valor foi descartado. */
export type SignalOutcome = 'accepted' | 'duplicate';

/**
 * Envia um valor para a espera `key` de uma execução. Se ela já espera por ele, volta à fila na hora. Se ainda não
 * chegou lá, o sinal fica guardado.
 *
 * Quando a função retorna, há um sinal gravado com esta chave, e a espera vai recebê-lo. Enviar de novo é seguro, o
 * que importa para um passo interrompido, que pode repetir o envio.
 *
 * @throws {SignalTooLateError} se a execução já terminou ou se o prazo da espera acabou. Nada é gravado.
 * @throws {ExecutionNotFoundError} se a execução não existe.
 * @throws {SerializationError} se o valor não é representável em JSON.
 * @throws {StoreBusyError} se outra conexão não liberou o banco a tempo. Nada é gravado.
 */
export function sendSignal(store: ExecutionStore, executionId: string, key: string, value?: unknown): SignalOutcome {
  return store.recordSignal(executionId, key, serialize(value, `valor do sinal "${key}"`));
}
