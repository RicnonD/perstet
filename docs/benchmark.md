# Medição de desempenho

Quantas execuções por segundo o motor aguenta, quanto ele acrescenta a cada passo e o que limita os dois.

> **De onde vêm os números.** São de uma rodada com o disco estável. Em outra rodada estável do mesmo dia, 1 worker com passos
> vazios fez 586 passos/s, com p50 de 1,12 ms. Em uma terceira, com outro programa usando o disco, fez 458 passos/s, com p50
> de 1,22 ms, e o próprio relatório avisou que o disco estava instável. Leia os valores como ordem de grandeza.

## Como rodar

```sh
npm run bench
```

Leva pouco mais de um minuto. Feche o que usa o disco e não rode os testes ao mesmo tempo: qualquer outra gravação disputa com
a medição. O andamento vai para a saída de erro, e o resultado, em Markdown, para a saída padrão.

O comando termina com código 1, sem mostrar números, se o trabalho medido não conferir com o que está no banco.

## Em resumo

- **O disco é o limite, e não o processador.** Cada gravação só retorna depois de chegar ao disco (`synchronous = FULL`,
  [ADR 0001](adr/0001-sqlite-append-only-event-log.md)). Um passo faz duas, e elas são quase todo o custo dele.
- **Com passos vazios, mais workers não ajudam.** Um worker já ocupa sozinho a única gravação que o SQLite aceita por vez.
- **Com passos que esperam, ajudam muito.** Enquanto um worker aguarda a rede, o banco está livre para os outros. É o uso
  comum, e o ganho continua até a soma dos workers chegar ao limite do disco.
- **O tamanho do banco pesa pouco.** Com 30 mil execuções concluídas ou na fila, a vazão dos workers não mudou além do ruído.
  Criar
  execuções ficou de 10% a 20% mais lento com o histórico grande.
- **Com workers disputando o disco, a espera é desigual.** Um worker pode fazer a maior parte do trabalho enquanto outro
  aguarda por centenas de milissegundos.

## Resultados

<!-- resultados: início. Substitua até o fim pela saída de `npm run bench`. -->

Medido em 25/12/2026: Windows, Node v22.14.0, 12 núcleos lógicos. Cada cenário rodou 5 vezes, com 300 ms de aquecimento e 800 ms medidos.

Cada célula traz a mediana das repetições e, entre parênteses, o menor e o maior valor.

### Passos vazios: só o custo do motor

| Workers | Execuções/s | Passos/s | Passo p50 (ms) | Passo p99 (ms) | Maior passo (ms) | Parte do worker mais ocupado |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | 218 (185 a 219) | 653 (556 a 656) | 1,01 (0,998 a 1,11) | 2,39 (1,68 a 4,94) | 5,41 (4,22 a 28,2) | 100% (100% a 100%) |
| 2 | 214 (205 a 219) | 639 (614 a 655) | 1,03 (0,998 a 1,09) | 2,27 (1,77 a 5,55) | 4,77 (4,63 a 538) | 100% (81% a 100%) |
| 4 | 205 (201 a 220) | 616 (604 a 663) | 1,06 (0,995 a 1,08) | 23,5 (1,73 a 108) | 185 (4,41 a 640) | 76% (37% a 100%) |
| 8 | 205 (179 a 216) | 614 (533 a 651) | 1,07 (0,994 a 1,16) | 135 (109 a 185) | 539 (439 a 763) | 34% (31% a 64%) |

### Passos que esperam 20 ms: mais perto do uso comum

| Workers | Execuções/s | Passos/s | Passo p50 (ms) | Passo p99 (ms) | Maior passo (ms) | Parte do worker mais ocupado |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | 15,0 (13,8 a 15,0) | 43,8 (42,5 a 45,0) | 1,42 (1,40 a 1,60) | 3,40 (1,71 a 26,8) | 3,40 (1,71 a 26,8) | 100% (100% a 100%) |
| 8 | 108 (103 a 109) | 320 (303 a 329) | 2,77 (1,43 a 2,90) | 37,3 (22,6 a 58,5) | 61,6 (43,5 a 239) | 13% (13% a 13%) |

