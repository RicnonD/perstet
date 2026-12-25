# ADR 0006: Testes de queda e de caos com processos reais

- **Status:** aceito, complementado pelos ADRs [0008](0008-durable-waits.md) e [0009](0009-workflow-versioning.md)
- **Data:** 2026-12-25

## Contexto

As garantias dos ADRs [0002](0002-deterministic-replay-model.md) e [0003](0003-lease-based-worker-and-retries.md) valem
para processos que morrem sem aviso. Os testes das fases anteriores simulam isso dentro de um único processo, com
relógio manual. Faltava matar processos de verdade e provar as garantias a partir do que sobra em disco.

## Decisão

### Dois testes

| | Teste de queda (`tests/crash.test.ts`) | Teste de caos (`tests/chaos/`) |
|---|---|---|
| Comando | `npm test` | `npm run test:chaos [semente] [segundos]` |
| Onde o processo morre | Em 7 pontos exatos, inclusive entre dois comandos da mesma transação | Em qualquer instante |
| Tempo | Relógio injetado, sem esperas | Relógio real, lease de 600 ms, 60 s por padrão |
| O que acrescenta | Janelas estreitas demais para o acaso acertar | Vários workers disputando a mesma fila |

Os dois usam o mesmo verificador. Os argumentos do caos são posicionais porque, no PowerShell, o npm descarta opções
como `--seed`.

### A prova vem de dois registros independentes

Cada processo grava seus efeitos em um arquivo próprio, com escrita síncrona, fora do banco. Cada efeito guarda a chave de
idempotência, o token do lease e a posição (`seq`) do `STEP_STARTED` que o originou. O verificador (`verify.ts`) confronta
esses arquivos com a tabela `events`, por posição e token. Horários não serviriam para ordenar gravações de processos
diferentes no mesmo milissegundo. Eles só são usados para conferir que nenhum lease foi tomado antes do prazo.

**Falta de dados também reprova.** Todo `STEP_COMPLETED` precisa do efeito da mesma tentativa, e todo efeito, do seu
`STEP_STARTED`. O caos também é reprovado se não provocar quedas, passos repetidos e leases perdidos. O verificador tem
testes próprios, que falsificam um histórico correto de uma forma por vez.

### Workers que travam, além dos que morrem

Um processo morto nunca volta para gravar, então só com `SIGKILL` a conferência do token quase não seria exercitada. Por
isso, alguns passos travam o processo por mais tempo que o lease, e ele volta enquanto o novo dono trabalha.

O travamento vem depois do efeito. Se um worker perder o lease antes de disparar o efeito, por exemplo em uma máquina
sobrecarregada, ele ainda o dispara, como prevê o ADR 0003. O relatório conta esses **efeitos atrasados** à parte, e só
quando o histórico confirma que o passo foi concluído por um token maior.

### Como os processos filhos rodam

- **O `tsc` do projeto gera o JavaScript** em uma pasta de `node_modules/.cache/`, em cerca de 0,2 s. Cada execução usa uma
  pasta própria, então `npm test` e `npm run test:chaos` podem rodar juntos.
- **O pai nunca envia mensagens aos filhos.** A configuração vai na linha de comando, e as respostas, em arquivos. Assim,
  não existe a escrita para um processo recém-morto (`EPIPE`).
- **O canal entre os processos só avisa que o pai morreu**, e então os filhos saem sozinhos.
- **Uma queda provocada não se confunde com um erro.** No Windows, um processo que se mata sai com código 1, igual a um
  erro comum. Por isso, ele registra a queda antes, e erros saem com código 70. No caos, um worker que termine sem ter sido
  morto pelo teste reprova a rodada, mesmo que a fila esvazie.
- **Pontos de queda e travamentos envolvem o armazenamento e a conexão por fora.** Não há nenhum gancho em `src/`.

## Consequências

- **O caos não prova resistência a queda de energia.** Depois de um `SIGKILL`, o sistema operacional ainda grava o que
  recebeu. O `synchronous = FULL` do [ADR 0001](0001-sqlite-append-only-event-log.md) não é exercitado.
- **A semente repete os sorteios, e não a ordem entre os processos.** Uma falha pode não se repetir com a mesma semente.
  Por isso, o relatório imprime o histórico e o log completos das execuções afetadas.
- **Aprovar não prova ausência de defeitos.** O caos só mostra o que aconteceu naquela rodada. Ele não percebe, por exemplo,
  a remoção da transação que une o evento à fila. Quem percebe é o teste de queda.
- **O verificador só conhece o workflow do teste.** Ele espera três passos fixos e o resultado calculado a partir da
  entrada.
- Um ajuste do relógio do sistema para trás durante o caos pode acusar um lease tomado antes do prazo.
- Se o próprio teste levar `SIGKILL`, ou se `npm test` for interrompido, os filhos saem sozinhos, mas a pasta temporária
  pode ficar. Em falha, e com Ctrl+C no caos, tudo é apagado.
- `node_modules/.cache/dee-chaos` guarda o programa principal do caos e é regravada a cada execução.

## Alternativas descartadas

- **Suporte nativo do Node a TypeScript:** o código usa *parameter properties*, que o modo estável não aceita. Os imports
  com `.js` ainda exigiriam `module.register()`, depreciado no Node 26.
- **`tsx` ou `ts-node`:** resolveriam o mesmo problema com uma dependência a mais.
- **Escolher os pontos de queda por tempo:** o teste passaria ou falharia conforme a velocidade da máquina.
- **Pausar os workers com `SIGSTOP`:** não existe no Windows.
- **Rodar o caos pelo Vitest:** a semente teria de ir em uma variável de ambiente, e o relatório sairia misturado ao dele.
