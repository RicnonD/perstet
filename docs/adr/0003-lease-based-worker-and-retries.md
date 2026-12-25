# ADR 0003: Workers com lease, retry e dead-letter

- **Status:** aceito, complementado pelo [ADR 0005](0005-worker-lease-and-retry-policy.md)
- **Data:** 2026-12-25

## Contexto

Vários workers podem disputar as mesmas execuções. Um worker pode morrer com `SIGKILL` sem avisar ninguém,
e sua execução não pode ficar presa para sempre. Além disso, passos falham por motivos transitórios, como
uma API fora do ar, e por motivos permanentes, como um bug.

## Decisão

### Lease com expiração

Para trabalhar em uma execução, o worker adquire um lease com prazo (`lease_expires_at`) em uma transação
`BEGIN IMMEDIATE`, de modo que só um worker vença a disputa. Se o processo morrer, o lease expira e outro
worker assume, continuando pelo replay do [ADR 0002](0002-deterministic-replay-model.md).

### Token de lease em toda gravação

A expiração sozinha não basta. Um worker pausado (suspensão da máquina, event loop travado) pode voltar
depois de perder o lease e gravar por cima do novo dono:

1. O worker A adquire a execução com token 1 e trava.
2. O lease expira. O worker B assume com token 2.
3. A volta e tenta gravar com token 1. **A gravação é rejeitada.**

Por isso, cada aquisição gera um token maior que o anterior. Toda gravação confere, na mesma transação, se
o token do worker ainda é o atual.

### Retry e dead-letter

- Falhas transitórias são reagendadas com **exponential backoff**, até um limite de tentativas.
- Ao atingir o limite, a execução vai para **`DEAD_LETTER`**, sai da fila e aguarda inspeção e replay manual.
- Cada tentativa e cada falha viram eventos no log, sem alterar os anteriores.

## Consequências

- A recuperação de uma queda não exige coordenador, mas só começa quando o lease expira. Prazo curto
  recupera mais rápido e aumenta o risco de tomar a execução de um worker apenas lento.
- O token protege o **banco**, não o mundo externo: o worker A ainda pode disparar um efeito colateral depois
  de perder o lease. A proteção continua sendo a chave de idempotência do ADR 0002.
- A expiração depende do relógio do sistema. Como todos os workers estão na mesma máquina, não há diferença
  entre relógios, mas um ajuste brusco da hora pode antecipar ou atrasar a expiração.
- Os testes precisam de relógio injetável, para simular expiração e backoff sem esperas reais.

## Alternativas descartadas

- **Lock sem expiração:** um `SIGKILL` deixaria a execução presa até intervenção manual.
- **Verificar se o PID está vivo:** PIDs são reutilizados, e um processo vivo pode estar travado.
- **Manter uma transação aberta durante o passo:** bloquearia todas as outras gravações do banco.
- **Retry imediato e ilimitado:** sobrecarrega o serviço que já está falhando e esconde erros permanentes.

## Questões resolvidas na Fase 3

O [ADR 0005](0005-worker-lease-and-retry-policy.md) define a duração e a renovação do lease, os números do backoff, o
limite de tentativas e como distinguir falha transitória de permanente.