### De 1 para 8 workers, nos dois casos

| Passo | 1 worker (passos/s) | 8 workers (passos/s) | Efeito |
| --- | --- | --- | --- |
| Vazio | 653 (556 a 656) | 614 (533 a 651) | 0,94× (dentro da variação) |
| Espera de 20 ms | 43,8 (42,5 a 45,0) | 320 (303 a 329) | 7,31× |

### Tamanho do banco, com 1 worker e passos vazios

| Banco | Execuções/s | Passos/s | Passo p50 (ms) | Passo p99 (ms) | Maior passo (ms) | Efeito nos passos/s |
| --- | --- | --- | --- | --- | --- | --- |
| Pequeno: 5.000 na fila | 218 (185 a 219) | 653 (556 a 656) | 1,01 (0,998 a 1,11) | 2,39 (1,68 a 4,94) | 5,41 (4,22 a 28,2) | referência |
| 30.000 execuções concluídas | 203 (174 a 210) | 606 (520 a 631) | 1,02 (1,01 a 1,18) | 2,07 (1,79 a 2,58) | 9,85 (9,01 a 26,2) | 0,93× (dentro da variação) |
| 30.000 execuções na fila | 213 (181 a 219) | 635 (546 a 655) | 1,03 (0,999 a 1,15) | 1,94 (1,78 a 4,55) | 6,71 (6,14 a 7,48) | 0,97× (dentro da variação) |

### Criar execuções com `startExecution`, uma por vez

| Banco | Execuções/s | p50 (ms) | p99 (ms) | Efeito |
| --- | --- | --- | --- | --- |
| Pequeno: 5.000 na fila | 1.675 (1.549 a 1.730) | 0,552 (0,516 a 0,582) | 1,09 (1,03 a 1,31) | referência |
| 30.000 execuções concluídas | 1.440 (1.329 a 1.472) | 0,552 (0,533 a 0,569) | 1,14 (1,08 a 1,35) | 0,86× |

### Disco, variação e conferência

- **Disco:** um commit mínimo leva 0,450 ms (0,448 a 0,478) na mediana, ou 2.091 (1.439 a 2.121) commits/s seguidos. Um passo faz 2 commits, e uma execução de 3 passos, 8. Os do passo respondem por 89% do p50 de um passo vazio, com 1 worker.
- **Maior variação entre repetições:** 19% da mediana, em passos vazios, 8 workers.
- **Conferência:** 7.394 execuções e 22.182 passos lidos dos bancos, com o aquecimento, iguais ao que os workers contaram, e 6.165 execuções criadas. Avisos de banco ocupado: 0.

<!-- resultados: fim -->

## O que cada número significa

- **Execuções/s e passos/s:** o que terminou na janela medida, contado no banco pelo horário dos eventos. Cada execução tem
  três passos.
- **Passo p50 e p99:** o custo que o motor acrescenta a um passo, já descontado o tempo da função do passo. Metade dos passos
  custou até o p50, e 99%, até o p99. O relógio é o de alta resolução, dentro do processo do worker.
- **Maior passo:** o pior caso da janela. Com vários workers, é quase todo espera pela vez de gravar.
- **Parte do worker mais ocupado:** quanto dos passos ficou com um worker só. Com 8 workers, uma divisão igual daria 13%.
- **Dentro da variação:** as faixas dos dois cenários se sobrepõem. Se há diferença, ela é menor que o ruído desta medição. Não
  é prova de que são iguais.
- **Disco instável:** aviso que aparece no começo dos resultados quando a referência do disco variou demais. Ela é medida uma vez
  por repetição, então a falta do aviso não garante que a máquina estava livre. Veja também a maior variação, no fim.
