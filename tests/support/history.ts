import type { ExecutionStore } from '../../src/core/store.js';

/** Histórico em formato compacto, por exemplo `['WORKFLOW_STARTED', 'STEP_STARTED a']`. */
export function readHistory(store: ExecutionStore, executionId: string): string[] {
  const events = store.loadExecution(executionId)?.events ?? [];
  return events.map((event) => ('stepKey' in event ? `${event.type} ${event.stepKey}` : event.type));
}
