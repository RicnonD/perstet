# ADR 0009: Versionamento de workflows

- **Status:** aceito
- **Data:** 2026-12-25

## Contexto

A retomada roda o workflow desde o início e compara cada passo com o histórico ([ADR 0002](0002-deterministic-replay-model.md)).
Se o código mudou no meio do caminho, a comparação falha, e a execução vai para `DEAD_LETTER`. Com esperas de dias
([ADR 0008](0008-durable-waits.md)), quase toda atualização encontra alguém no meio do caminho.

A atualização também não é instantânea. Por algum tempo, workers com o código antigo e com o novo leem a mesma fila, e um
podia pegar a execução do outro ([ADR 0005](0005-worker-lease-and-retry-policy.md)).

## Decisão

### Uma execução termina na versão em que nasceu

```ts
const pedidoV1 = workflow('pedido', codigoAntigo);
const pedido = workflow('pedido', codigoNovo, { version: 2 });

createWorker(store, [pedido, pedidoV1]);
```

A versão é um inteiro a partir de 1. Sem declarar nada, vale a 1, então o código que já existe continua igual.
`startExecution` grava a versão na execução, e ela nunca muda. O worker registra pares de nome e versão, e roda cada execução
com o código do par dela.

**Uma versão que o worker não conhece fica na fila.** O filtro está na consulta que busca trabalho, então a execução não é
tocada: não gasta tentativa, não recebe lease e não ganha eventos. O mesmo vale para uma execução abandonada por um worker
que morreu.

**`runExecution` recusa outra versão, mesmo de uma execução concluída.** Lança `WorkflowMismatchError` antes de rodar ou gravar
qualquer coisa. Devolver o resultado gravado pareceria inofensivo, mas ele pode ter o formato de outra versão, e o TypeScript
diria que é o da atual.

### Quando mudar a versão

| Mudança | Versão nova? |
|---|---|
| Acrescentar, remover, renomear, trocar de lugar ou trocar o tipo de um passo ou de uma espera | Sim |
| Mudar uma condição que decide quais passos rodam | Sim |
| Mudar o formato da entrada ou do que um passo devolve | Sim. Quem está no meio do caminho tem o formato antigo gravado, e o código novo vai recebê-lo |
| Corrigir o que um passo faz por dentro, com o mesmo formato de resultado | Não |
| Mudar a duração de uma espera | Não. Quem já está esperando mantém a hora gravada |

A segunda metade da tabela importa tanto quanto a primeira. **Corrigir um passo na própria versão é o que conserta uma
execução em `DEAD_LETTER`:** corrija o código daquela versão, atualize o worker e use `replay`. Uma versão nova não alcançaria
essa execução.

Só o primeiro caso é detectado, e nem sempre. `NonDeterminismError` aparece quando o histórico e o código discordam, e agora
diz o que fazer: declarar uma versão nova e manter a antiga. Um formato diferente não muda a sequência, então o motor não tem
como perceber.

### Quando apagar uma versão

Quando `inspect` não mostrar mais nenhuma execução dela na fila, em andamento, à espera ou em `DEAD_LETTER`. As concluídas não
precisam de worker, mas quem ainda lê o resultado delas com `runExecution` precisa de um workflow declarado com a mesma versão.

### A ordem da atualização

1. Atualize os workers, com a versão nova **e** a antiga.
2. Atualize quem cria execuções.
3. Apague a versão antiga quando não restar nada dela.

Trocar os dois primeiros não perde nada: as execuções da versão nova esperam na fila por um worker que a conheça.

### A fila busca a mais antiga de cada versão conhecida

A consulta percorre as versões que o worker registrou, pega a execução mais antiga de cada uma e entrega a mais antiga de
todas. No empate, vale a ordem de criação, como antes. Uma versão movimentada não deixa a outra para trás, e a ordem em que o
worker declara as versões não importa.

O caminho óbvio seria um filtro sobre a fila inteira. Ele percorre as execuções que o worker não conhece, a cada consulta e com
a trava de escrita na mão. Medições com 30 mil execuções de uma versão desconhecida na frente:

| Consulta | Tempo |
|---|---|
| Filtro sobre a fila, com o índice antigo | 6,4 ms |
| Uma busca por versão, com 1 a 20 versões conhecidas | Menos de 0,2 ms |
| Uma busca por versão, com 200 | 0,5 ms |
| Uma busca por versão, com 2.000 | 3,6 ms |

- **As versões chegam em um único parâmetro,** lido com `json_each`. Não há limite de quantidade que possa estourar no meio da
  fila.
- **O índice da busca é fixo** (`INDEXED BY`). Se alguém rodar `ANALYZE` com a fila inteira na mesma versão, as estatísticas
  dizem que o índice não separa nada, e o SQLite passa a percorrer a tabela uma vez por versão conhecida. Com 200 versões, a
  consulta levou 3,4 s. Com o índice fixo, levou 0,5 ms.

### Migração do banco

O schema passa para a versão 4. `executions` ganha `workflow_version`, com 1 para tudo o que já existe, e o índice da fila passa
a ser por workflow, versão e hora.

**A coluna `workflow_name` passa a se chamar `workflow`, e isso é uma proteção.** Um worker da biblioteca anterior que já esteja
com o banco aberto não confere de novo a versão do schema. Se a coluna só fosse acrescentada, a consulta dele continuaria
funcionando e pegaria execuções de qualquer versão. Em um protótipo, ele mandou para `DEAD_LETTER` uma execução da versão 2. Com
o nome trocado, a consulta falha.