- **Commit mínimo:** uma linha gravada em uma transação própria, no mesmo disco e com a mesma configuração. É o piso de preço de
  qualquer gravação durável e serve para comparar máquinas diferentes.

### Por que a disputa é desigual

O SQLite não mantém uma fila de quem quer gravar. Quem encontra o banco ocupado dorme e tenta de novo, com esperas que crescem
até 100 ms. O worker que acabou de gravar já está acordado e costuma começar a próxima transação antes de os outros
tentarem. Com passos vazios, esse é o pior caso possível, porque ninguém faz pausa.

Quem espera mais de 5 s (`busyTimeoutMs`) desiste e devolve a execução à fila. O relatório conta esses casos como avisos de banco
ocupado.

### Quantos workers usar

Compare os passos/s de um worker na tabela de passos que esperam com os da tabela de passos vazios, que são o limite do disco. A
divisão dá uma ideia de quantos workers cabem antes de o disco virar o gargalo. É uma estimativa, e não algo medido aqui: passos
mais longos admitem mais workers.

## O que esta medição não prova

- **O desempenho em outra máquina.** Tudo depende do tempo que o disco leva para confirmar uma gravação, que varia muito entre
  discos, sistemas e configurações.
- **A demora para começar.** O tempo entre criar uma execução e um worker ocioso percebê-la depende de `pollIntervalMs`, 1 s por
  padrão, e fica de fora de propósito.
- **Execuções longas ou com dados grandes.** As medidas têm três passos e guardam um número em cada um. A retomada de um
  histórico longo não é medida.
- **Falhas e novas tentativas.** Nenhum passo falha, e nenhum processo morre.
- **Criar execuções com workers rodando.** `startExecution` é medido sozinho e, na prática, disputa o disco com os workers.
- **Horas de uso contínuo ou bancos maiores que 30 mil execuções.** Cada cenário é medido por menos de um segundo por vez.
- **O p99 de quem mais espera.** Um worker parado conclui poucos passos e pesa pouco no percentil. Por isso, leia o p99 junto com
  o maior passo e com a parte do worker mais ocupado.
- **Resistência a queda de energia.** A medição paga o preço do `synchronous = FULL`, mas não testa se o disco cumpre a promessa.

## Como a medição é feita

- **Workers em processos reais**, com o mesmo `createWorker` de quem usa o motor.
- **Abrir processos fica fora da conta.** Cada worker abre o banco e avisa que está pronto. Só então todos recebem o mesmo horário
  de início. O trabalho começa na hora, e o aquecimento é descartado.
- **O intervalo de consulta à fila não interfere.** Os workers chamam `runOnce()` em sequência, sobre uma fila maior do que
  conseguem esvaziar. Se ela esvaziar, a medição é reprovada.
- **Todos os cenários em cada repetição, em ordem alternada.** Assim, uma carga passageira na máquina não cai sempre sobre o
  mesmo cenário.
- **Cada rodada começa com uma cópia nova do banco.** As execuções prontas são cópias de uma que o motor criou e rodou de
  verdade, porque rodar 30 mil levaria quase meio minuto.
- **Os bancos ficam em `node_modules/.cache`,** e não na pasta temporária do sistema. Em alguns Linux, ela fica na memória, e a
  gravação durável sairia de graça.
- **Tudo é conferido.** As execuções e os passos que os workers contaram precisam ser os que o banco ganhou. Worker que não
  reporta, processo que cai, janela sem trabalho, falha no histórico ou lease esquecido reprovam a medição.

O código está em `tests/bench/`. O `npm test` confere os cálculos, a conferência e o relatório, mas não roda a medição.

Se o comando for morto à força, os workers saem sozinhos, mas uma pasta `dee-*` pode ficar em `node_modules/.cache`.

## Como atualizar os resultados

1. Rode `npm run bench` duas vezes seguidas, com a máquina livre, e compare as medianas.
2. Substitua o trecho entre os comentários `resultados: início` e `resultados: fim` pela saída do comando.
3. Confira se o resumo do começo ainda vale.
