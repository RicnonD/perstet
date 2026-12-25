import { deserialize, type Payload } from './serialization.js';

/** Uma espera em andamento. É o conteúdo de `WAIT_STARTED` no histórico. */
export interface Wait {
  readonly kind: 'sleep' | 'signal';
  /** Hora em que a espera acaba, em milissegundos desde 1970, ou `null` se só um sinal a encerra. */
  readonly until: number | null;
}

/** Um valor enviado de fora, com o conteúdo já em JSON. */
export interface StoredSignal {
  readonly payload: Payload;
}

/** O maior horário que o JavaScript sabe representar. */
const MAX_TIME = 8.64e15;

/** Hora em que uma espera de `durationMs` termina, ou `undefined` se a duração não faz sentido. */
export function deadlineAfter(now: number, durationMs: number): number | undefined {
  if (!Number.isFinite(durationMs) || durationMs < 0) return undefined;
  // Para cima: com uma fração descartada, a espera terminaria antes do pedido.
  const until = Math.ceil(now + durationMs);
  return until <= MAX_TIME ? until : undefined;
}

/**
 * Como a espera termina agora: o conteúdo de `WAIT_COMPLETED`, ou `undefined` se ela continua.
 *
 * Um sinal guardado sempre vence o prazo, porque quem o enviou já recebeu a confirmação. O envio é recusado a partir
 * do prazo, então um sinal guardado chegou a tempo.
 */
export function resolveWait(
  wait: Wait,
  now: number,
  signal: StoredSignal | undefined,
): { readonly payload: Payload } | undefined {
  if (wait.kind === 'signal' && signal !== undefined) {
    return { payload: JSON.stringify({ received: true, value: deserialize(signal.payload) }) };
  }
  if (wait.until === null || now < wait.until) return undefined;
  return { payload: wait.kind === 'sleep' ? null : JSON.stringify({ received: false }) };
}
