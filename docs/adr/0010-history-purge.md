# ADR 0010: Limpeza do histórico

- **Status:** aceito
- **Data:** 2026-12-26

## Contexto

O histórico serve para retomar uma execução ([ADR 0002](0002-deterministic-replay-model.md)). Depois que ela termina, ele só
serve para consulta, e continuava no banco para sempre: o [ADR 0001](0001-sqlite-append-only-event-log.md) deixou a retenção
para depois. Uma execução de 3 passos ocupa cerca de 1.470 bytes, mais a entrada e os resultados.

Apagar tudo, porém, liberaria o ID. O ID é o que impede um pedido repetido de virar uma segunda cobrança
([ADR 0004](0004-step-execution-contract.md)).

## Decisão

### Sai o histórico, fica o ID

```ts
const { purged } = await purgeHistory(store, { olderThanMs: 30 * 24 * 60 * 60 * 1_000 });
```

A limpeza apaga os eventos e os sinais das execuções `COMPLETED`. A linha em `executions` fica, com a hora da limpeza em uma
coluna nova, `purged_at`. São cerca de 150 bytes por execução.

- **O prazo conta do fim da execução,** a hora do `WORKFLOW_COMPLETED`, e não da criação. Uma execução que passou semanas à
  espera não some no dia em que termina. O instante exato do prazo ainda fica.
- **Só `COMPLETED`.** `PENDING` ainda precisa do histórico, e `DEAD_LETTER` espera por alguém, que vai precisar saber o motivo.
- **Nada é automático.** O worker não limpa nada. Apagar dados sem volta é decisão de quem cuida do banco.

Depois da limpeza:

| Operação | O que acontece |
|---|---|
| `runExecution` | Lança `HistoryPurgedError`, com a hora. Antes, confere o workflow e a versão, como sempre |
| `startExecution` com o mesmo ID | `ExecutionAlreadyExistsError` |
| `sendSignal` | `SignalTooLateError`, mesmo para um sinal que antes seria `'duplicate'` |
| `requeue` e `replay` | `NotDeadLetteredError` |

**Um sinal repetido deixa de receber `'duplicate'`.** Sem a linha dele, não há como saber se já tinha sido aceito
([ADR 0008](0008-durable-waits.md)). Por isso, o prazo precisa ser maior que o tempo em que alguém ainda reenvia um sinal ou
pede o resultado.

### O banco recusa, mesmo que o código erre

Até aqui, os gatilhos recusavam apagar qualquer evento. Agora existe um caminho que apaga, e um erro nele perderia o histórico
de quem ainda está rodando. A versão 5 do schema limita esse caminho:

| O banco recusa | Como |
|---|---|
| Marcar uma execução que não está `COMPLETED`, ou tirar desse estado uma já limpa | `CHECK` em `purged_at` |
| Desfazer ou trocar a marca | Gatilho |
| Apagar eventos ou sinais de uma execução não marcada | Gatilhos com `WHEN NOT EXISTS`, que também recusam na dúvida |
| Gravar eventos ou sinais em uma execução limpa | Gatilhos |
| Apagar a linha da execução ou trocar o ID dela | Gatilhos. Antes, a chave estrangeira dos eventos já impedia, mas eles não estão mais lá |

Os gatilhos entram em toda gravação de evento e custam 1,7 µs cada vez, contra cerca de 450 µs do commit. Em `npm run bench`,
antes e depois, a diferença ficou dentro da variação: 586 e 598 passos/s com 1 worker, 633 e 636 com 8. São as rodadas em que o
disco ficou estável, uma de cada. As outras quatro, alternadas, tiveram o disco instável e não servem para diferenças pequenas.

### Lotes pequenos, com pausa

O SQLite aceita uma gravação por vez, e a limpeza disputa a trava com os workers.

- **Cada lote é uma transação `IMMEDIATE`** com até 100 execuções, ou menos, se passar de 1.000 linhas apagadas. Marca e apaga
  juntas: uma queda no meio não deixa nenhuma execução pela metade, e rodar de novo continua o trabalho.
- **20 ms de pausa entre os lotes.** Sem ela, a limpeza retoma a trava antes de um worker que espera por ela, porque o
  `busy_timeout` dorme entre as tentativas.
- **A procura fica fora da transação,** sem travar a escrita. Por isso, o estado e o prazo são conferidos de novo na transação.
- **Cada lote continua de onde o anterior parou,** pelo `rowid`. A linha de uma execução nunca é apagada, então a ordem não
  muda. Cada procura examina até 1.000 execuções, para não prender o processo.
- **Duas limpezas juntas dividem o trabalho.** Cada execução é contada só por quem a marcou.
- **O prazo é fixado no começo.** O que termina durante a limpeza fica para a próxima.

Medido com 30 mil execuções concluídas de 3 passos, em uma única máquina, com Windows:

| O que | Resultado |
|---|---|
| Procurar as 30 mil, sem travar a escrita | 100 ms |
| Trava de escrita de cada lote, vista por outro processo | 6,9 ms na mediana, 25 ms em um lote a cada cem e 39 ms no pior |
| Limpar as 30 mil, com 1 worker rodando | Cerca de 15 s |
| Vazão desse worker, na mediana de cinco rodadas | 620 passos/s sem a limpeza e 576 durante ela |
| Banco em uso, por execução | De 1.466 para 148 bytes |
| Tamanho do arquivo | 44 MB antes e depois |

Para quem limpa, um lote em cada dez leva mais de 40 ms, porque também passa o WAL para o `.db`. Isso não prende a trava.

Uma execução nunca é dividida entre lotes. Um histórico de milhares de eventos prende a trava pelo tempo de apagá-lo inteiro.

