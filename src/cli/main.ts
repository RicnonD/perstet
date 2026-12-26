#!/usr/bin/env node
import { runCli } from './cli.js';

// Quem lê a saída pode parar antes do fim, como em `inspect banco.db | head`.
process.stdout.on('error', (error: NodeJS.ErrnoException) => {
  if (error.code !== 'EPIPE') throw error;
});

const { exitCode, stdout, stderr } = await runCli(process.argv.slice(2));
process.stdout.write(stdout);
process.stderr.write(stderr);
// Sem `process.exit`, que poderia cortar uma saída longa ainda não escrita.
process.exitCode = exitCode;
