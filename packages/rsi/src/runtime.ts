import { executionRuns } from './quick.js';
import { progress } from './progress.js';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { abandonRepair, ANALYSIS_LIMIT, DECISION_WAIT, decideByDefault, finishAnalysis, hasUnclaimed, nightDigest, nightDue, REPAIR_WAIT, runCycle, warnUnclaimed } from './cycles.js';
import { insideWindow } from './schedule.js';
import { bindObjectiveThread, clipTitle, message, recordInitExecution, threadTitle } from './init.js';
import { createRuns } from './runs.js';
import { isState, listOwners, readState, record, retain } from './store.js';
import { removeVersionWorktrees } from './versions.js';
import type { Data, Experiment, RsiHost, Section } from './types.js';

function executionEvents(state: import('./types.js').RsiState, d: Experiment) {
  for (const [id, event] of Object.entries(d.lifecycle || {}) as [string, Data][]) {
    if (!event.outcome || event.applied) continue;
    const dispatch = state.outbox.find((entry) => entry.kind === 'agent' && entry.objective === d.objective.id && entry.messageId === event.replyTo);
    if (!dispatch) continue;
    if (dispatch.section) {
      const step = d.exec?.[dispatch.section as Section];
      if (step?.state === 'started' && step.id === dispatch.executionId && step.by === dispatch.member)
        recordInitExecution(state, d.objective.id, dispatch.section, step.id, event.outcome, Date.now());
      // The member's turn ended normally while a step handed to it in that turn is still open: wake it once for that step.
      if (event.outcome === 'completed') for (const handed of state.outbox.filter((e) => e.kind === 'agent' && e.objective === d.objective.id && e.member === dispatch.member && e.inTurn && !e.rewoken)) {
        const open = d.exec?.[handed.section as Section];
        if (open?.state !== 'started' || open.id !== handed.executionId) continue;
        handed.rewoken = true;
        state.outbox.push({ ...handed, id: `${handed.id}-wake`, inTurn: undefined, sent: undefined, messageId: undefined });
      }
      state.experiments[d.objective.id].lifecycle[id].applied = true;
    } else if (dispatch.action === 'refreshHypotheses') {
      const refresh = d.hypothesisRefresh;
      if (refresh?.id === dispatch.refreshId && refresh.state === 'pending') {
        refresh.state = 'failed';
        refresh.outcome = event.outcome;
      }
      event.applied = true;
    } else if (dispatch.action && ['evaluate', 'version', 'direction'].includes(dispatch.action)) {
      const same = state.outbox.filter((e) => e.kind === 'agent' && e.objective === d.objective.id && e.action === dispatch.action && e.cycle === dispatch.cycle && e.member === dispatch.member);
      if (same.at(-1)?.id === dispatch.id) {
        const round = dispatch.cycle != null ? d.rounds.find((r: Data) => r.n === dispatch.cycle) : undefined;
        const stillPending = dispatch.action === 'evaluate'
          ? round?.state === 'evaluating' && d.members.find((m) => m.role === 'evaluate')?.catId === dispatch.member
          : dispatch.action === 'version'
            ? !!d.versionRequest && (dispatch.cycle == null || d.versionRequest.cycle === dispatch.cycle) && d.members.find((m) => m.role === 'iterate')?.catId === dispatch.member
            : !!round?.analysis?.waiting?.includes(dispatch.member);
        if (stillPending) {
          const who = d.members.find((m) => m.catId === dispatch.member)?.name || dispatch.member;
          const cycleNum = dispatch.cycle ?? d.versionRequest?.cycle;
          const label = dispatch.action === 'evaluate'
            ? `第 ${cycleNum} 周期评估`
            : dispatch.action === 'version'
              ? `第 ${cycleNum} 周期出版本`
              : `第 ${cycleNum} 周期方向讨论`;
          const title = event.outcome === 'completed' ? `${label}：${who} 结束了但尚未提交` : `${label}：${who} 唤醒失败（${event.outcome}）`;
          if (dispatch.action === 'evaluate' && round) round.evalStalledNotified = true;
          else if (dispatch.action === 'version' && d.versionRequest) d.versionRequest.stalledNotified = true;
          message(state, d, Date.now(), title, '在 RSI 页面点「重新触发」，或让该成员直接调用原生 MCP 工具 rsi_task 继续。', 'failed');
        }
      }
      state.experiments[d.objective.id].lifecycle[id].applied = true;
    }
  }
}

