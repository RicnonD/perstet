export interface StepContext {
  /**
   * Identifica este passo desta execução e não muda entre tentativas. Repasse ao sistema externo, para que
   * ele descarte a repetição se o processo cair depois do efeito e antes da gravação do resultado.
   */
  readonly idempotencyKey: string;
}

/**
 * Executa `fn` uma vez e guarda o resultado. No replay, devolve o resultado salvo sem executar `fn`.
 *
 * - `key` é única dentro da execução, e os passos são chamados sempre na mesma ordem.
 * - Um passo por vez: aguarde cada um com `await` antes de chamar o próximo.
 * - Se `fn` lança um erro, a rodada termina, mesmo que o workflow use `try/catch`. Falhas esperadas, como
 *   "cartão recusado", devem ser retornadas como valor.
 * - O retorno precisa ser representável em JSON. Propriedades `undefined` são omitidas.
 */
export type StepFunction = <T>(key: string, fn: (context: StepContext) => T | Promise<T>) => Promise<T>;

/**
 * Espera `ms` milissegundos sem ocupar um worker. A hora de acordar é gravada uma vez e não recomeça depois de uma
 * queda. É a hora do relógio do sistema: adiantá-lo encurta a espera.
 *
 * - `key` segue as mesmas regras da chave de um passo, e não pode repetir a de um passo.
 * - **Durante a espera, a rodada termina sem passar por `catch` nem `finally`.** Depois dela, o workflow roda de novo
 *   desde o início, com os passos já concluídos. Abra e feche cada recurso dentro do mesmo passo: um arquivo ou uma
 *   conexão aberta fora dele não seria fechada.
 */
export type SleepFunction = (key: string, ms: number) => Promise<void>;

/** O valor enviado por `sendSignal`, ou o aviso de que o prazo acabou sem ele. */
export type SignalResult<T> = { readonly received: true; readonly value: T } | { readonly received: false };

/**
 * Espera o sinal `key`, enviado de fora por `sendSignal`, sem ocupar um worker. Um sinal que já chegou é entregue na
 * hora. Com `timeoutMs`, a espera também acaba quando o prazo vence, e um sinal enviado depois disso é recusado.
 *
 * O valor vem de fora, e o motor não confere se ele é mesmo do tipo `T`.
 *
 * Valem as regras de {@link SleepFunction | sleep}, inclusive a de que `catch` e `finally` não rodam na suspensão.
 */
export type WaitForSignalFunction = <T = unknown>(
  key: string,
  options?: { readonly timeoutMs?: number },
) => Promise<SignalResult<T>>;

export interface WorkflowContext {
  readonly step: StepFunction;
  readonly sleep: SleepFunction;
  readonly waitForSignal: WaitForSignalFunction;
}

export type WorkflowFunction<Input, Output> = (context: WorkflowContext, input: Input) => Promise<Output>;

export interface WorkflowOptions {
  /**
   * Inteiro a partir de 1. Declare uma nova ao mudar a sequência de passos e esperas, e mantenha a antiga registrada no
   * worker enquanto houver execuções dela. Padrão: 1.
   */
  readonly version?: number;
}

export interface Workflow<Input, Output> {
  readonly name: string;
  readonly version: number;
  readonly fn: WorkflowFunction<Input, Output>;
}

/**
 * Define um workflow. Use {@link StepFunction | step} para todo efeito colateral: o código fora dos passos
 * roda de novo a cada retomada e precisa ser determinístico.
 *
 * Uma execução termina na versão em que nasceu. Acrescentar, remover, renomear ou trocar de lugar um passo ou uma espera
 * exige outra {@link WorkflowOptions.version | versão}, assim como mudar o formato da entrada ou do que um passo devolve.
 * Corrigir o que um passo faz por dentro não exige.
 *
 * @param name Identifica o workflow no banco. Renomear impede a retomada das execuções em andamento.
 * @throws {RangeError} se a versão não é um inteiro a partir de 1.
 */
export function workflow<Input, Output>(
  name: string,
  fn: WorkflowFunction<Input, Output>,
  { version = 1 }: WorkflowOptions = {},
): Workflow<Input, Output> {
  if (!Number.isSafeInteger(version) || version < 1) {
    throw new RangeError(`A versão do workflow "${name}" precisa ser um inteiro a partir de 1: ${version}.`);
  }
  return { name, version, fn };
}
