# ADR 0008: Espera durável por tempo e por sinal

- **Status:** aceito, complementado pelos ADRs [0009](0009-workflow-versioning.md) e [0010](0010-history-purge.md)
- **Data:** 2026-12-25

## Contexto

Workflows precisam esperar: três dias até um lembrete, ou a resposta de uma pessoa. Com o que existia, a espera teria de
ficar dentro de um passo. Ela ocuparia um worker, recomeçaria do zero a cada queda e seria tratada como passo travado
depois de `stallTimeoutMs`, que é de 10 min ([ADR 0005](0005-worker-lease-and-retry-policy.md)).

## Decisão

### Duas esperas e um envio

| Função | O que faz |
|---|---|
| `sleep(chave, ms)` | Espera um tempo |
| `waitForSignal(chave, { timeoutMs? })` | Espera um valor vindo de fora. Devolve `{ received: true, value }` ou `{ received: false }` se o prazo acabou |
| `sendSignal(store, execução, chave, valor?)` | Envia o valor. Responde `accepted` ou `duplicate` |

Passos e esperas ocupam **a mesma sequência e dividem as mesmas chaves**. O replay compara a posição, a chave e o tipo, então
trocar um passo por uma espera também é não-determinismo. Esperar em paralelo com outra operação falha com
`ConcurrentStepError`, como já valia para passos ([ADR 0004](0004-step-execution-contract.md)).

### Esperar é gravar a hora e encerrar a rodada

1. `WAIT_STARTED` grava **a hora em que a espera acaba**, e não a duração. Ela vale até o fim, mesmo que o processo caia ou
   que a duração mude no código.
2. `settleWait`, em uma única transação, confere o relógio e os sinais guardados. Se a espera já acabou, grava
   `WAIT_COMPLETED` com o resultado, e o workflow segue. Se não, suspende a execução.
3. Suspender grava `ATTEMPT_SUSPENDED`, solta o lease e marca em `executions` a chave esperada (`wait_key`) e a hora de
   voltar à fila (`next_attempt_at`). Sem prazo, essa hora nunca chega.

A execução suspensa continua `PENDING`, e a consulta que os workers já faziam a encontra na hora certa. Não há agendador
novo, e quem espera não ocupa worker nem renova lease. Um `CHECK` no banco impede que uma execução tenha as duas coisas,
espera e lease.

**Chegar a uma espera é progresso.** A contagem de tentativas volta a zero, como na conclusão de um passo.

| Quando o processo morre | O que acontece |
|---|---|
| Antes de `WAIT_STARTED` | O lease vence, e a espera começa a contar na retomada |
| Entre `WAIT_STARTED` e a suspensão | O lease vence, e vale a hora já gravada |
| Durante a espera | Nada: ela não depende de nenhum processo |
| Antes do commit de `WAIT_COMPLETED` | O lease vence, e a retomada conclui a espera |
| Depois de `WAIT_COMPLETED` | O lease vence, e o workflow segue com o resultado gravado |

### Na suspensão, o `await` nunca termina

`runExecution` rejeita com `ExecutionSuspendedError`, e o worker trata isso como um resultado normal (`suspended`). O
workflow, porém, não recebe erro algum: fica parado naquele `await` até ser descartado. **Nenhum `catch` ou `finally` dele
roda.** Um erro lançado ali faria um `finally` desfazer o trabalho a cada espera, e um `catch` poderia engoli-lo.

O preço é uma regra para quem escreve workflows: **abra e feche cada recurso dentro do mesmo passo.** Um arquivo aberto fora
dele não seria fechado.

Uma rodada suspensa não grava mais nada. Se algum código dela ainda estiver vivo, por exemplo depois de um `Promise.race`,
qualquer passo ou espera que ele tente é recusado antes de chegar ao banco.

Antes de suspender, o motor deixa o event loop dar uma volta. É o que faz `Promise.all([sleep(...), step(...)])` ou um `await`
esquecido falhar na hora, e não dias depois, quando a espera terminar.

### Sinais entram por uma tabela própria

Só o dono do lease grava em `events` ([ADR 0003](0003-lease-based-worker-and-retries.md)), e quem envia um sinal não é o dono.
Por isso, o sinal vai para `signals`, que também só aceita inserção, e a própria execução copia o valor para o histórico em
`WAIT_COMPLETED`. O replay lê só o histórico.

| Quando o sinal chega | Resposta |
|---|---|
| Já existe um com a mesma chave | `duplicate`. Vale o primeiro, e nada muda |
| Antes de a execução chegar à espera | `accepted`. Fica guardado e é entregue sem suspender |
| Durante a espera, antes do prazo | `accepted`. A execução volta à fila na mesma transação |
| No instante do prazo ou depois | `SignalTooLateError` |
| A execução já terminou | `SignalTooLateError` |
| A execução está em `DEAD_LETTER` | `accepted`. É entregue se houver replay manual |

- **A repetição é conferida antes de tudo.** Um passo pode enviar um sinal, cair e enviar de novo quando a outra execução já
  terminou. Responder com um erro mandaria para dead-letter quem fez tudo certo.
