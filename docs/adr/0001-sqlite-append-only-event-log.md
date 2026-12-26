# ADR 0001: SQLite local com log de eventos append-only

- **Status:** aceito, complementado pelo [ADR 0010](0010-history-purge.md)
- **Data:** 2026-12-25

## Contexto

O motor precisa registrar o progresso de cada workflow de forma que uma queda de processo, em qualquer
instante, não perca nem corrompa o que já foi concluído. Também precisa rodar 100% local, sem
infraestrutura externa, e permitir que vários workers na mesma máquina usem o mesmo banco.

## Decisão

**SQLite em arquivo local é o único armazenamento do MVP**, acessado com `better-sqlite3`.

**O histórico é uma tabela de eventos append-only.** O motor nunca faz `UPDATE` no histórico de um passo
concluído: toda mudança de estado é um novo evento. Dados operacionais, como o lease do
[ADR 0003](0003-lease-based-worker-and-retries.md), não são histórico e podem ser atualizados.

**Toda conexão é aberta por `openDatabase`** (`src/store/database.ts`), que aplica:

| Configuração | Motivo |
|---|---|
| `journal_mode = WAL` (em disco) | Leitores não bloqueiam o escritor, nem o contrário. Se o WAL não ativar, a abertura falha. |
| `busy_timeout` (padrão: 5000 ms) | Espera por um lock em vez de falhar na primeira disputa. |
| `foreign_keys = ON` | Impede eventos órfãos. |
| `recursive_triggers = ON` | Faz `INSERT OR REPLACE` disparar os triggers de `DELETE`. Sem isso, ele reescreveria o histórico em silêncio. |
| `synchronous = FULL` | Um commit confirmado resiste também a queda de energia, não só a `SIGKILL`. O padrão do driver em WAL é `NORMAL`, que não garante isso. |
| `fullfsync = ON` | Completa o `synchronous = FULL` no macOS, onde o `fsync` comum pode deixar os dados no cache do disco. O [padrão do SQLite](https://www.sqlite.org/pragma.html#pragma_fullfsync) é desligado. Não tem efeito nos outros sistemas. |

### Por que o `busy_timeout` não basta para ativar o WAL

Na primeira abertura, o SQLite converte o banco para WAL: lê o cabeçalho e promove essa leitura a escrita. Se
outra conexão já reservou a escrita, ele falha **na hora** com `SQLITE_BUSY`, sem consultar o `busy_timeout`,
porque duas leituras esperando a mesma promoção ficariam em deadlock. Com 6 processos abrindo juntos um banco
novo, 14 de 60 aberturas falharam assim.

Por isso, `openDatabase` repete a conversão a cada 10 ms até o prazo de `busyTimeoutMs`. O modo WAL fica gravado
no arquivo, então as aberturas seguintes não passam por essa disputa.

### Por que `better-sqlite3` e não `node:sqlite`

- **Versão do SQLite fixada pelo lockfile.** Até a versão 3.51.2, o SQLite tem o
  [WAL-reset bug](https://sqlite.org/wal.html), uma corrupção rara quando duas conexões escrevem ou fazem
  checkpoint ao mesmo tempo. É o nosso cenário com vários workers. O `better-sqlite3` 13.2.0 embute a
  3.54.1, corrigida. Com `node:sqlite`, a versão depende do Node de cada pessoa: o 22.14.0 embute a 3.47.2,
  afetada.
- **Estabilidade.** Em dezembro de 2026, `node:sqlite` é experimental no Node 22 e release candidate no 24 e no 26.
- **Transações.** `.transaction().immediate()` já trata commit, rollback e aninhamento.

## Consequências

- Instalar e testar exige apenas Node.js e `npm install`.
- O histórico completo serve para replay, auditoria e depuração.
- O SQLite aceita um escritor por vez, então a vazão de escrita é limitada. `synchronous = FULL` reduz
  essa vazão em troca de durabilidade. No macOS, o `fullfsync` tende a reduzi-la mais, o que não foi medido.
- Transações que leem e depois escrevem devem usar `BEGIN IMMEDIATE`. Em WAL, promover uma transação de
  leitura para escrita pode falhar com `SQLITE_BUSY` sem respeitar o `busy_timeout`.
- O WAL exige que todos os processos estejam na mesma máquina. Discos de rede não são suportados.
- O log de uma execução só cresce. Depois que ela termina, ele pode ser apagado por inteiro, quando alguém pede
  ([ADR 0010](0010-history-purge.md)).
- O `.npmrc` define `ignore-scripts=true`. Sem isso, um [bug do npm](https://github.com/npm/cli/issues/9837)
  tenta recompilar o `better-sqlite3` ao instalar pelo lockfile e falha em máquinas sem compilador C++. Em
  troca, uma dependência futura que precise de script de instalação vai exigir rever essa opção.
- `better-sqlite3` é um módulo nativo, com tipos mantidos pela comunidade. O driver fica restrito a
  `src/store/`, para que trocá-lo por `node:sqlite` não afete o restante do motor.

## Alternativas descartadas

- **Postgres:** resolve concorrência e escala, mas exige um servidor, contra o objetivo de clonar e rodar.
- **Redis:** também exige um servidor, e a durabilidade depende da configuração de persistência.
- **Tabela só com o estado atual (`UPDATE`):** mais simples, mas perde o histórico de que o replay depende.
