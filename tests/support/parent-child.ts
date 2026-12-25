import { ChildProcesses, runAsChild } from '../chaos/processes.js';

/** Abre um filho, avisa o PID dele a quem o criou e fica parado, à espera de ser morto. */
runAsChild(async ({ childPath }: { readonly childPath: string }) => {
  const child = new ChildProcesses().start(childPath, {});
  process.send?.(child.process.pid);
  await child.exited;
});
