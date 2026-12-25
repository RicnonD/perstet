# ADR 0005: Política de lease, retry e dead-letter do worker

- **Status:** aceito, complementado pelos ADRs [0007](0007-cli-read-only-access-and-build.md), [0008](0008-durable-waits.md) e
  [0009](0009-workflow-versioning.md)
- **Data:** 2026-12-25

## Contexto

O [ADR 0003](0003-lease-based-worker-and-retries.md) decidiu usar lease com token, retry com backoff e
dead-letter, mas deixou em aberto a duração do lease, a renovação em passos longos, os números do backoff e como
distinguir falha transitória de permanente. O [ADR 0004](0004-step-execution-contract.md) deixou dois limites que
afetam o worker: um passo sem fim prende a rodada, e um retorno não serializável só falha depois do efeito.

## Decisão

### O token chega às gravações por um `ExecutionStore` preso ao lease

`queue.acquire()` devolve um `Lease` com um `store` próprio, e o worker o passa para `runExecution`. A assinatura
de `runExecution` não mudou, e o núcleo não sabe que leases existem.

Cada gravação roda em `BEGIN IMMEDIATE` e, antes de tudo, faz um `UPDATE` que confere o token e estende o prazo. Se
nenhuma linha muda, ela lança `LeaseLostError` e nada é gravado.

- **Prazo vencido sem novo dono:** a gravação é aceita. Recusá-la descartaria um resultado pronto e repetiria o
  efeito. O que invalida o worker é a troca do token, não a passagem do tempo.
- **`runExecution` sem worker:** continua possível, mas não grava em uma execução que tenha lease, mesmo vencido.

### Números padrão

Todos são opções de `createWorker`.

| Opção | Padrão | Motivo |
|---|---|---|
| `leaseMs` | 30 s, renovado a cada terço | Recupera uma queda em até 30 s e tolera duas renovações perdidas. |
| `stallTimeoutMs` | 10 min | Limite de **silêncio**: o tempo sem gravar nenhum evento. Não limita a duração total. |
| `baseDelayMs`, `maxDelayMs` | 2 s, dobrando até 5 min | Com 10 tentativas, cobre de 7 a 13 min de um serviço fora do ar. |
| `maxAttempts` | 10 | Conta tentativas seguidas **sem concluir nenhum passo**. |
| `pollIntervalMs` | 1 s | Só vale quando não há trabalho. Entre execuções prontas, não há espera. |

Metade do backoff é fixa e metade é sorteada. O sorteio espalha execuções que falharam juntas, e a parte fixa
garante um intervalo mínimo.

### Contagem de tentativas

- **Concluir um passo reinicia a contagem.** Com um limite por execução, um workflow longo morreria por falhas
  isoladas em passos diferentes.
- **A tentativa é contada na aquisição, não na falha.** Assim, um workflow que derruba o processo também chega ao
  limite. O próximo worker registra a queda como `ATTEMPT_FAILED` com `LeaseExpiredError`.

### Três destinos para um erro

| Erro | Destino |
|---|---|
| `PermanentError`, lançado pelo autor do passo | `DEAD_LETTER` na hora |
| `NonDeterminismError`, `DuplicateStepKeyError`, `ConcurrentStepError`, `SerializationError` | `DEAD_LETTER` na hora: só mudam com código novo |
| `LeaseLostError`, `HistoryConflictError`, `StoreBusyError` **desta** execução | O worker desiste. Não registra falha, não agenda retry e não gasta a tentativa |
| Todo o resto, inclusive rodada parada | Retry com backoff e, no limite, `DEAD_LETTER` |

O padrão é repetir porque o tipo do erro não basta para classificar: uma falha de rede no `fetch` é um
`TypeError`, igual a um bug comum.

`StoreBusyError` é a tradução de `SQLITE_BUSY` feita pelo armazenamento, já que o worker não conhece o driver. Ao
desistir, o worker insiste até conseguir devolver a execução. Sem isso, o lease venceria e a execução perderia uma
tentativa por um problema que não é dela.

### Eventos e replay manual

`ATTEMPT_STARTED`, `ATTEMPT_FAILED`, `WORKFLOW_DEAD_LETTERED` e `WORKFLOW_REQUEUED` entram no mesmo histórico dos
passos, e o replay os ignora. `ATTEMPT_FAILED` guarda nome, mensagem, pilha e causas do erro. Outras propriedades
ficam de fora, porque bibliotecas de HTTP costumam anexar ao erro a requisição com credenciais.

`queue.requeue(id)` devolve à fila uma execução em `DEAD_LETTER`, com a contagem zerada. Os passos concluídos não se
repetem.

O estado da fila (`status`, `attempts`, `next_attempt_at`, `lease_token`, `lease_expires_at`) fica em colunas de
`executions`, atualizadas na mesma transação do evento correspondente.

## Consequências

- **Deploys:** os workers precisam ser atualizados juntos. Um worker com código antigo que pegue uma execução iniciada
  por código mais novo vê passos que não conhece, acusa não-determinismo e a manda direto para `DEAD_LETTER`. O replay
  manual a recupera depois que todos estiverem atualizados. Se os passos já gravados forem iguais nas duas versões, não
  há erro: a execução simplesmente continua com o código antigo.
- **Um passo abandonado continua rodando.** O JavaScript não permite interrompê-lo, então seu efeito pode acontecer
  junto com o da tentativa seguinte, com a mesma chave de idempotência. Passos legítimos com mais de 10 min exigem um
  `stallTimeoutMs` maior.
- **Um passo síncrono que trava o event loop por mais que `leaseMs` impede a renovação.** Com vários workers, eles podem
  tomar a execução uns dos outros até o limite de tentativas. Nesse caso, aumente `leaseMs`.
- **`SQLITE_BUSY` depois de um efeito repete o passo.** Se a conclusão não consegue o banco nem depois do
  `busy_timeout`, o resultado se perde e o passo roda de novo, com a mesma chave.
- **Parar o worker espera a execução atual terminar.** Matar o processo antes disso é seguro, mas gasta uma tentativa e
  atrasa a retomada em até `leaseMs`.
- **Cada worker roda uma execução por vez.** Mais paralelismo exige mais workers.
- **Mensagens de erro ficam no banco.** Quem escreve o passo não deve pôr segredos na mensagem.
- `ExecutionQueue` não lista as execuções em `DEAD_LETTER`. A consulta fica na CLI, com `dlq`
  ([ADR 0007](0007-cli-read-only-access-and-build.md)).

## Alternativas descartadas

- **Token como parâmetro de `runExecution` e `appendEvent`:** faria o núcleo carregar um conceito que não usa, e
  esquecer o parâmetro desligaria a proteção em silêncio.
- **Recusar gravações com o prazo vencido:** repetiria efeitos sem proteger mais nada, porque o token já impede dois
  donos.
- **Renovar o lease sem limite:** um passo que nunca termina prenderia a execução para sempre.
- **Limite de tempo por passo, no núcleo:** exigiria mudar o contrato de `step()` e não cobriria código parado fora dos
  passos.
- **Sorteio sobre a espera inteira (full jitter):** espalha melhor muitos clientes, mas pode repetir quase na hora.
- **Não repetir por padrão:** exigiria que o autor do passo reconhecesse toda falha de rede possível.