Isso foi conferido com processos reais: workers da biblioteca anterior rodando enquanto a nova migrava o banco.

| Situação do worker antigo | O que aconteceu |
|---|---|
| Segurava uma execução | Gravou os passos que faltavam até a espera e a suspendeu normalmente |
| Morreu segurando uma execução | O lease venceu, e um worker novo a retomou |
| Procurava trabalho | Não pegou mais nada. Mostrou `no such column: workflow_name` a cada segundo, sem parar sozinho |
| Tentou criar uma execução ou abrir o banco de novo | Erro na hora |

**O worker antigo não se encerra.** Para ele, um erro na consulta é passageiro, e ele tenta de novo. O problema fica visível no
log, mas o processo só sai quando alguém o para. Por isso, a recomendação continua a mesma: pare os workers da biblioteca
anterior antes de abrir o banco com a nova. A proteção é para quando isso for esquecido.

Isso vale para a atualização da biblioteca, uma única vez. Depois dela, atualizar o código dos workflows não exige parar todos
os workers juntos.

### CLI

`inspect` e `dlq` mostram a versão de cada execução. `inspect` também resume cada versão: quantas estão na fila, em andamento, à
espera, em `DEAD_LETTER` e concluídas, e desde quando a mais antiga da fila espera. É o que responde se uma versão já pode ser
apagada.

Se a mais antiga da fila está pronta há 1 minuto ou mais, e nada da mesma versão está em andamento, `inspect` avisa. Um lease
vencido conta como fila, desde a hora em que venceu, porque o dono parou de renová-lo.

**O aviso é um indício, e não uma prova.** O banco não sabe quais workers estão no ar. A causa pode ser a falta da versão, a
falta de qualquer worker, ou workers ocupados com outra coisa.

`replay` informa a versão de que a execução precisa.

### Testes

- **Determinísticos:** versões lado a lado, versão desconhecida, lease vencido, sinal e replay manual sem o worker certo, ordem e
  empate entre versões, e o plano da consulta com e sem `ANALYZE` (`tests/versioning.test.ts`). A migração parte de um banco da
  versão 3 com uma execução em cada estado (`tests/migrations.test.ts`).
- **Caos:** a rodada passa por uma atualização. No começo, todos os workers só conhecem a versão 1. Depois, quase todos são
  trocados: um continua só com a 1, dois conhecem as duas, e dois, só a 2. As duas versões cobram e reservam em ordem
  trocada, então rodar uma com o código da outra aparece no histórico. O verificador do [ADR
  0006](0006-crash-and-chaos-testing.md) ganhou duas regras: nenhum worker recebe uma versão que não registrou, e cada
  execução termina na sua. A rodada também é reprovada se não passar por esses casos.

## Consequências

- **O código antigo continua no projeto** enquanto houver execuções dele. É o preço de não misturar os dois.
- **Uma versão esquecida não gera erro.** As execuções dela ficam na fila, sem prazo, até alguém registrar a versão. O resumo do
  `inspect` existe por isso, mas ninguém é avisado sem olhar.
- **Mudar os passos sem mudar a versão continua sendo um erro de quem escreve.** O motor o percebe tarde, na retomada, ou nem
  percebe. Se a mudança já foi ao ar, a mesma versão pode ter execuções dos dois códigos, e nenhum deles atende a todas.
- **Uma execução não muda de versão.** Para aproveitar o código novo, crie outra execução.
- **Uma execução nova pode nascer na versão antiga,** se quem a cria ainda usa o código antigo. Ela termina normalmente nele.
- **`WorkflowMismatchError` também aparece por diferença de versão.** Quem chama `runExecution` diretamente precisa escolher a
  definição certa.
- **Consultas próprias ao banco que usem `workflow_name` precisam trocar o nome da coluna.**

## Alternativas descartadas

- **Marcadores no código, como o `patched()` do Temporal:** o mesmo workflow guarda os dois caminhos, e um evento no histórico
  diz qual vale. É bom para mudanças pequenas em execuções que duram meses. Mas os desvios se acumulam no código, tirá-los exige
  mais de uma atualização, e um worker que não conhece o marcador ainda poderia pegar a execução. Com a versão na fila, isso não
  acontece.
- **Calcular a versão pelo texto do código:** qualquer correção dentro de um passo criaria uma versão nova, e o conserto de quem
  está em `DEAD_LETTER` deixaria de funcionar. A compilação também muda o texto sem mudar o comportamento.
- **Versão em texto livre, como `'2.1'`:** sem ordem clara no resumo, e `'2'` e `'2.0'` seriam versões diferentes.
- **Pôr a versão no nome, como `pedido-v2`:** já era possível e não exigia mudar o motor. Mas o motor não saberia que são o mesmo
  workflow, e a mensagem de erro e o `inspect` não poderiam ajudar.
- **Só acrescentar a coluna, sem trocar o nome da outra:** deixaria o worker da biblioteca anterior pegar o que não conhece, como
  mostrou o protótipo.
- **Devolver à fila a execução de versão desconhecida:** cada worker a pegaria e devolveria sem parar, com gravações e eventos a
  cada volta.
- **Registrar no banco quais workers estão no ar:** daria um aviso exato no `inspect`, mas exigiria gravações periódicas de cada
  worker e uma regra para os que morrem sem avisar. Para o tamanho do projeto, a hora da mais antiga da fila já basta.
- **Mover uma execução para outra versão:** só seria seguro se os dois códigos concordassem com tudo o que já foi gravado, e o
  motor não tem como conferir isso.