- **O prazo é estrito e decidido no envio.** Um sinal aceito sempre chega ao workflow, mesmo que o worker só o encontre
  depois do prazo. Um sinal recusado nunca chega. Assim, a resposta não depende da velocidade dos workers.
- **Uma chave recebe um único sinal.** Para vários avisos, use uma chave para cada um, como `resposta-1` e `resposta-2`.

### Correção no laço do worker

`run()` só esperava de verdade com a fila vazia. Com passos síncronos e a fila sempre cheia, tudo era promise já resolvida,
o event loop não andava, e o processo ignorava o `SIGINT` e o `AbortSignal`. O defeito é anterior às esperas e não depende
delas, mas apareceu neste trabalho e foi corrigido junto. Agora o laço dá uma volta no event loop entre uma execução e outra.

### CLI

`inspect` mostra o que cada execução espera e até quando. `signal <banco> <execução> <chave> [json]` envia um sinal, pelo mesmo
caminho de `sendSignal` e com a conferência do banco que `replay` já fazia
([ADR 0007](0007-cli-read-only-access-and-build.md)). Um sinal repetido ou atrasado sai com o código 1, porque o valor
digitado não foi gravado.

O script `cli` do `package.json` passou a chamar o `tsc` por `node node_modules/typescript/bin/tsc`. No Windows, o npm escapa
os argumentos conforme o **primeiro** comando do script. Com `tsc`, que é um `.cmd`, ele escapava uma vez a mais, e o `node`
que vem depois recebia as aspas e os espaços estragados. Nenhum JSON com aspas chegava à CLI, e um ID ou caminho com espaços
também não.

### Testes

- **Queda:** mais 8 pontos exatos, 6 em volta da espera e 2 em quem envia o sinal (`tests/crash-wait.test.ts`).
- **Caos:** cada pedido passa por um `sleep` e um `waitForSignal`. O processo principal envia sinais antes da espera, durante
  ela, perto do prazo, repetidos ou nenhum. O verificador do [ADR 0006](0006-crash-and-chaos-testing.md) ganhou três regras:
  nenhuma espera termina antes da hora, todo sinal aceito chega ao workflow, e nenhuma espera ou sinal é consumido duas
  vezes. A rodada também é reprovada se não provocar cada um desses casos.

## Consequências

- **O código fora dos passos roda uma vez a mais por espera,** porque a retomada percorre o workflow desde o início.
- **A espera nunca acaba antes da hora, mas pode acabar depois.** Um worker ocioso consulta a fila a cada `pollIntervalMs`, de
  1 s por padrão, e um worker ocupado só depois de terminar o que faz. Isso vale para o prazo e para o sinal.
- **A hora é a do relógio do sistema.** Adiantá-lo encurta a espera, e atrasá-lo a prolonga. Uma espera concluída não volta
  atrás.
- **Esperas longas atravessam atualizações do código.** Mudar a ordem dos passos quebra quem está esperando, como já
  acontecia com quem estava na fila, só que agora por dias. Ainda não há versionamento de workflows.
- **Um sinal com a chave errada é aceito,** porque o motor não sabe quais esperas ainda virão. `inspect` mostra os sinais que
  nenhuma espera recebeu.
- **Não há autenticação.** Quem consegue gravar no banco consegue enviar sinais. O valor é conferido como JSON, mas não quanto
  ao formato que o workflow espera.
- **Sem worker,** quem chama `runExecution` recebe `ExecutionSuspendedError` e precisa chamar de novo na hora indicada.
- **Só o paralelismo que aparece na hora é acusado.** Um passo solto que só tentasse rodar bem depois da suspensão é recusado
  sem aviso, e é tentado de novo quando a execução voltar.
- **Uma espera que suspende grava quatro eventos** (`WAIT_STARTED`, `ATTEMPT_SUSPENDED`, `ATTEMPT_STARTED` e `WAIT_COMPLETED`),
  e um passo, dois.
- **O schema passa para a versão 3.** Bancos da versão 2 são migrados, e as execuções em andamento continuam. Pare os workers
  antigos antes: um que já esteja com o banco aberto não entende os eventos novos.

## Alternativas descartadas

- **Lançar um erro especial para suspender:** é mais simples, mas roda os `catch` e `finally` do autor a cada espera.
- **Esperar com um timer dentro do processo:** ocupa o worker e se perde na queda.
- **Um status `WAITING`:** exigiria recriar a tabela para mudar o `CHECK` e uma segunda consulta na fila. `wait_key` já diz
  quem está esperando.
- **Gravar o sinal direto em `events`:** disputaria posições com o dono do lease e quebraria a regra de um só escritor.
- **Aceitar um sinal atrasado se o workflow ainda não voltou:** o resultado dependeria de qual worker chegasse primeiro.
- **Uma fila de vários valores por chave:** quem repetisse um envio criaria outro valor. Com uma chave por sinal, reenviar é
  seguro.
- **Recusar sinais para esperas que ainda não começaram:** quem envia teria de adivinhar a hora certa e tentar de novo.
