# ADR 0002: Modelo de replay determinístico

- **Status:** aceito, complementado pelos ADRs [0004](0004-step-execution-contract.md), [0008](0008-durable-waits.md) e
  [0009](0009-workflow-versioning.md)
- **Data:** 2026-12-25

## Contexto

Depois de uma queda, o motor precisa continuar o workflow do ponto em que parou. O JavaScript não permite
salvar e restaurar a pilha de execução de uma função. A saída é executar o workflow de novo desde o
início, aproveitando os resultados já gravados no log do [ADR 0001](0001-sqlite-append-only-event-log.md).

## Decisão

**Todo efeito colateral acontece dentro de `step(key, fn)`.** A `key` é uma chave lógica, única dentro da
execução.

| Situação da chave no log | O que o motor faz |
|---|---|
| Existe `STEP_COMPLETED` | Não executa `fn`. Devolve o payload serializado salvo no log. |
| Não existe `STEP_COMPLETED` | Executa `fn`, grava `STEP_COMPLETED` com o resultado e só então segue. |
| A ordem ou o nome dos passos diverge do histórico | Falha explicitamente por não-determinismo, sem gravar nada por cima. |
| A chave se repete na mesma execução | Falha explicitamente. |

### Garantia oferecida

- **Passo concluído:** `fn` nunca roda de novo.
- **Passo interrompido:** `fn` pode rodar mais de uma vez. Se o processo morrer depois do efeito colateral
  e antes da gravação de `STEP_COMPLETED`, o motor não tem como saber que o efeito aconteceu.

Nenhum motor elimina essa janela sozinho, porque o efeito externo e o log local não compartilham uma
transação. A proteção é a **idempotência**: o passo usa uma chave estável, derivada da execução e da
`key`, para que o sistema externo reconheça e descarte a repetição.

## Consequências

- O código do workflow fora de `step()` roda a cada replay e precisa ser determinístico. Relógio, números
  aleatórios, rede e disco ficam dentro de passos.
- O retorno de `fn` precisa ser serializável.
- Renomear, remover ou reordenar passos quebra as execuções em andamento. O erro é visível, mas ainda não
  há versionamento de workflows.
- O replay percorre todos os passos anteriores, então seu custo cresce com o tamanho do histórico.
- O teste de caos da Fase 4 deve provar duas coisas distintas: que passos **concluídos** nunca se repetem e
  que passos **interrompidos** se repetem com a mesma chave de idempotência.

## Alternativas descartadas

- **Prometer execução exatamente uma vez:** seria falso para efeitos externos, pelo motivo acima.
- **Ignorar divergências e seguir o código novo:** devolveria a um passo o resultado de outro e corromperia o
  estado em silêncio.
- **Checkpoints manuais do estado:** transfere a quem escreve o workflow a responsabilidade de salvar e
  restaurar corretamente.

## Questões resolvidas na Fase 2

O [ADR 0004](0004-step-execution-contract.md) define o formato de serialização, como `fn` recebe a chave de
idempotência, por que passos paralelos não são permitidos e o que acontece quando um passo falha.
