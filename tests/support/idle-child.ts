import { runAsChild } from '../chaos/processes.js';

/** Fica parado até alguém o encerrar. */
runAsChild(() => new Promise(() => {}));
