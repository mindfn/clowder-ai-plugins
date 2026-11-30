import { hypothesisRefreshState } from './hypotheses.js';
import { clipTitle } from './init.js';
import type { Data, Experiment, HostThread, RsiState } from './types.js';

export function threadBindingIssue(state: RsiState, project: string | undefined, thread: HostThread, objective?: string) {
  if (!project || thread.projectRef !== project) return { error: '请选择同一项目下的对话', status: 400 };
  if (Object.values(state.experiments).some(d => d.objective.id !== objective && d.objective.thread === thread.id))
    return { error: '此对话已绑定其他评估项，请选择另一对话', status: 409 };
  return null;
}

export function threadPicker(state: RsiState, threads: readonly HostThread[], project: string | undefined, current?: string) {
  const bound = new Set(Object.values(state.experiments).map(d => d.objective.thread));
  const options = threads.filter(thread => thread.projectRef === project && !bound.has(thread.id))
    .sort((a, b) => b.lastActiveAt - a.lastActiveAt || a.id.localeCompare(b.id))
    .map(thread => ({
      value: `thread:${thread.id}`,
      label: clipTitle(thread.title, 64, thread.id),
      current: thread.id === current,
    }));
  return { options, defaultValue: options.find(option => option.current)?.value ?? 'new' };
}

export function canRebindThread(state: RsiState, d: Experiment, now: number): boolean {
  if (!d.objective.projectPath || !d.objective.thread || d.objective.round !== 0 || !['preparing', 'ready', 'paused', 'running'].includes(d.objective.state)
      || d.executor.state === 'probing' || d.versionRequest || Object.values(d.exec || {}).some(step => step?.state === 'started')
      || d.rounds.some((round: Data) => round.state !== 'planned')
      || hypothesisRefreshState(d.hypothesisRefresh, now) === 'pending'
      || state.outbox.some(entry => entry.objective === d.objective.id && entry.kind === 'agent' && !entry.sent)) return false;
  const sentRequests = new Set(state.outbox.filter(entry => entry.objective === d.objective.id && entry.thread === d.objective.thread && entry.messageId)
    .map(entry => entry.messageId));
  return !Object.values<Data>(d.lifecycle || {}).some(event => !event.outcome && sentRequests.has(event.replyTo));
}
