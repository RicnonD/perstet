# Durable Execution Engine (DEE)

Motor de execução durável em TypeScript + SQLite, 100% local. Workflows sobrevivem a quedas de
processo e retomam de onde pararam, sem reexecutar passos já concluídos.

## Comandos

- `npm test`: roda a suíte com Vitest.
- `npm run test:chaos [semente] [segundos]`: mata workers reais e confere as garantias (ADR 0006).
- `npm run bench`: mede vazão e latência com workers reais, em cerca de um minuto (docs/benchmark.md). Rode com a
  máquina livre.
- `npm run typecheck`: checa os tipos com `tsc --noEmit`.
- `npm run build`: compila a biblioteca, a CLI e os exemplos em `dist/`.
- `npm run example:simples`, `example:queda`, `example:espera` e `example:versoes`: compilam e rodam os exemplos.
- `npm run cli -- help`: CLI (`inspect`, `dlq`, `replay`, `signal`, `purge`). Não use `npx perstet` (ADR 0007).

## Mapa do código

- `src/core/`: `workflow()`, `step()`, `sleep()`, `waitForSignal()`, `sendSignal()`, `startExecution()`, `runExecution()`
  e replay. Define a interface `ExecutionStore`.
- `src/store/`: abertura do SQLite, schema e implementação de `ExecutionStore`; único lugar que conhece o driver.
- `src/worker/`: polling, lease, retry e dead-letter (Fase 3).
- `src/index.ts`: ponto de entrada público. Exportar um nome novo é uma decisão.
- `src/cli/`: formata as consultas e chega ao banco só por `src/store/`. `inspect`, `dlq` e `purge` sem `--confirm` nunca
  alteram o banco. Só `purgeHistory()`, de `src/core/`, apaga histórico (ADR 0010).
- `examples/`: exemplos executáveis, que importam de `'perstet'`.
- `README.md` (inglês) e `README.pt-BR.md`: têm o mesmo conteúdo e mudam juntos.
- `docs/adr/`: decisões arquiteturais. Leia os ADRs antes de mexer em armazenamento, replay ou concorrência.

## Regras permanentes

1. **Fluxo GitHub.** Toda mudança nasce de uma Issue → uma branch (`feat/...`, `fix/...`, `docs/...`,
   `test/...`) → um Pull Request → testes verdes antes do merge na `main`.
2. **Zero dependências pesadas no núcleo.** Sem Redis, Docker, Postgres ou frameworks web.
3. **Arquitetura desacoplada.** Regras de negócio e replay ficam separados do driver de armazenamento
   e de futuras CLIs/APIs. `src/core/` não importa `better-sqlite3`.
4. **Todo novo comportamento exige teste determinístico** com Vitest e, quando aplicável, testes de
   concorrência e crash.
5. **Plano antes de decidir.** Apresente um plano curto e aguarde confirmação antes de decisões
   arquiteturais novas ou da instalação de dependências extras.
6. **Nada sem autorização explícita:** `commit`, `push`, criar repositório remoto ou sobrescrever arquivos.
7. **Explique ao final.** A cada etapa/PR, descreva de forma objetiva as decisões tomadas e os
   possíveis pontos de falha.
