import type { Data } from './types.js';
import { record } from './store.js';

export function validQuick(quick: unknown): boolean {
  return quick === undefined || record(quick) && record(quick.vars)
    && Number.isInteger(quick.timeoutSec) && quick.timeoutSec >= 30 && quick.timeoutSec <= 900
    && !['seed', 'tier', 'reservedSeeds', 'pairedPlan'].some(key => Object.hasOwn(quick.vars, key));
}

export function quickRuns(round: Data): Data[] {
  return Object.values(round.quick || {});
}

// Only executor lifecycle paths use this union. Evidence consumers use round.runs.
export function executionRuns(round: Data): Data[] {
  return [...quickRuns(round), ...(round.runs || [])];
}

export function pendingRun(run: Data): boolean {
  return run.state === 'queued' || run.state === 'running' || run.retryable === true;
}

export function queuedRuns(round: Data): Data[] {
  const quick = quickRuns(round);
  return (quick.some(pendingRun) ? quick : round.runs).filter((run: Data) => run.state === 'queued');
}

export function quickSummary(round: Data): Data | undefined {
  return round.quick && Object.fromEntries(quickRuns(round).map(({ id, group, seed, state, start, end, error, jobId, cancelResult }) =>
    [group, { id, seed, state, start, end, error, ...(jobId ? { jobId } : {}), ...(cancelResult ? { cancelResult } : {}) }]));
}
