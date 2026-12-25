# ADR 0004: Contrato de execução dos passos

- **Status:** aceito, complementado pelos ADRs [0005](0005-worker-lease-and-retry-policy.md) e [0008](0008-durable-waits.md)
- **Data:** 2026-12-25

## Contexto

O [ADR 0002](0002-deterministic-replay-model.md) definiu o replay, mas deixou em aberto o formato de
serialização, como `fn` recebe a chave de idempotência e se passos paralelos seriam permitidos. A
implementação trouxe mais duas perguntas: como perceber que um passo **interrompido** foi renomeado, e o que
acontece quando `fn` lança um erro.

## Decisão

### Serialização: JSON estrito

Entrada do workflow, retorno dos passos e retorno do workflow são salvos em JSON. `JSON.stringify` perde
informação em silêncio, então o motor valida o valor antes e falha com `SerializationError`, apontando o
caminho (`$.itens[2].criadoEm`).

| Valor | O que acontece |
|---|---|
| Objetos simples, listas, textos, booleanos, números finitos e `null` | Aceitos. |
| `undefined` como retorno do passo ou do workflow, ou como entrada | Aceito e salvo como `NULL` no banco, distinto do `null` do JSON. |
| **`undefined` em propriedade de objeto** | **A propriedade é omitida:** `{ a: 1, b: undefined }` vira `{ a: 1 }`. |
| `undefined` ou posição vazia em lista | Falha. O JSON trocaria o valor por `null`. |
| `-0` | Vira `0`, sem aviso. |
| `Date`, `Map`, `Set` e instâncias de classe | Falha. Converta antes, por exemplo com `toISOString()`. |
| `NaN`, `Infinity`, `BigInt`, funções, símbolos e referências circulares | Falha. |

Quem chama recebe sempre o valor **relido do JSON**, já na primeira execução. Assim, uma propriedade omitida
falta também na primeira vez, e não só no replay.

### Chave de idempotência: argumento de `fn`

`fn` recebe `{ idempotencyKey }`, o SHA-256 de `JSON.stringify([executionId, key])`. A chave não muda entre
tentativas, tem tamanho fixo e só caracteres ASCII, então cabe em um cabeçalho HTTP.

### Passos estritamente sequenciais

Chamar `step()` com outro passo em andamento falha com `ConcurrentStepError`. Isso cobre `Promise.all`, passo
dentro de passo, passo sem `await` e passo chamado depois do fim do workflow. O passo que já estava em
andamento termina e tem o resultado gravado antes de o erro ser propagado, porque seu efeito pode já ter
acontecido.

### `STEP_STARTED` antes de `fn`

Cada tentativa grava `STEP_STARTED` antes de executar `fn`. Com isso:

- Renomear ou remover um passo interrompido é detectado. Sem o evento, o efeito se repetiria com outra chave de
  idempotência.
- Se duas rodadas leram o mesmo histórico, só uma consegue gravar o evento, e a outra falha com
  `HistoryConflictError` antes de executar `fn`.

A ordem comparada no replay é a do primeiro `STEP_STARTED` de cada passo.

### Erro em `fn` encerra a rodada, mesmo com `try/catch`

Quando `fn` lança um erro, `runExecution` rejeita com esse mesmo erro. **Um `try/catch` em volta de `step()` não
muda isso:** o workflow até pode capturar o erro, mas nenhum outro passo executa e a rodada falha com o erro
original. Nada é gravado sobre a falha, e a próxima rodada tenta o passo de novo.

O motivo é o determinismo. Se o workflow pudesse capturar o erro e seguir por outro caminho, o próximo replay
tentaria o passo de novo, ele poderia dar certo, e o caminho gravado no histórico deixaria de existir.

**Falhas esperadas do domínio são retornadas como valor**, e então ficam no histórico como qualquer resultado:

```ts
// Errado: a rodada termina no erro, e o estorno nunca executa.
try {
  await step('cobrar', () => api.cobrar(pedido)); // lança CartaoRecusado
} catch {
  await step('liberar-estoque', () => estoque.liberar(pedido));
}

// Certo: a recusa é um resultado. Só falhas inesperadas, como rede fora do ar, são lançadas.
const cobranca = await step('cobrar', async () => {
  const resposta = await api.cobrar(pedido);
  return resposta.recusado ? { ok: false, motivo: resposta.motivo } : { ok: true, id: resposta.id };
});
if (!cobranca.ok) await step('liberar-estoque', () => estoque.liberar(pedido));
```

A mesma regra vale para os erros do próprio motor, como não-determinismo: capturá-los não os esconde.

### Proteção do histórico no banco

- A chave primária `(execution_id, seq)` impede dois processos de gravarem na mesma posição.
- Um índice único parcial impede concluir o mesmo passo duas vezes.
- Triggers recusam `UPDATE` e `DELETE` em `events`. `INSERT OR REPLACE` também é recusado, mas só em conexões
  abertas por `openDatabase`, que liga `recursive_triggers` ([ADR 0001](0001-sqlite-append-only-event-log.md)).
- `PRAGMA user_version` guarda a versão do schema. O motor recusa um banco mais novo do que ele conhece.

O núcleo depende só da interface `ExecutionStore` (`src/core/store.ts`), implementada em `src/store/`. Ela é
síncrona, como o driver: quando o método retorna, a gravação já é durável.

## Consequências

- Cada passo custa duas gravações com `synchronous = FULL`, em vez de uma.
- Se o retorno não for serializável, o erro só aparece **depois** do efeito colateral. O passo fica como
  interrompido e se repete na próxima rodada, com a mesma chave. O worker não o repete sozinho: a execução vai para
  `DEAD_LETTER` ([ADR 0005](0005-worker-lease-and-retry-policy.md)).
- Duas chamadas diretas a `runExecution` podem rodar a mesma execução ao mesmo tempo. O histórico continua íntegro,
  mas `fn` pode rodar nas duas, com a mesma chave. Entre workers, o lease do
  [ADR 0003](0003-lease-based-worker-and-retries.md) impede isso enquanto não vence.
- A chave de idempotência depende do ID da execução. Dois bancos que usem o mesmo ID próprio com o mesmo sistema
  externo geram a mesma chave. Com o UUID padrão, isso não acontece.
- Um passo cuja `fn` nunca termina prende uma chamada direta a `runExecution`. O worker abandona a rodada depois de um
  tempo sem progresso ([ADR 0005](0005-worker-lease-and-retry-policy.md)).
- Um passo sem `await` que também falha gera uma `unhandledRejection`, que por padrão encerra o processo do Node.
- O motor não detecta outras fontes de não-determinismo, como `Date.now()` fora de um passo, a menos que elas
  mudem a sequência de passos.

## Alternativas descartadas

- **Serialização com tipos (`superjson`, `node:v8`):** preservaria `Date` e `Map`, mas exige dependência extra ou
  grava um formato binário, ilegível ao inspecionar o banco.
- **Rejeitar propriedades `undefined`:** mais rígido, mas falharia depois do efeito colateral por causa de um
  simples campo opcional.
- **Chave de idempotência legível (`exec-1:cobrar`):** mais fácil de depurar, mas exige tratar separadores,
  acentos e limite de tamanho.
- **Passos paralelos:** a ordem das chamadas pode depender de qual passo termina primeiro, então seria preciso
  gravar e reproduzir também a ordem de conclusão. Permitir no futuro não quebra workflows existentes.
- **Gravar a falha e repeti-la no replay:** permitiria `try/catch`, mas o passo nunca mais seria tentado, contra o
  retry do ADR 0003.
