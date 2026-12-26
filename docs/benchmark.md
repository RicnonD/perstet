# Medição de desempenho

Quantas execuções por segundo o motor aguenta, quanto ele acrescenta a cada passo e o que limita os dois.

> **De onde vêm os números.** São de uma única rodada, de 25/12/2026, em uma única máquina. Foi a rodada estável do código
> atual, já com o versionamento. Nas outras duas estáveis, o código era anterior a ele. Estas são as sete rodadas feitas
> depois que a medição ficou pronta, com 1 worker e passos vazios:
>
> | Disco, segundo o próprio relatório | Passos/s | Passo p50 (ms) |
> | --- | --- | --- |
> | Estável, código atual: a rodada desta página | 576 | 1,12 |
> | Estável, código anterior | 586 | 1,12 |
> | Estável, código anterior | 653 | 1,01 |
> | Instável | 458 | 1,22 |
> | Instável | 141 | 1,56 |
> | Instável | 394 | 1,30 |
> | Instável | 381 | 1,29 |
>
> Nas duas últimas instáveis, o disco foi observado, e outros programas do computador gravavam nele. Nas outras duas, a causa
> não foi verificada. Uma só rodada estável não mostra se o versionamento mudou o desempenho. Leia os valores como ordem de
> grandeza.

## Como rodar

```sh
npm run bench
```

Leva pouco mais de um minuto. Feche o que usa o disco e não rode os testes ao mesmo tempo: qualquer outra gravação disputa com
a medição. O andamento vai para a saída de erro, e o resultado, em Markdown, para a saída padrão.

O comando termina com código 1, sem mostrar números, se o trabalho medido não conferir com o que está no banco.

## Em resumo

- **O disco é o limite, e não o processador.** Cada gravação só retorna depois de chegar ao disco (`synchronous = FULL`,
  [ADR 0001](adr/0001-sqlite-append-only-event-log.md)). Um passo faz duas, e elas são 84% do custo mediano de um passo
  vazio, com 1 worker.
- **Com passos vazios, mais workers não ajudam.** Um worker já ocupa sozinho a única gravação que o SQLite aceita por vez.
- **Com passos que esperam, ajudam muito.** Enquanto um worker aguarda a rede, o banco está livre para os outros. É o uso
  comum: aqui, 8 workers fizeram 7 vezes o trabalho de um. O ganho deve continuar até a soma dos workers chegar ao limite do
  disco, o que não foi medido.
- **O tamanho do banco não mudou a vazão dos workers além do ruído,** com 30 mil execuções concluídas ou na fila. O ruído foi
  alto, de até 37% da mediana, então uma diferença menor pode ter passado despercebida.
- **Criar execuções ficou mais lento com o histórico grande:** 27% na mediana desta rodada, com as faixas sobrepostas, e 14% em
  outra rodada estável, com o código anterior e sem sobreposição.
- **Com workers disputando o disco, a espera é desigual.** Um worker pode fazer a maior parte do trabalho enquanto outro
  aguarda por centenas de milissegundos.

## Resultados

<!-- resultados: início. Substitua até o fim pela saída de `npm run bench`. -->

Medido em 25/12/2026: Windows, Node v22.14.0, 12 núcleos lógicos. Cada cenário rodou 5 vezes, com 300 ms de aquecimento e 800 ms medidos.

Cada célula traz a mediana das repetições e, entre parênteses, o menor e o maior valor.

### Passos vazios: só o custo do motor

| Workers | Execuções/s | Passos/s | Passo p50 (ms) | Passo p99 (ms) | Maior passo (ms) | Parte do worker mais ocupado |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | 193 (166 a 201) | 576 (498 a 604) | 1,12 (1,09 a 1,24) | 3,57 (2,05 a 5,97) | 7,13 (5,39 a 26,5) | 100% (100% a 100%) |
| 2 | 200 (161 a 205) | 603 (484 a 615) | 1,09 (1,08 a 1,30) | 6,05 (2,60 a 8,14) | 337 (22,8 a 639) | 89% (86% a 97%) |
| 4 | 193 (178 a 223) | 588 (541 a 666) | 1,12 (0,957 a 1,18) | 38,4 (1,76 a 111) | 841 (4,16 a 948) | 53% (43% a 84%) |
| 8 | 198 (179 a 220) | 595 (530 a 656) | 1,07 (0,980 a 1,18) | 111 (2,88 a 186) | 741 (338 a 840) | 44% (34% a 63%) |

