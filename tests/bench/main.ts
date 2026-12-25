import { availableParallelism } from 'node:os';
import { formatReport } from './report.js';
import { InvalidMeasurementError, REPETITIONS, runBench, WARMUP_MS, WINDOW_MS } from './run.js';

const interruption = new AbortController();
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.once(signal, () => interruption.abort());

// O andamento vai para a saída de erro. A saída padrão só recebe o trecho em Markdown.
const startedAt = performance.now();
const onProgress = (message: string) => {
  console.error(`[${String(Math.round((performance.now() - startedAt) / 1_000)).padStart(3)} s] ${message}`);
};

try {
  const result = await runBench({ signal: interruption.signal, onProgress });
  onProgress('Pronto. Para atualizar docs/benchmark.md, substitua o trecho de resultados por este:');
  console.log(
    `\n${formatReport(result, {
      date: new Date(),
      platform: process.platform,
      node: process.version,
      cores: availableParallelism(),
      repetitions: REPETITIONS,
      warmupMs: WARMUP_MS,
      windowMs: WINDOW_MS,
    })}`,
  );
} catch (error) {
  if (interruption.signal.aborted) {
    console.error('Interrompido. Processos e arquivos temporários removidos.');
    process.exitCode = 130;
  } else if (error instanceof InvalidMeasurementError) {
    console.error(`Medição reprovada, sem resultado. ${error.message}`);
    console.error('Se outros programas usavam o disco, repita com a máquina livre.');
    process.exitCode = 1;
  } else {
    throw error;
  }
}
