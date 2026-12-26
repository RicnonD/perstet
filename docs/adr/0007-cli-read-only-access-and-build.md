# ADR 0007: CLI, leitura sem alterar o banco e build

- **Status:** aceito, complementado pelos ADRs [0008](0008-durable-waits.md), [0009](0009-workflow-versioning.md) e
  [0010](0010-history-purge.md)
- **Data:** 2026-12-25

## Contexto

Saber por que uma execução parou exigia SQL, e devolvê-la à fila, um script. O [ADR 0005](0005-worker-lease-and-retry-policy.md)
deixou essa lacuna registrada. Também faltava uma forma de usar o motor de fora: um ponto de entrada, exemplos e o
JavaScript que o Node 22.12 consegue rodar, já que o código usa *parameter properties*.

## Decisão

### Três comandos, sem dependência nova

| Comando | O que faz | Altera o banco? |
|---|---|---|
| `inspect <banco>` | Lista as execuções e o que falta para cada uma andar | Não |
| `inspect <banco> <execução> [--full]` | Mostra a linha do tempo: tentativas, falhas, passos e resultado | Não |
| `dlq <banco>` | Lista as execuções em `DEAD_LETTER` e o motivo | Não |
| `replay <banco> <execução>` | Devolve à fila uma execução em `DEAD_LETTER` | Sim |

- **`replay` só aceita `DEAD_LETTER`.** Quem recusa os outros estados é o `requeue` do armazenamento
  ([ADR 0005](0005-worker-lease-and-retry-policy.md)), na mesma transação que muda a fila. A CLI não monta SQL.
- **Saída:** código 0 para sucesso, 1 quando o pedido falha e 2 quando o comando está errado. Horários em UTC.
- **A pilha dos erros só aparece com `--full`,** porque expõe caminhos da máquina. Sem a opção, textos com mais de 200
  caracteres são cortados, com aviso.
- **Caracteres de controle são escapados.** IDs e mensagens de erro vêm de fora e poderiam apagar a tela ou falsificar
  linhas.
- **Um erro que a CLI não conhece é propagado com a pilha,** porque indica um defeito dela.

### A leitura tem um caminho próprio

`openReader` (`src/store/sqlite-reader.ts`) abre o banco com `readonly`, então quem impede a gravação é o SQLite, e não o
cuidado de quem escreve a consulta. Ele não cria o arquivo, não ativa o WAL e não migra o schema. Banco inexistente,
arquivo de outro programa e schema de outra versão são recusados com uma mensagem específica.

**`replay` passa primeiro por essa mesma conferência.** `openDatabase` cria o arquivo que não existe, e `createSqliteStore`
cria as tabelas que faltam. Sem a conferência, um caminho digitado errado deixaria um banco vazio no disco ou as nossas
tabelas no banco de outro programa.

### Camadas

A CLI só formata texto e nunca importa o driver. `core`, `worker` e `store` não sabem que ela existe.
`ExecutionStore` e `ExecutionQueue` não ganharam métodos de consulta, porque nem o núcleo nem o worker precisam deles.
`tests/architecture.test.ts` confere essas regras.

### Um único build em `dist/`

`npm run build` compila `src/` e `examples/` com o `tsc` do projeto. `bin` e `exports` apontam para `dist/`, e os
exemplos usam `import 'perstet'`, como faria quem instala o pacote. `rootDir` e `outDir` no `tsconfig.json` deixam o
TypeScript conferir esse import mesmo sem `dist/`.

`npm run cli` e os exemplos compilam antes de rodar, porque com `ignore-scripts=true`
([ADR 0001](0001-sqlite-append-only-event-log.md)) o npm não roda `prepare`. Os testes não dependem de `dist/`: compilam em
uma pasta própria.

### A documentação usa `npm run cli`, e não `npx`

O pacote não está publicado, e o nome está livre no npm. Um `npx perstet` fora da raiz do projeto poderia baixar e
executar o que alguém publicasse com esse nome. `npx --no` recusa instalar, mas a segurança dependeria de ninguém esquecer
a opção. `npm run cli` só roda o código desta pasta.

## Consequências

- **Consultar pode deixar dois arquivos ao lado do banco:** um `-shm` e um `-wal` vazio, criados pelo SQLite para ler em modo
  WAL. O `.db` não muda, e a próxima conexão de escrita os remove ao fechar.
- **Por causa desses arquivos,** a consulta pode falhar em uma pasta sem permissão de escrita.
- **Um banco da versão 1 do schema não pode ser consultado** até que um worker atual o abra e migre.
- **Os índices não atendem a estas consultas.** `inspect` sem execução e `dlq` percorrem a tabela inteira e carregam o
  resultado na memória. Não há filtro nem paginação.
- **Payloads e mensagens aparecem como foram gravados.** Quem tem acesso ao banco e à CLI vê os dados do workflow.
- **No PowerShell, `--full` e `--confirm` exigem o `--` entre aspas:** `npm run cli '--' inspect ... --full`. Sem elas, o
  PowerShell descarta o `--`, e o npm toma a opção para si. Pelo mesmo motivo existe o comando `help`, além de `--help`.
- Cada chamada de `npm run cli` compila o projeto, o que leva cerca de um segundo.
- Os tipos publicados em `dist/` citam os de `better-sqlite3`, que hoje é dependência só de desenvolvimento
  (`@types/better-sqlite3`). Publicar o pacote vai exigir rever isso.

## Alternativas descartadas

- **Abrir para escrita com `query_only`:** não deixaria arquivos para trás, mas, depois de uma queda, fechar a conexão
  passaria o WAL para o `.db`. A consulta alteraria o arquivo que se quer investigar.
- **Métodos de consulta em `ExecutionStore`:** obrigariam qualquer armazenamento a implementar o que só a CLI usa.
- **`tsx` ou o suporte nativo do Node a TypeScript:** pelos motivos do [ADR 0006](0006-crash-and-chaos-testing.md).
- **Uma biblioteca de linha de comando:** `parseArgs`, do próprio Node, basta para três comandos e uma opção.