### Passos que esperam 20 ms: mais perto do uso comum

| Workers | Execuções/s | Passos/s | Passo p50 (ms) | Passo p99 (ms) | Maior passo (ms) | Parte do worker mais ocupado |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | 15,0 (13,8 a 15,0) | 45,0 (43,8 a 45,0) | 1,41 (1,37 a 1,51) | 2,87 (1,91 a 4,75) | 2,87 (1,91 a 4,75) | 100% (100% a 100%) |
| 8 | 105 (103 a 108) | 315 (313 a 323) | 1,43 (1,31 a 2,55) | 39,4 (37,2 a 58,7) | 83,9 (47,2 a 110) | 13% (13% a 14%) |

### De 1 para 8 workers, nos dois casos

| Passo | 1 worker (passos/s) | 8 workers (passos/s) | Efeito |
| --- | --- | --- | --- |
| Vazio | 576 (498 a 604) | 595 (530 a 656) | 1,03× (dentro da variação) |
| Espera de 20 ms | 45,0 (43,8 a 45,0) | 315 (313 a 323) | 7,00× |

### Tamanho do banco, com 1 worker e passos vazios

| Banco | Execuções/s | Passos/s | Passo p50 (ms) | Passo p99 (ms) | Maior passo (ms) | Efeito nos passos/s |
| --- | --- | --- | --- | --- | --- | --- |
| Pequeno: 5.000 na fila | 193 (166 a 201) | 576 (498 a 604) | 1,12 (1,09 a 1,24) | 3,57 (2,05 a 5,97) | 7,13 (5,39 a 26,5) | referência |
| 30.000 execuções concluídas | 199 (135 a 208) | 599 (403 a 625) | 1,04 (1,02 a 1,62) | 3,29 (1,91 a 7,75) | 11,4 (9,25 a 26,3) | 1,04× (dentro da variação) |
| 30.000 execuções na fila | 209 (155 a 213) | 628 (465 a 639) | 1,05 (0,966 a 1,25) | 1,78 (1,72 a 5,36) | 7,10 (6,24 a 28,9) | 1,09× (dentro da variação) |

### Criar execuções com `startExecution`, uma por vez

| Banco | Execuções/s | p50 (ms) | p99 (ms) | Efeito |
| --- | --- | --- | --- | --- |
| Pequeno: 5.000 na fila | 1.652 (810 a 1.711) | 0,552 (0,539 a 0,712) | 1,11 (1,05 a 5,44) | referência |
| 30.000 execuções concluídas | 1.201 (1.143 a 1.434) | 0,598 (0,567 a 0,647) | 1,57 (1,06 a 5,69) | 0,73× (dentro da variação) |

### Disco, variação e conferência

- **Disco:** um commit mínimo leva 0,470 ms (0,443 a 0,495) na mediana, ou 1.996 (1.343 a 2.107) commits/s seguidos. Um passo faz 2 commits, e uma execução de 3 passos, 8. Os do passo respondem por 84% do p50 de um passo vazio, com 1 worker.
- **Maior variação entre repetições:** 37% da mediana, em passos vazios, 1 worker, 30.000 execuções concluídas.
- **Conferência:** 6.994 execuções e 20.982 passos lidos dos bancos, com o aquecimento, iguais ao que os workers contaram, e 5.586 execuções criadas. Avisos de banco ocupado: 0.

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
  verdade, porque rodar 30 mil levaria mais de dois minutos.
- **Os bancos ficam em `node_modules/.cache`,** e não na pasta temporária do sistema. Em alguns Linux, ela fica na memória, e a
  gravação durável sairia de graça.
- **Tudo é conferido.** As execuções e os passos que os workers contaram precisam ser os que o banco ganhou. Worker que não
  reporta, processo que cai, janela sem trabalho, falha no histórico ou lease esquecido reprovam a medição.

O código está em `tests/bench/`. O `npm test` confere os cálculos, a conferência e o relatório, mas não roda a medição.

Se o comando for morto à força, os workers saem sozinhos, mas uma pasta `dee-*` pode ficar em `node_modules/.cache`.

## Como atualizar os resultados

1. Rode `npm run bench` duas vezes seguidas, com a máquina livre, e compare as medianas.
2. Substitua o trecho entre os comentários `resultados: início` e `resultados: fim` pela saída do comando.
3. Reescreva a nota "De onde vêm os números" e confira se o resumo do começo ainda vale.
4. Atualize a seção de desempenho do `README.md` e a do `README.pt-BR.md`.