### A leitura do histórico é de um instante só

`loadExecution` fazia duas consultas soltas: a execução e os eventos. Se uma limpeza passasse entre elas, uma execução
concluída pareceria ter um histórico vazio e recomeçaria do primeiro passo. Agora, as duas estão na mesma transação.

Quem chama `runExecution` sem worker também não tem lease. Se outro processo terminar a execução, e uma limpeza passar antes da
próxima gravação dele, essa gravação lança `HistoryPurgedError`.

### Um processo da biblioteca anterior com o banco aberto

Ele não confere de novo a versão do schema e não conhece `purged_at`. Uma execução limpa, para ele, é uma execução com histórico
vazio, que ele tentaria recomeçar. O primeiro passo seria cobrado de novo.

O gatilho impede: um passo só roda depois de gravar `STEP_STARTED`, e essa gravação é recusada. Conferido com a biblioteca
anterior de verdade:

| O processo antigo | O que acontece |
|---|---|
| Chama `runExecution` em uma execução limpa | Erro do SQLite: `o histórico desta execução foi apagado`. Nenhum passo roda |
| Cria uma execução com um ID já usado, ou envia um sinal | Recusado, com os mesmos erros de antes |
| Segura uma execução durante a migração e a limpeza | Termina normalmente |
| Procura trabalho | Continua pegando e rodando execuções, inclusive as criadas pela biblioteca nova |
| Abre o banco de novo, ou usa a CLI | Erro na hora, por causa da versão do schema |

Diferente da migração do [ADR 0009](0009-workflow-versioning.md), o worker antigo não para de pegar trabalho. A recomendação
continua a mesma: pare os workers da biblioteca anterior antes de abrir o banco com a nova.

### CLI

`npm run cli -- purge <banco> <dias>` só conta, em somente leitura, e explica como confirmar. Com `--confirm`, apaga.

- **Esquecer a confirmação é seguro.** No PowerShell, sem aspas no `--`, a opção não chega à CLI, e o comando cai na prévia.
- **Os dias são só dígitos, de 0 a 36.500.** Em JavaScript, `Number('')` é 0, e um argumento vazio apagaria tudo.
- **`inspect` tira as limpas da lista** e diz quantas são. Elas podem ser milhares, e não há mais nada para mostrar delas.
  Continuam na contagem e no resumo por versão. Com o ID, `inspect` mostra quando o histórico foi apagado.
- **`runCli` passou a ser assíncrona,** por causa das pausas. Uma versão síncrona da limpeza, só para a CLI, seria um segundo
  caminho que apaga dados.

## Consequências

- **O arquivo não encolhe.** As próximas gravações reaproveitam o espaço livre. Para diminuí-lo, pare os workers e rode `VACUUM`
  com outra ferramenta.
- **Não é um apagamento seguro.** O conteúdo pode continuar legível no arquivo e no `-wal` até ser sobrescrito.
- **O resultado some junto.** Para guardar entradas e resultados, pare os workers e copie o arquivo do banco antes.
- **O banco ainda cresce,** cerca de 150 bytes por execução. `inspect` sem execução e a própria limpeza percorrem também as
  linhas limpas.
- **Uma execução em `DEAD_LETTER` nunca sai.** Quem não vai consertá-la continua com ela no banco.
- **A hora vem do relógio do sistema.** Se ele estiver adiantado, a limpeza alcança execuções mais novas do que o prazo pede.

### Testes

- **Determinísticos:** cada linha das tabelas acima, a fronteira exata do prazo, as corridas entre a leitura e a limpeza, os
  lotes e duas limpezas juntas (`tests/purge.test.ts`). A migração parte de um banco da versão 4 com uma execução em cada estado
  (`tests/migrations.test.ts`).
- **Processos reais:** a limpeza morta com `SIGKILL` em cinco pontos (`tests/crash-purge.test.ts`) e o comando `purge` rodando
  com três workers ocupados (`tests/cli-process.test.ts`).
- **Caos:** duas limpezas rodam durante a rodada inteira e também são mortas, inclusive no meio de uma transação. Cada uma anota
  fora do banco o que vai apagar, e o verificador do [ADR 0006](0006-crash-and-chaos-testing.md) confere as execuções limpas com
  as mesmas regras das outras. Ele ganhou três: a limpeza só alcança quem terminou há mais tempo que o prazo, apaga o histórico
  inteiro ou nada, e uma execução terminada ou limpa não roda de novo. A rodada também é reprovada se não passar por esses casos.

## Alternativas descartadas

- **Apagar também o ID:** deixaria o banco menor, mas um pedido repetido depois da limpeza rodaria de novo, com outra cobrança.
- **Mover para um arquivo de arquivamento:** guardaria os resultados, mas exigiria gravar em dois bancos de forma atômica, migrar
  o arquivo morto junto com o schema e uma forma de lê-lo. Copiar o banco antes resolve com o que já existe.
- **`VACUUM` automático depois da limpeza:** reescreve o banco inteiro com a escrita travada e precisa de espaço para uma cópia.
  O espaço livre já é reaproveitado.
- **Limpeza no worker, com prazo na configuração:** apagaria dados sem ninguém pedir, e cada worker disputaria a mesma limpeza.
- **Um lote único:** seria mais simples, mas prenderia todos os workers. No protótipo, apagar 1.000 execuções de uma vez travou a
  escrita por 115 ms.
- **Um índice pela hora do fim:** aceleraria a procura, que já não trava ninguém, e custaria uma gravação a mais em cada execução.
- **Tamanho do lote e pausa como opções:** seriam mais dois números para errar, sem um caso que os peça.
