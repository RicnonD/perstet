import { randomInt } from 'node:crypto';
import { formatReport, isApproved } from './report.js';
import { runChaos } from './run.js';

// Posicionais porque, no PowerShell, o npm descarta opções como `--seed`.
const [seed = String(randomInt(1_000_000)), duration = '60'] = process.argv.slice(2);
const seconds = Number(duration);

if (!(seconds > 0)) {
  console.error('Uso: npm run test:chaos [semente] [segundos]');
  process.exit(2);
}

const interruption = new AbortController();
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.once(signal, () => interruption.abort());

console.log(`Semente ${seed}. O teste leva cerca de ${seconds} s.`);
try {
  const result = await runChaos({ seed, seconds, signal: interruption.signal, onProgress: console.log });
  console.log(`\n${formatReport(result, { seed, seconds })}`);
  process.exitCode = isApproved(result) ? 0 : 1;
} catch (error) {
  if (!interruption.signal.aborted) throw error;
  console.error('Interrompido. Processos e arquivos temporários removidos.');
  process.exitCode = 130;
}
