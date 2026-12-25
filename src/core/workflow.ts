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

export interface WorkflowContext {
  readonly step: StepFunction;
}

export type WorkflowFunction<Input, Output> = (context: WorkflowContext, input: Input) => Promise<Output>;

export interface Workflow<Input, Output> {
  readonly name: string;
  readonly fn: WorkflowFunction<Input, Output>;
}

/**
 * Define um workflow. Use {@link StepFunction | step} para todo efeito colateral: o código fora dos passos
 * roda de novo a cada retomada e precisa ser determinístico.
 *
 * @param name Identifica o workflow no banco. Renomear impede a retomada das execuções em andamento.
 */
export function workflow<Input, Output>(
  name: string,
  fn: WorkflowFunction<Input, Output>,
): Workflow<Input, Output> {
  return { name, fn };
}
