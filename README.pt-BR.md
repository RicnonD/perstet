# Perstet

[![CI](https://github.com/RicnonD/perstet/actions/workflows/ci.yml/badge.svg)](https://github.com/RicnonD/perstet/actions/workflows/ci.yml)

[English](README.md) · **Português**

Motor de execução durável em TypeScript e SQLite. Workflows sobrevivem à queda do processo e retomam de onde pararam,
sem repetir os passos já concluídos. Roda 100% local: sem servidor, fila externa ou contêiner.

## O problema

Um pedido passa por três sistemas: reservar o item, cobrar o cliente e agendar a entrega. Se o processo morrer logo depois
da cobrança, o que fazer ao voltar? Recomeçar pode cobrar duas vezes. Desistir deixa um pedido pago que nunca sai.

A saída comum é espalhar colunas de status, tarefas agendadas e tentativas pelo código. Um motor de execução durável
resolve isso em um lugar só: grava cada passo concluído em um histórico e, depois da queda, roda o workflow de novo
aproveitando o que já foi feito.

## Demonstração

Em `npm run example:queda`, um worker se mata com `SIGKILL` no pior momento: depois de cobrar e antes de gravar que
cobrou.

```text
[worker 1] reservar: teclado separado
[worker 1] cobrar: chave 728ff01b3d10, R$ 250 cobrados

O worker 1 morreu. O banco sabe que "cobrar" começou, mas não que terminou.

[worker 2] a execução ainda é do worker 1; esperando o lease dele vencer
[worker 2] cobrar: chave 728ff01b3d10, já paga, mesmo recibo
[worker 2] enviar: teclado a caminho
[worker 2] execução: completed

Cobranças feitas pelo gateway: 1.
```

- **`reservar` já estava concluído e não rodou de novo.**
- **`cobrar` foi interrompido e rodou de novo, com a mesma chave.** O motor não tem como saber se a cobrança aconteceu.
  Quem evita a cobrança dupla é o gateway, que reconhece a chave.

O histórico conta o que houve:

```text
> npm run cli -- inspect examples/queda.db pedido-1

Linha do tempo (UTC)

   1  2026-12-25 18:24:53.412  WORKFLOW_STARTED
   2  2026-12-25 18:24:53.536  ATTEMPT_STARTED     tentativa 1, lease 1
   3  2026-12-25 18:24:53.537  STEP_STARTED        reservar
   4  2026-12-25 18:24:53.540  STEP_COMPLETED      reservar → "reserva-teclado"
   5  2026-12-25 18:24:53.541  STEP_STARTED        cobrar
   6  2026-12-25 18:24:54.562  ATTEMPT_FAILED      tentativa 1, LeaseExpiredError: O worker parou de renovar o lease antes de terminar.
   7  2026-12-25 18:24:54.562  ATTEMPT_STARTED     tentativa 2, lease 2
   8  2026-12-25 18:24:54.565  STEP_STARTED        cobrar (2ª vez)
   9  2026-12-25 18:24:54.567  STEP_COMPLETED      cobrar → "recibo-1"
  10  2026-12-25 18:24:54.567  STEP_STARTED        enviar
  11  2026-12-25 18:24:54.568  STEP_COMPLETED      enviar → "envio-teclado"
  12  2026-12-25 18:24:54.570  WORKFLOW_COMPLETED  {"recibo":"recibo-1","envio":"envio-teclado"}
```

O cabeçalho dessa saída e o fim da anterior foram omitidos.

## Como rodar

Você precisa só do Node.js 22.12 ou mais novo. Na pasta do projeto:

```sh
npm ci
npm run example:queda
```

O segundo exemplo termina um pedido e manda outro para dead-letter, por um erro que repetir não resolve. Com o banco que
ele deixa, dá para experimentar a CLI:

```sh
npm run example:simples
npm run cli -- inspect examples/simples.db
npm run cli -- dlq examples/simples.db
npm run cli -- inspect examples/simples.db pedido-2
npm run cli -- replay examples/simples.db pedido-2
```

No terceiro, dois pedidos esperam a aprovação de uma pessoa: um recebe a resposta, e no outro o prazo acaba.

```sh
npm run example:espera
npm run cli -- inspect examples/espera.db pedido-1
```

No quarto, o código muda com um pedido em andamento: o antigo termina no código antigo, e o novo já nasce no novo.

```sh
npm run example:versoes
npm run cli -- inspect examples/versoes.db
```

Esses comandos já compilam o projeto. Para só compilar, use `npm run build`.

**Use `npm run cli`, e não `npx perstet`.** O pacote não está publicado no npm. O `npm run` só roda o código desta pasta,
enquanto o `npx` poderia baixar e executar um pacote de terceiros com o mesmo nome.

## Quando usar, e quando não

O Perstet faz uma parte pequena do que as ferramentas conhecidas fazem.

| | Precisa de | Faz mais sentido quando |
|---|---|---|
| **Perstet** | Uma biblioteca e um arquivo SQLite | Tudo roda em uma máquina, e você não quer operar mais um serviço |
| [Temporal](https://docs.temporal.io/) | Um serviço com Cassandra, MySQL ou PostgreSQL, instalado por você ou contratado como Temporal Cloud. O SQLite é [só para desenvolvimento e testes](https://docs.temporal.io/temporal-service/persistence) | São várias máquinas ou várias linguagens, e a empresa depende do sistema |
| [Inngest](https://www.inngest.com/docs) | Uma plataforma hospedada ou [um servidor próprio](https://www.inngest.com/docs/self-hosting), que usa SQLite por padrão em uma máquina e PostgreSQL para ir além | As funções são disparadas por eventos ou rodam em serverless, e há passos em paralelo |
| [BullMQ](https://docs.bullmq.io/), uma fila | Redis, ou [PostgreSQL](https://docs.bullmq.io/guide/postgresql) | São muitas tarefas curtas e independentes. Para uma tarefa não recomeçar do zero, é o seu código que [guarda em que passo parou](https://docs.bullmq.io/patterns/process-step-jobs) |

Não use o Perstet se você precisa de mais de uma máquina, de passos em paralelo no mesmo workflow, de um painel ou de um
produto com suporte. Ele é um projeto pessoal, na versão 0.1.0. Os [limites](#limites) estão mais abaixo.

As informações sobre as outras ferramentas foram conferidas na documentação oficial de cada uma em dezembro de 2026.

## Uso

```ts
import { createSqliteStore, createWorker, openDatabase, startExecution, workflow } from 'perstet';
import { entregas, estoque, pagamentos } from './servicos.js';

interface PedidoInput {
  readonly item: string;
  readonly valor: number;
}

const pedido = workflow('pedido', async ({ step }, { item, valor }: PedidoInput) => {
  await step('reservar', () => estoque.reservar(item));
  const recibo = await step('cobrar', ({ idempotencyKey }) => pagamentos.cobrar(valor, idempotencyKey));
  await step('enviar', () => entregas.agendar(item));
  return recibo;
});

const db = openDatabase('loja.db');
const store = createSqliteStore(db);

// O ID próprio impede criar o mesmo pedido duas vezes.
startExecution(store, pedido, { item: 'teclado', valor: 250 }, { executionId: 'pedido-1042' });

const stop = new AbortController();
process.once('SIGINT', () => stop.abort());
await createWorker(store, [pedido]).run(stop.signal);
db.close();
```

O `import` de `'perstet'` funciona nos arquivos desta pasta, como os de `examples/`, depois do build.

Quatro regras para quem escreve um workflow:

- **Todo efeito fica dentro de um passo.** O código fora dos passos roda de novo a cada retomada, então relógio, sorteio,
  rede e disco também ficam dentro.
- **Os passos são sequenciais,** cada um com uma chave única, e o retorno precisa caber em JSON.
- **Falha esperada é retornada, e não lançada.** Um erro lançado encerra a rodada, mesmo com `try/catch`, e o worker tenta de
  novo mais tarde. Para um erro que repetir não resolve, lance `PermanentError`.
- **Cada recurso abre e fecha dentro do mesmo passo.** Quando o workflow para em uma espera, nenhum `catch` ou `finally` dele
  roda. Um arquivo ou uma conexão aberta fora do passo ficaria aberta.

### Esperas

Um workflow pode esperar um tempo ou uma resposta de fora, por segundos ou por meses:

```ts
const pedido = workflow('pedido', async ({ step, sleep, waitForSignal }, { item }: PedidoInput) => {
  await step('pedir-aprovacao', () => mensagens.pedirAprovacao(item));

  const aprovacao = await waitForSignal<{ por: string }>('aprovacao', { timeoutMs: 3 * 24 * 60 * 60 * 1000 });
  if (!aprovacao.received) return 'cancelado'; // O prazo acabou sem resposta.

  await sleep('separacao', 60 * 60 * 1000);
  await step('enviar', () => entregas.agendar(item, aprovacao.value.por));
  return 'enviado';
});

// Em outro processo, quando a resposta chegar:
sendSignal(store, 'pedido-1042', 'aprovacao', { por: 'Ana' });
```

- **Quem espera fica só no banco.** Não ocupa worker, não gasta tentativa e não depende de nenhum processo ligado.
- **A hora de acordar é gravada uma vez.** Ela não recomeça depois de uma queda nem muda se o código mudar.
- **O sinal pode chegar antes da espera.** Ele fica guardado e é entregue quando o workflow chegar lá.
- **Vale o primeiro sinal de cada chave.** Enviar de novo é seguro: `sendSignal` devolve `'duplicate'` e não muda nada.
- **Depois do prazo ou do fim da execução,** `sendSignal` lança `SignalTooLateError` e não grava nada.
- **Para avisar outra execução, chame `sendSignal` dentro de um passo,** como qualquer outro efeito.
- **As esperas seguem as regras dos passos:** uma por vez, sempre com `await`, e com uma chave que nenhum passo ou outra espera
  da execução use.
- **O valor do sinal vem de fora.** O motor garante que é JSON, mas não que tem o formato esperado. Confira antes de usar.

### Versões

Uma execução termina na versão do código em que nasceu. Para mudar os passos de um workflow com execuções em andamento,
declare uma versão nova e mantenha a antiga no worker:

```ts
// O código que já estava no ar. Sem versão declarada, vale a 1.
const pedidoV1 = workflow('pedido', async ({ step }, { item }: PedidoInput) => {
  await step('reservar', () => estoque.reservar(item));
  await step('enviar', () => entregas.agendar(item));
});

const pedido = workflow(
  'pedido',
  async ({ step }, { item }: PedidoInput) => {
    await step('conferir', () => estoque.conferir(item));
    await step('reservar', () => estoque.reservar(item));
    await step('enviar', () => entregas.agendar(item));
  },
  { version: 2 },
);

createWorker(store, [pedido, pedidoV1]);
```

| Mudança | Versão nova? |
|---|---|
| Acrescentar, remover, renomear, trocar de lugar ou trocar o tipo de um passo ou de uma espera | Sim |
| Mudar uma condição que decide quais passos rodam | Sim |
| Mudar o formato da entrada ou do que um passo devolve | Sim. Quem está no meio do caminho tem o formato antigo gravado |
| Corrigir o que um passo faz por dentro, com o mesmo formato de resultado | Não |
| Mudar a duração de uma espera | Não. Quem já está esperando mantém a hora gravada |

- **Para consertar uma execução em `DEAD_LETTER`, corrija o passo na versão em que ela nasceu** e use `replay`. Uma versão nova
  não a alcança.
- **Atualize primeiro os workers, com as duas versões, e depois quem cria execuções.** Na ordem contrária nada se perde: as
  execuções novas esperam na fila.
- **Um worker nunca pega uma versão que não registrou.** Ela fica na fila, sem gastar tentativas, até aparecer um que a
  conheça.
- **Apague a versão antiga quando `inspect` não mostrar mais nada dela** na fila, em andamento, à espera ou em `DEAD_LETTER`.
- **O motor não percebe todo esquecimento.** Se a sequência de passos muda e a versão não, a execução vai para `DEAD_LETTER`. Se
  muda só o formato de um resultado, ele não tem como saber.

### Limpeza do histórico

O banco guarda a entrada, os passos e o resultado de tudo o que já rodou. `purgeHistory` apaga os das execuções que terminaram
há mais tempo que o prazo:

```ts
import { purgeHistory } from 'perstet';

const { purged } = await purgeHistory(store, { olderThanMs: 30 * 24 * 60 * 60 * 1_000 });
```

- **A entrada, os passos, o resultado e os sinais somem, sem volta.** Para guardar uma cópia, pare os workers e copie o arquivo
  do banco antes.
- **O ID fica.** Criar outra execução com ele continua sendo recusado, então um pedido repetido não é cobrado de novo.
- **Só sai o que está concluído,** e o prazo conta do fim da execução. O que está na fila, em andamento, à espera ou em
  `DEAD_LETTER` nunca é tocado.
- **Nada é automático.** Chame quando quiser, com os workers rodando ou não. Se a limpeza for interrompida, nenhuma execução
  fica pela metade, e o que falta sai na próxima vez.
- **Escolha um prazo maior que o tempo em que alguém ainda pode pedir o resultado ou repetir um sinal.** Depois da limpeza,
  `runExecution` lança `HistoryPurgedError`, e `sendSignal` lança `SignalTooLateError` onde antes respondia `'duplicate'`.

## CLI

| Comando | O que faz |
|---|---|
| `npm run cli -- inspect <banco>` | Lista as execuções, o que falta para cada uma andar e um resumo por versão |
| `npm run cli -- inspect <banco> <execução>` | Mostra a linha do tempo de uma execução |
| `npm run cli -- dlq <banco>` | Lista as execuções em `DEAD_LETTER` e o motivo |
| `npm run cli -- replay <banco> <execução>` | Devolve à fila uma execução em `DEAD_LETTER` |
| `npm run cli -- signal <banco> <execução> <chave> [json]` | Envia um sinal, com ou sem valor, para uma execução |
| `npm run cli -- purge <banco> <dias> [--confirm]` | Conta as execuções concluídas há mais de `<dias>` dias. Com `--confirm`, apaga o histórico delas |
| `npm run cli -- help` | Mostra a ajuda |

`inspect` e `dlq` abrem o banco só para leitura e podem ser usados com os workers rodando. Textos longos aparecem cortados.
Ao inspecionar uma execução, `--full` mostra tudo, inclusive a pilha dos erros, que pode expor caminhos da sua máquina.

No PowerShell, escreva o `--` entre aspas quando usar `--full` ou `--confirm`. Sem elas, o PowerShell descarta o `--`, e a
opção não chega à CLI:

```sh
npm run cli '--' inspect examples/simples.db pedido-2 --full
```

`inspect` avisa quando há execuções prontas há 1 minuto ou mais e nenhuma da mesma versão está em andamento:

```text
WORKFLOW  VERSÃO  NA FILA  EM ANDAMENTO  À ESPERA  DEAD_LETTER  COMPLETED  NA FILA DESDE (UTC)
pedido    1       1        0             0         0            0          2026-12-25 20:17:06.091
pedido    2       0        0             1         0            0          -

2 execuções: 2 PENDING.

Atenção: há execuções prontas há 1 minuto ou mais, e nenhuma da mesma versão está em andamento.
  pedido, versão 1: 1 na fila, a mais antiga desde 2026-12-25 20:17:06.091
Um worker livre pegaria cada uma em cerca de 1 segundo. Confira se há algum rodando e se ele registra essas versões.
```

A lista de execuções, que vem antes, foi omitida. O aviso é um indício, porque o banco não sabe quais workers estão no ar.
Eles também podem estar ocupados com outras execuções.

`replay` só aceita uma execução em `DEAD_LETTER`. Uma execução concluída, na fila ou em andamento é recusada, sem mudar nada.

O valor de `signal` é um JSON entre aspas simples:

```sh
npm run cli -- signal loja.db pedido-1042 aprovacao '{"por":"Ana"}'
```

O Windows PowerShell 5.1 descarta as aspas de dentro. Nele, escreva `'{\"por\":\"Ana\"}'`. No PowerShell 7, o comando acima
funciona como está. Um sinal repetido ou atrasado não é gravado, e o comando avisa e sai com o código 1.

`purge` só apaga com `--confirm`. Sem a opção, ele diz quantas execuções sairiam, sem mudar nada. Se o PowerShell descartar o
`--`, é isso que acontece:

```sh
npm run cli -- purge loja.db 30
npm run cli '--' purge loja.db 30 --confirm
```

As execuções limpas saem da lista de `inspect`, que diz quantas são. Com o ID, `inspect` mostra quando o histórico foi apagado.

O código de saída é 0 quando o comando dá certo, 1 quando o pedido falha e 2 quando o comando está escrito errado.

## Garantias

| Situação | O que acontece |
|---|---|
| Passo concluído | Nunca roda de novo. A retomada usa o resultado gravado. |
| Passo interrompido | Pode rodar de novo, sempre com a mesma chave de idempotência. |
| Worker morre | O lease vence, por padrão em até 30 s, e outro worker assume. |
| Worker trava e volta depois de perder o lease | O banco recusa suas gravações. |
| Falha passageira | Nova tentativa com espera crescente, até 10 seguidas sem concluir um passo nem chegar a uma espera. |
| Espera por tempo ou sinal | Nunca acaba antes da hora, mesmo com quedas, e não ocupa worker. |
| Sinal aceito | É entregue à espera da sua chave uma única vez, mesmo que o worker caia ou só volte depois do prazo. |
| Erro permanente ou tentativas esgotadas | A execução vai para `DEAD_LETTER` e espera um replay manual. |
| Código mudou, com uma versão nova declarada | Cada execução termina na versão em que nasceu. |
| Nenhum worker conhece a versão da execução | Ela espera na fila, sem gastar tentativas. |
| Código mudou a ordem ou o nome dos passos ou das esperas, sem versão nova | A execução vai para `DEAD_LETTER`, sem misturar resultados. |
| Histórico apagado por uma limpeza | A execução não roda de novo, e o ID continua ocupado. O próprio banco recusa. |

## Limites

**O motor não promete execução exatamente uma vez.** Entre o efeito externo e a gravação existe uma janela que nenhum motor
elimina sozinho. Por isso, o sistema externo precisa reconhecer a chave de idempotência.

O que ainda não foi provado:

- **O teste de caos roda por pouco tempo.** Ele já rodou no Windows 11, onde o projeto é desenvolvido, e em Linux e macOS, nos
  computadores do GitHub Actions, por 60 s a cada mudança. Um defeito raro pode precisar de mais tempo para aparecer.
- **Queda de energia não é testada.** Para resistir a ela, o banco usa `synchronous = FULL` e, por causa do macOS,
  `fullfsync`. Mas o teste de caos só mata processos.
- **O teste de caos mostra o que aconteceu em uma rodada.** Ele não prova a ausência de defeitos.

O que faz parte do desenho:

- **Cada worker roda uma execução por vez,** e cada execução tem um só dono por vez. Mais paralelismo exige mais workers.
- **Declarar a versão é responsabilidade de quem escreve o workflow,** e o código antigo precisa ficar no projeto enquanto
  houver execuções dele.
- **Ao atualizar a própria biblioteca, pare antes os workers da anterior.** Se um deles ficar rodando, o banco protege o
  histórico, mas o worker pode deixar de pegar trabalho ou repetir um erro a cada segundo até alguém o parar.
- **Uma espera pode acabar um pouco depois da hora.** Um worker ocioso consulta a fila a cada segundo, por padrão, e um
  ocupado termina antes o que está fazendo. A hora é a do relógio do sistema, então adiantá-lo encurta a espera.
- **Quem grava no banco pode enviar sinais.** Não há autenticação.
- **Tudo roda em uma máquina.** O SQLite aceita uma gravação por vez e não funciona em disco de rede neste modo.
- **O histórico cresce até você pedir uma limpeza,** e ela não encolhe o arquivo: as próximas gravações reaproveitam o espaço
  livre. De cada execução limpa, sobra uma linha pequena, que guarda o ID.
- **Entradas, resultados e mensagens de erro ficam no banco como foram gravados.** Não ponha segredos neles: a limpeza não é um
  apagamento seguro, e partes do que ela apagou podem continuar legíveis no arquivo por um tempo.

## Desempenho

O limite é a gravação em disco. Um passo faz duas, e cada uma só retorna depois de chegar ao disco. Medido em **uma única
máquina**, com Windows, Node.js 22.14 e 12 núcleos lógicos:

| | 1 worker | 8 workers |
|---|---|---|
| Passos vazios, só o custo do motor | 576 passos/s (498 a 604) | 595 passos/s (530 a 656) |
| Passos que esperam 20 ms | 45,0 passos/s (43,8 a 45,0) | 315 passos/s (313 a 323) |

Cada valor é a mediana de cinco repetições, com a menor e a maior entre parênteses.

- **O motor acrescenta 1,12 ms a um passo vazio,** na mediana com 1 worker. Um em cada cem passa de 3,57 ms.
- **Com passos vazios, mais workers não ajudam.** A diferença da tabela está dentro da variação. Com passos que esperam, 8
  workers fizeram 7 vezes o trabalho de um.
- **Os números dependem do disco.** Na mesma máquina, em quatro rodadas que o relatório marcou como instáveis, 1 worker com
  passos vazios fez de 141 a 458 passos/s.

`npm run bench` mede na sua. O método, todas as rodadas e o que a medição não prova estão em
[docs/benchmark.md](docs/benchmark.md).

## Arquitetura

| Parte | Responsabilidade |
|---|---|
| `src/core/` | Workflows, passos e replay. Não conhece banco, fila nem CLI. |
| `src/worker/` | Fila, lease, novas tentativas e dead-letter. Só depende do núcleo. |
| `src/store/` | SQLite: gravação e consulta. É o único lugar que conhece o driver. |
| `src/cli/` | Formata as consultas. Chega ao banco por `src/store/`. |

A única dependência de produção é o `better-sqlite3`. As decisões, com as alternativas descartadas, estão nos ADRs:

- [0001: SQLite local com log de eventos append-only](docs/adr/0001-sqlite-append-only-event-log.md)
- [0002: Modelo de replay determinístico](docs/adr/0002-deterministic-replay-model.md)
- [0003: Workers com lease, retry e dead-letter](docs/adr/0003-lease-based-worker-and-retries.md)
- [0004: Contrato de execução dos passos](docs/adr/0004-step-execution-contract.md)
- [0005: Política de lease, retry e dead-letter](docs/adr/0005-worker-lease-and-retry-policy.md)
- [0006: Testes de queda e de caos com processos reais](docs/adr/0006-crash-and-chaos-testing.md)
- [0007: CLI, leitura sem alterar o banco e build](docs/adr/0007-cli-read-only-access-and-build.md)
- [0008: Espera durável por tempo e por sinal](docs/adr/0008-durable-waits.md)
- [0009: Versionamento de workflows](docs/adr/0009-workflow-versioning.md)
- [0010: Limpeza do histórico](docs/adr/0010-history-purge.md)

## Teste de caos

`npm run test:chaos` roda cinco workers em processos próprios, mata um deles a todo momento e trava outros por mais tempo
que o lease. Cada pedido também passa por duas esperas, e o teste envia sinais antes, durante e depois da hora. No meio do
caminho, o código é atualizado: parte dos workers passa a conhecer a versão nova, e parte continua só com a antiga.

Enquanto isso, dois processos apagam o histórico do que terminou há mais de 1,5 s. Eles também são mortos, inclusive no meio de
uma transação, e anotam fora do banco o que vão apagar. No fim, o teste junta essas anotações ao histórico do banco e confronta
tudo com um registro externo dos efeitos. Trecho da saída de uma rodada real de 60 s, com a semente 2026 e lease de 600 ms:

```text
  Execuções concluídas                            1297 de 1297
  Passos concluídos                               3891
  Efeitos disparados                              4135
  Passos com efeito repetido                      230
  Workers mortos com SIGKILL                      132
  Leases vencidos (quedas e travamentos)          231
  Workers vivos barrados por perder o lease       99
  Falhas provocadas nos passos                    131
  Efeitos atrasados de quem perdeu o lease        0
  Execuções suspensas em uma espera               2184
  Esperas interrompidas por queda ou travamento   95
  Execuções acordadas por um sinal                452
  Sinais que chegaram antes da espera             321
  Esperas encerradas pelo prazo                   388
  Sinais repetidos, descartados                   300
  Sinais recusados por atraso                     177
  Execuções concluídas na versão nova             431
  Deixadas na fila por quem não conhece a versão  802
  Passaram por workers de versões diferentes      597
  Execuções com o histórico apagado               1279
  Execuções ainda inteiras no fim                 18
  Limpezas mortas com SIGKILL                     95
  Limpezas mortas no meio de uma transação        63
  Insistências em execuções já limpas             409
  Avisos de banco ocupado                         0
  Tempo para esvaziar a fila no fim               2.2 s

Garantias
  ok      Passo concluído nunca roda de novo
  ok      Passo repetido usa sempre a mesma chave de idempotência
  ok      Efeitos e histórico contam a mesma história
  ok      Histórico sem lacunas
  ok      Token de lease sempre cresce
  ok      Nenhuma tentativa sobreposta
  ok      Nenhuma espera termina antes da hora
  ok      Todo sinal aceito chega ao workflow
  ok      Nenhuma espera ou sinal é consumido duas vezes
  ok      Nenhum worker pega uma versão que não conhece
  ok      Toda execução roda só na versão em que nasceu
  ok      Toda execução termina com o resultado certo
  ok      Limpeza só alcança quem terminou há mais tempo que o prazo
  ok      Limpeza apaga o histórico inteiro ou nada
  ok      Execução terminada ou limpa não roda de novo, e o ID continua ocupado
  ok      Banco íntegro (integrity_check)
  ok      Nenhuma falha além das provocadas

Resultado: aprovado
```

Os argumentos são opcionais: `npm run test:chaos 2026 60` repete os mesmos sorteios por 60 segundos. A ordem entre os
processos muda a cada vez, então os números também mudam.

## Desenvolvimento

```sh
npm test
npm run typecheck
npm run test:chaos
```

`npm test` inclui testes que matam um processo em 20 pontos exatos, inclusive no meio de uma transação.
A cada Pull Request, o GitHub Actions roda os testes, a checagem de tipos e 60 s do teste de caos em Linux e macOS.

## Licença

[MIT](LICENSE)
