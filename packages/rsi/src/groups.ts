import type { Data } from './types.js';

export function groupSkip(round: Data, id: string): Data | undefined {
  return Object.hasOwn(round.skipped || {}, id) ? round.skipped[id] : undefined;
}

export function isReusedGroup(group: Data | undefined): boolean {
  return !!group?.reuse;
}

export function isAppendedUnpaired(round: Data, group: Data | undefined): boolean {
  return !!group?.appended?.unpaired && (round.plan?.order === 'interleaved' || round.plan?.order === 'balanced');
}

export function activeGroups(round: Data): Data[] {
  return (round.plan?.groups || []).filter((group: Data) => !groupSkip(round, group.id));
}

export function executedGroups(round: Data): Data[] {
  return activeGroups(round).filter((group: Data) => !isReusedGroup(group));
}

export function pairedGroups(round: Data): Data[] {
  return executedGroups(round).filter((group: Data) => !isAppendedUnpaired(round, group));
}

export function activeRuns(round: Data): Data[] {
  const groups = new Set(executedGroups(round).map(group => group.id));
  return (round.runs || []).filter((run: Data) => groups.has(run.group) && run.state !== 'skipped');
}

export function pairedRuns(round: Data): Data[] {
  const groups = new Set(pairedGroups(round).map(group => group.id));
  return (round.runs || []).filter((run: Data) => groups.has(run.group) && run.state !== 'skipped');
}

export function stripAppendedGroups(groups: Data[] | undefined): Data[] {
  return (groups || []).map(({ appended: _dropAppended, ...rest }: Data) => rest);
}

export function controlSkipped(round: Data): boolean {
  return (round.plan?.groups || []).some((group: Data) => (group.control || group.id === 'control') && groupSkip(round, group.id));
}

export function canSkipGroup(round: Data, id: string): boolean {
  if (!['running', 'interrupted'].includes(round.state) || groupSkip(round, id)) return false;
  const quick = Object.hasOwn(round.quick || {}, id) ? round.quick[id] : undefined;
  if (quick?.state === 'running' || quick?.jobId) return false;
  const runs = round.runs.filter((run: Data) => run.group === id);
  return runs.length > 0 && runs.every((run: Data) => run.start == null && !run.attempts?.length && !run.jobId
    && (['queued', 'waitingQuick'].includes(run.state) && !run.retryable
      || round.state === 'interrupted' && run.state === 'failed' && run.retryable && run.error?.step === 'restart'));
}

export function markGroupSkipped(round: Data, id: string, skip: Data) {
  round.skipped = { ...round.skipped, [id]: skip };
  for (const run of round.runs.filter((run: Data) => run.group === id)) {
    Object.assign(run, { state: 'skipped', end: skip.at, retryable: false, evidence: false, error: null });
  }
}

export function skippedRerunGroups(round: Data): Data[] {
  const groups: Data[] = round.plan?.groups || [];
  const control = groups.find(group => group.control || group.id === 'control');
  const skipped = groups.filter(group => groupSkip(round, group.id));
  if (!control || !skipped.length) return skipped;
  // If the control was the only skipped arm, remeasure its treatments alongside it.
  const treatments = skipped.filter(group => group !== control);
  return [control, ...(treatments.length ? treatments : groups.filter(group => group !== control))];
}