// Tool usage lives in the plugin's registered `rsi` skill (skills/rsi/SKILL.md);
// wake-up messages only keep a brief pointer to claim the current turn.
export const AGENT_HOW = '按 rsi skill 流程处理：直接调用本会话原生 MCP 工具（工具名以 rsi_task 结尾，不同 CLI 带各自前缀如 *__rsi_task({})）认领并读取本步上下文。';

export function createRuntime(host: RsiHost) {
  let stopped = false, tail = Promise.resolve();
  const runs = createRuns(host, flush);
  const subscribe = (threadId: string) => host.messaging.subscribe({ threadId, method: 'rsi.delivery' });
  // Marks a delivered entry; an entry deleted with its objective meanwhile is skipped. The write's compaction takes it out of the
  // outbox (a message stays in the objective's messages); an agent request stays while its reply may still be matched to it.
  const mark = (next: import('./types.js').RsiState, id: string, extra: Data = {}) => {
    const e = next.outbox.find((x) => x.id === id);
    if (e) Object.assign(e, { sent: Date.now(), ...extra });
    return e;
  };

  async function deliverOutbox(key: string) {
    while (!stopped) {
      const stored = await readState(host.storage, key, { readonly: true });
      if (!stored || !isState(stored.value)) return;
      const state = stored.value;
      const pending = state.outbox.filter(e => !e.sent && state.experiments[e.objective]?.objective.projectPath);
      const entry = pending.find(e => e.kind === 'subscribeThread') || pending[0];
      if (!entry) return;
      const d = state.experiments[entry.objective];
      if (entry.kind === 'createThread') {
        const thread = d.objective.thread || (await host.threads.create({ title: threadTitle(entry.title), projectRef: d.objective.projectPath,
          participants: [...new Set(d.members.filter((m) => ['prepare', 'iterate', 'evaluate'].includes(m.role)).map((m) => m.catId))] })).id;
        if (stopped) return;
        await retain(host.storage, key, (next) => { if (mark(next, entry.id)) bindObjectiveThread(next, entry.objective, thread); });
        await subscribe(thread);
      } else if (entry.kind === 'subscribeThread') {
        if (entry.thread === d.objective.thread) await subscribe(entry.thread);
        if (entry.previousThread && !Object.values(state.experiments).some(x => x.objective.thread === entry.previousThread)) {
          await host.messaging.unsubscribe?.({ threadId: entry.previousThread });
        }
        await retain(host.storage, key, (next) => { mark(next, entry.id); });
      } else if (entry.kind === 'message' || entry.kind === 'agent') {
        if (!d.objective.thread) return;
        if (entry.action === 'refreshHypotheses' && (d.hypothesisRefresh?.id !== entry.refreshId || d.hypothesisRefresh.state !== 'pending')) {
          await retain(host.storage, key, next => { mark(next, entry.id); });
          continue;
        }
        if (entry.kind === 'agent' && entry.section && d.exec?.[entry.section as Section]?.id !== entry.executionId) {
          await retain(host.storage, key, (next) => { mark(next, entry.id); });
          continue;
        }
        const content = [entry.message?.title, entry.kind === 'agent' && !['decide', 'cycleVars', 'cycleFinished'].includes(entry.action || '') ? AGENT_HOW : '', entry.message?.body, entry.message?.ask].filter(Boolean).join('\n\n');
        const sent = await host.messaging.send({ threadId: d.objective.thread, idempotencyKey: entry.id,
          ...(entry.kind === 'agent' && !entry.inTurn ? { wake: { catId: entry.member, exact: true as const } } : {}),
          payload: { provenance: { epistemicStatus: entry.kind === 'agent' ? 'user_intent' : 'observation' },
            elements: [{ elementId: entry.id, kind: 'text', payload: { text: content } },
              ...(entry.kind === 'message' && ['goal', 'conclusion', 'failed', 'plan', 'digest'].includes(entry.message.kind) ? [{ elementId: `${entry.id}-card`, kind: 'rich_block' as const,
                payload: { id: entry.id, kind: 'card' as const, v: 1 as const, title: clipTitle(entry.message.title, 120, 'RSI'), bodyMarkdown: [entry.message.body, entry.message.ask].filter(Boolean).join('\n\n') } }] : [])] } });
        if (stopped) return;
        await retain(host.storage, key, (next) => { if (mark(next, entry.id, { messageId: sent.messageId })) executionEvents(next, next.experiments[entry.objective]); });
      } else {
        await retain(host.storage, key, (next) => { mark(next, entry.id); });
      }
    }
  }

  async function flush(key: string) {
    await runs.interruptAborts(key);
    const delivery = tail.then(() => deliverOutbox(key));
    tail = delivery.catch((error: unknown) => host.log('error', 'RSI outbox delivery failed; retained for retry', { error: String(error) }));
    return delivery.then(() => { runs.wake(); });
  }

  async function start() {
    for (const [key, stored] of await listOwners(host.storage)) {
      const real = Object.values(stored.value.experiments).filter((d) => d.objective.projectPath);
      if (!real.length) continue;
      await retain(host.storage, key, (state) => {
        // A dialog draft from alpha.45–46 holds bare ids, not members; the dialog starts empty again.
        if (state.draft?.analysts.some((a) => typeof a === 'string')) delete state.draft;
        for (const d of Object.values(state.experiments).filter((d) => d.objective.projectPath)) {
          // Objectives created before alpha.24 still hold the template's placeholder members (no cat; they never act), an iterator among them.
          d.members = d.members.filter((m) => m.catId);
          // Objectives created before governance execution had its own member: the preparer keeps doing it.
          if (!d.members.some((m) => m.role === 'iterate')) d.members.push({ ...d.members.find((m) => m.role === 'prepare')!, role: 'iterate' });
          for (const round of d.rounds.filter((r: Data) => r.state === 'running')) {
            if (executionRuns(round).some(run => ['running', 'queued'].includes(run.state) && run.jobId)) {
              for (const run of executionRuns(round).filter(run => run.state === 'running')) run.state = 'queued';
              continue;
            }
            round.state = 'interrupted'; round.end = Date.now();
            for (const run of executionRuns(round).filter(run => ['running', 'queued'].includes(run.state))) Object.assign(run, {
              state: 'failed', retryable: true, end: Date.now(), error: { kind: 'env', step: 'restart', raw: '插件重启，运行已中断。' } });
          }
          if (d.executor.state === 'probing' && d.exec?.run) {
            d.executor.state = 'failed';
            recordInitExecution(state, d.objective.id, 'run', d.exec.run.id, 'cancelled', Date.now(), { reason: '插件重启，预检已中断。' });
          }
        }
      });
      if (!real.length) continue;
      for (const d of real) if (d.objective.thread) await subscribe(d.objective.thread);
      await flush(key);
    }
  }

  async function deliver(input: unknown) {
    if (!record(input) || typeof input.deliveryId !== 'string') throw new Error('Invalid RSI delivery');
    const receipt = { deliveryId: input.deliveryId };
    if (stopped || input.kind !== 'execution_status' || !['started', 'settled'].includes(input.state)) return receipt;
    for (const [key, stored] of await listOwners(host.storage)) {
      const d = Object.values(stored.value.experiments).find((d) => d.objective.projectPath && d.objective.thread === input.threadId);
      if (!d) continue;
      await retain(host.storage, key, (state) => {
        const current = state.experiments[d.objective.id];
        if (!current || current.objective.thread !== input.threadId) return;
        current.lifecycle ||= {};
        if (input.state === 'started' && typeof input.replyTo === 'string') current.lifecycle[input.executionId] ||= { replyTo: input.replyTo };
        if (input.state === 'settled' && current.lifecycle[input.executionId]) current.lifecycle[input.executionId].outcome = input.outcome;
        executionEvents(state, current);
      });
      void flush(key).catch(() => {});
      break;
    }
    return receipt;
  }
  async function tick() {
    if (stopped) return;
    let owners = await listOwners(host.storage);
    // Analysts that have not proposed in time are left out and the conclusion goes out with the directions there are;
    // a conclusion nobody decided in time inside the run window goes on with its plan. Whatever else is running:
    // the busy check below only guards starting a new cycle.
    const now = Date.now();
    const inactive = (x: Experiment) => ['paused', 'done', 'retired'].includes(x.objective.state);
    const analysisLate = (x: Experiment, r: Data) => !inactive(x) && r.analysis?.waiting.length && now - r.analysis.since > ANALYSIS_LIMIT;
    const decisionLate = (x: Experiment, r: Data) => x.objective.state === 'pending' && !x.rounds.some((other: Data) => other.n > r.n) && r.asked && !r.decision && !(r.plan?.reservedSeeds?.length && !x.candidate) && !x.upcoming?.requiresExplicitPlan && !x.policy?.requireCycleVars && now - r.asked > DECISION_WAIT && insideWindow(x.policy.schedule, now);
    const repairLate = (x: Experiment) => !inactive(x) && x.versionRequest?.repair && now - x.versionRequest.since > REPAIR_WAIT;
    const late = (state: import('./types.js').RsiState) => Object.values(state.experiments).some((x) => repairLate(x) || nightDue(x, now) || hasUnclaimed(x, now) || x.rounds.some((r: Data) => analysisLate(x, r) || decisionLate(x, r)));
    for (const [key, entry] of owners) if (late(entry.value)) {
      await retain(host.storage, key, (state) => {
        for (const x of Object.values(state.experiments)) if (repairLate(x)) abandonRepair(state, x, `${REPAIR_WAIT / 60_000} 分钟内没修好`, now);
        for (const x of Object.values(state.experiments)) for (const r of x.rounds) {
          if (analysisLate(x, r)) finishAnalysis(state, x, r, now);
          else if (decisionLate(x, r)) decideByDefault(state, x, r, now);
        }
        for (const x of Object.values(state.experiments)) warnUnclaimed(state, x, now);
        // A closed window's summary goes last, so it tells where things stand after the checks above.
        for (const x of Object.values(state.experiments)) nightDigest(state, x, now);
      });
      await flush(key);
    }
    if (stopped) return;
    owners = await listOwners(host.storage);
    // A cycle the schedule started stops its running run once its window has closed; waking the runs on every tick continues it when the window opens.
    runs.hold(owners.flatMap(([, entry]) => Object.values((entry.value as import('./types.js').RsiState).experiments)
      .flatMap((d) => d.rounds.filter((r: Data) => r.scheduled && r.state === 'running' && !insideWindow(d.policy.schedule, now)).flatMap((r: Data) => executionRuns(r).map(run => run.id)))));
    runs.wake();
    if (owners.some(([, entry]) => Object.values((entry.value as import('./types.js').RsiState).experiments).some((d) => d.objective.projectPath && (d.executor.state === 'probing' || d.rounds.some((r: Data) => r.state === 'running'))))) return;
    // Objectives take turns: of those that may start a cycle, the one whose last cycle started longest ago goes first,
    // and one that cannot start leaves the turn to the next.
    const due = (d: Experiment) => d.objective.projectPath && progress(d, Date.now()).canSchedule;
    const lastStart = (d: Experiment) => Math.max(0, ...d.rounds.map((r: Data) => r.start || 0));
    const turns = owners.flatMap(([key, entry]) => Object.values((entry.value as import('./types.js').RsiState).experiments).filter(due)
      .map((d) => ({ key, id: d.objective.id, last: lastStart(d) }))).sort((x, y) => x.last - y.last);
    for (const { key, id } of turns) {
      let started = false;
      await retain(host.storage, key, (state) => {
        started = false;
        const d = state.experiments[id];
        if (!d || !due(d)) return;
        // An interrupted cycle is resumed once by the schedule; interrupted again, it waits for 跑一轮.
        const halted = d.rounds.find((r: Data) => r.state === 'interrupted'), result = runCycle(state, d, Date.now());
        started = !!result.ok;
        if (result.error) message(state, d, Date.now(), '周期未启动', result.error, 'failed');
        // A cycle the schedule starts keeps to its window; one started with 跑一轮 does not.
        const round = started ? d.rounds.find((r: Data) => r.n === result.cycle) : undefined;
        if (round?.state === 'running') {
          round.scheduled = true;
          if (halted) { halted.autoResumed = true; halted.events.push({ at: Date.now(), kind: 'retry', text: '周期被插件重启打断，调度自动续跑一次' }); }
        }
      });
      await flush(key);
      if (started) return;
    }
  }
  // Deleted objectives: stop their run, then remove their runs folder in the project and their version worktrees.
  async function drop(removed: Experiment[]) {
    await runs.drop(removed.map((d) => d.objective.id));
    for (const d of removed.filter((d) => d.objective.projectPath)) {
      const log = (what: string) => (error: unknown) => host.log('error', `RSI could not remove a deleted objective's ${what}`, { objective: d.objective.id, error: String(error) });
      if (/^[\w-]+$/.test(d.objective.id)) await rm(join(d.objective.projectPath, 'runs', d.objective.id), { recursive: true, force: true }).catch(log('runs'));
      await removeVersionWorktrees(d).catch(log('worktrees'));
    }
  }
  return { start, flush, deliver, tick, drop, async stop() { stopped = true; await runs.stop(); await tail; } };
}
