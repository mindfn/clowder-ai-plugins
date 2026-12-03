import { executionRuns, queuedRuns } from './quick.js';
import { activeGroups, activeRuns, markGroupSkipped } from './groups.js';
import { parseDataBlocks, RUN_BLOCKS_BUDGET } from './structured-data.js';
import { executionParameters, fingerprint, measurementOf, usableEnvText } from './parameters.js';
import { tierEvidence } from './tiers.js';
import { spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises';
import { arch, cpus, platform, release } from 'node:os';
import { join, resolve } from 'node:path';
import { finishCycle, settleAbort } from './cycles.js';
import { normalizeSlicesInput, roundMetrics } from './compare.js';
import { message, recordInitExecution, submitInitStep, syncObjective } from './init.js';
import { insideWindow } from './schedule.js';
import { clip, listOwners, LOG_KEEP, record, retain, readState, isState } from './store.js';
import { executionVersion, projectCommit, projectRevision, rememberWorktree, removeVersionWorktrees, versionDirectory, versionWorktrees } from './versions.js';
import type { Data, RsiHost, RsiState } from './types.js';
import { cardKey, groupNeed, measurementWindow, slotValue, type Card } from './slots.js';

// A registered command runs in the host system's shell, like any spawned command: sh, or cmd on Windows. What it does is the members' business.
class EvidenceBlocked extends Error {}
const windows = platform() === 'win32';
export const quote = (value: string | number, win = windows) => win ? `"${String(value).replace(/"/g, '""')}"` : `'${String(value).replace(/'/g, `'"'"'`)}'`;
// A stopped command takes what it started with it: its process group, or its process tree on Windows.
function killTree(pid: number) {
  if (windows) spawn('taskkill', ['/pid', String(pid), '/t', '/f'], { stdio: 'ignore', windowsHide: true });
  else process.kill(-pid, 'SIGKILL');
}
const render = (command: string, values: Data) => command.replace(/\{(config|run|seed|job|start|end|harness|version|commit)\}/g, (_, k) => quote(values[k] ?? ''));
const canCancel = (tpl: string | undefined, values: Data | undefined) => !!tpl && !!values && (!!values.job || !tpl.includes('{job}'));
const field = (value: Data, path: string) => path.split('.').reduce((v: any, k) => v?.[k], value);
const findRun = (round: Data | undefined, id: string) => round && executionRuns(round).find(run => run.id === id);
const exists = (path: string) => stat(path).then(() => true, () => false);
const parseResult = (raw: string) => JSON.parse(raw.replace(/"(?:\\.|[^"\\])*"|\bNaN\b|-?Infinity\b/g, (token) => token.startsWith('"') ? token : JSON.stringify(token)));
// Match the registered get protocol, not the complement of active states.
// Unknown transport/provider states are not proof that the original job ended.
function classifyJobState(value: unknown): 'active' | 'terminal' | 'unknown' {
  if (!record(value)) return 'unknown';
  if (['queued', 'running'].includes(value.state)) return 'active';
  if (['done', 'failed', 'cancelled'].includes(value.state)) return 'terminal';
  return 'unknown';
}
export const pollGraceWindowMs = (timeoutSec: number | null | undefined) =>
  timeoutSec && timeoutSec >= 60 ? Math.min(600_000, Math.max(60_000, Math.floor(timeoutSec * 1000 * 0.25))) : 0;
function parseStructuredOutput(raw: string | undefined): Data | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  const candidates = [trimmed];
  const lines = trimmed.split('\n').map((l) => l.trim()).filter((l) => l.startsWith('{') && l.endsWith('}'));
  if (lines.length) candidates.push(lines[lines.length - 1]);
  for (const s of candidates) {
    if (!s.startsWith('{')) continue;
    try {
      const parsed = parseResult(s);
      if (record(parsed)) return parsed;
    } catch {}
  }
  return null;
}
// What the executor itself reports about where it measures (DESIGN §0.3 第 7 条): one JSON object from preflight.
// Diagnostic or multi-line preflight output carries no report and fails nothing.
function reportedEnvironment(stdout: string): Data | null {
  if (!stdout.trim().startsWith('{')) return null;
  try {
    const reported = parseResult(stdout);
    if (!record(reported)) return null;
    const env: Data = {};
    for (const name of ['python', 'driver', 'dataVersion', 'machine', 'chip']) {
      const value = reported[name];
      if (usableEnvText(value)) env[name === 'dataVersion' ? 'data' : name] = value;
    }
    return Object.keys(env).length ? env : null;
  } catch { return null; }
}
function isNonRetryableOutput(raw: string | undefined): boolean {
  const parsed = parseStructuredOutput(raw);
  return !!parsed && (parsed.retryable === false || parsed.errorKind === 'real' || parsed.failureKind === 'real');
}
function isRetryableOutput(raw: string | undefined): boolean {
  const parsed = parseStructuredOutput(raw);
  return !!parsed && parsed.retryable === true;
}

// A remote status/cancel result is trusted only while its original cwd revision
// and declared inputs remain intact. This contract is independent of evidence artifacts.
async function jobInputIssue(execution: Data | undefined, template: string | undefined, values: Data): Promise<string | null> {
  if (!execution || !template || typeof execution.cwd !== 'string' || !execution.cwd) return 'Original cleanup command or working directory is unavailable';
  if (!await exists(execution.cwd)) return 'Original job working directory is unavailable';
  const revision = await projectRevision(execution.cwd);
  if (revision !== (execution.inputs?.cwdRevision ?? null)) return 'Job command checkout changed or its original revision is unavailable; remote job remains unconfirmed';
  const needed = [...template.matchAll(/\{(config|run|seed|job|start|end|harness|version|commit)\}/g)].map(m => m[1]);
  if (needed.some(k => values[k] === undefined || values[k] === null || values[k] === '')) return 'Original cleanup arguments are incomplete';
  if (needed.includes('config')) {
    const bytes = await readFile(values.config, 'utf8').catch(() => undefined);
    if (bytes === undefined || !execution.inputs?.configHash || fingerprint(bytes) !== execution.inputs.configHash) return 'Cleanup config is missing or changed; remote job remains unconfirmed';
  }
  if (needed.includes('harness') && (!await exists(values.harness) || execution.inputs?.harnessRevision === undefined || await projectRevision(values.harness) !== execution.inputs.harnessRevision)) return 'Cleanup harness is unavailable or changed; remote job remains unconfirmed';
  return null;
}

// A lane executes one run, or the loop's own probe and cleanup commands. Its process,
// remote job, poll timer and stop flags belong to that run alone.
interface Lane {
  objective?: string; key?: string; cycle?: number; runId?: string; slot?: Card[];
  held: boolean; aborting: boolean; child?: ChildProcess; remote?: Data;
  awaitingJobId: boolean; awaitingQuickJobId: boolean; asyncSubmitBounded: boolean;
  abortSubmitTimer?: ReturnType<typeof setTimeout>; pollTimer?: ReturnType<typeof setTimeout>; releasePoll?: () => void;
  done?: Promise<void>;
}
const newLane = (fields: Partial<Lane> = {}): Lane => ({ held: false, aborting: false, awaitingJobId: false, awaitingQuickJobId: false, asyncSubmitBounded: false, ...fields });

export function createRuns(host: RsiHost, changed: (key: string) => Promise<void>) {
  let stopped = false, again = false, job: Promise<void> | undefined, wakeLoop: (() => void) | undefined;
  // control runs probes and cleanup between cycles; lanes run the runs of one cycle at a time.
  const control = newLane(), lanes = new Set<Lane>(), stoppedRemotes: Data[] = [];
  const dropped = new Set<string>();
  const orphanTurns = new Map<string, Promise<void>>();
  async function orphanTurn(objective: string): Promise<() => void> {
    const previous = orphanTurns.get(objective) ?? Promise.resolve();
    let release!: () => void;
    const chained = previous.then(() => new Promise<void>((done) => { release = done; }));
    orphanTurns.set(objective, chained);
    await previous;
    return () => { release(); if (orphanTurns.get(objective) === chained) orphanTurns.delete(objective); };
  }
  // limit (ms): a command still running then is stopped with its process group.
  async function command(template: string, cwd: string, values: Data, limit = 0, owner: Lane = control) {
    if (owner.objective && dropped.has(owner.objective)) return { code: -1, log: 'Objective deleted', stdout: '', timedOut: false };
    let log = '', stdout = '', expired = false;
    const MAX_STDOUT = 4 * 1024 * 1024;
    const process = owner.child = spawn(render(template, values), { cwd, shell: true, detached: !windows, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    process.stdout!.on('data', (part) => { if (stdout.length < MAX_STDOUT) stdout = (stdout + part).slice(0, MAX_STDOUT); log = (log + part).slice(-16000); });
    process.stderr!.on('data', (part) => { log = (log + part).slice(-16000); });
    const timer = limit ? setTimeout(() => {
      expired = true;
      log += `\n超过 ${Math.round(limit / 1000)} 秒没结束，已停止`;
      if (process.pid && process.exitCode === null && process.signalCode === null) {
        try { killTree(process.pid); }
        catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          if (code !== 'ESRCH' && code !== 'EPERM') host.log('error', 'RSI could not stop a timed-out command', { error: String(error) });
        }
      }
    }, limit) : undefined;
    const code = await new Promise<number>((done) => {
      process.once('error', (error) => { log += error.message; done(-1); });
      process.once('close', (exit, signal) => { if (signal) log += `\n${signal}`; done(exit ?? -1); });
    });
    clearTimeout(timer);
    if (owner.child === process) owner.child = undefined;
    return { code, log, stdout, timedOut: expired };
  }

  // The work loop starts no command once the plugin stops (stop() would otherwise wait for it to finish; stop() itself may still cancel a job) or its run is held.
  const launcher = (owner: Lane) => (template: string, cwd: string, values: Data, limit = 0) => stopped || owner.held || owner.aborting
    ? Promise.resolve({ code: -1, log: owner.aborting ? 'Cycle aborted' : owner.held ? 'Run window closed' : 'Plugin stopped', stdout: '', timedOut: false })
    : command(template, cwd, values, limit, owner);
  const launch = launcher(control);

  async function jobCommand(execution: Data | undefined, template: string | undefined, values: Data, invoke = launch, limit = 0) {
    values = { ...values, end: values.end ?? Math.floor(Date.now() / 1000) };
    const issue = await jobInputIssue(execution, template, values);
    if (issue) return { code: -1, log: issue, stdout: '', timedOut: false, unconfirmed: true };
    const result = await invoke(template!, execution!.cwd, values, limit);
    // Inputs may change while the child is running. Never accept its terminal
    // acknowledgement if the original command identity no longer holds.
    const changed = await jobInputIssue(execution, template, values);
    return changed ? { ...result, code: -1, log: `${result.log}\n${changed}`, unconfirmed: true } : { ...result, unconfirmed: false };
  }

  const cancelExecution = (execution: Data | undefined, values: Data, invoke = launch) =>
    jobCommand(execution, execution?.cancel, values, invoke, 30_000);

  const laneOf = (objective: string, cycle: number) => [...lanes].some(lane => lane.objective === objective && lane.cycle === cycle);
  const owns = (runId: string) => [...lanes].some(lane => lane.runId === runId);

  async function work() {
    try { await dispatch(); }
    // A stopping or idle loop leaves only after every lane has ended.
    finally { await Promise.allSettled([...lanes].map(lane => lane.done)); }
  }

  async function dispatch() {
    while (!stopped) {
      control.objective = undefined;
      const owners = await listOwners(host.storage);
      const cancellation = owners.flatMap(([key, entry]) => Object.values(entry.value.experiments)
        .filter((d) => d.objective.projectPath).flatMap((d) => d.rounds.filter((r: Data) => r.state === 'aborting' && !laneOf(d.objective.id, r.n)).map((round: Data) => ({ key, d, round }))))[0];
      if (cancellation) {
        const { key, d, round } = cancellation;
        control.objective = d.objective.id;
        for (const run of executionRuns(round).filter(run => run.cancelResult?.status === 'pending')) {
          if (stopped) return;
          const execution = run.execution;
          const values = { ...execution?.values, job: run.jobId || execution?.values?.job, end: Math.floor(Date.now() / 1000) };
          let result: Data;
          if (execution?.submitted === false) result = { status: 'notSubmitted', at: Date.now() };
          else if (execution?.cancel) {
            const cancelled = await cancelExecution(execution, values, command);
            if (stopped) return;
            result = { status: cancelled.code === 0 ? 'cancelled' : cancelled.unconfirmed ? 'unconfirmed' : 'failed', code: cancelled.code, log: cancelled.log.slice(-LOG_KEEP), at: Date.now() };
          } else result = { status: run.jobId || d.executor.commands.get ? 'unconfirmed' : 'localStopped', at: Date.now() };
          await retain(host.storage, key, (state) => {
            const current = findRun(state.experiments[d.objective.id]?.rounds.find((r: Data) => r.n === round.n), run.id);
            if (!current) return;
            current.cancelResult = result;
            if (result.status === 'cancelled') delete current.jobId;
          });
        }
        await retain(host.storage, key, (state) => {
          const current = state.experiments[d.objective.id];
          if (current) settleAbort(state, current, current.rounds.find((r: Data) => r.n === round.n), Date.now());
        });
        await changed(key);
        continue;
      }
      const retired = owners.flatMap(([key, entry]) => Object.values(entry.value.experiments)
        .filter((d) => d.objective.projectPath && ['done', 'retired'].includes(d.objective.state) && versionWorktrees(d).length > 0).map((d) => ({ key, d })))[0];
      if (retired) {
        await removeVersionWorktrees(retired.d);
        await retain(host.storage, retired.key, (state) => { for (const v of state.experiments[retired.d.objective.id]?.versions || []) {
          delete v.worktree;
          for (const revision of v.revisions || []) delete revision.worktree;
        } });
        continue;
      }
      // A probe never shares the machine: while one waits, lanes are not refilled, and it runs once they have ended.
      const probe = owners.flatMap(([key, entry]) => Object.values((entry.value as import('./types.js').RsiState).experiments)
        .filter((d) => d.objective.projectPath && d.executor.state === 'probing' && d.exec?.run?.state === 'started')
        .map((d) => ({ key, d })))[0];
      if (probe && !lanes.size) {
        const { key, d } = probe, executionId = d.exec!.run!.id;
        control.objective = d.objective.id;
        const executable = d.versions.map((v: Data) => executionVersion(v));
        const probeVersion = executable.find((v: Data) => v.id === d.objective.currentVersion && v.commit);
        const probeCwd = probeVersion ? (await versionDirectory(host, key, d, probeVersion)).cwd : d.objective.projectPath;
        const latestVersion = [...executable].reverse().find((v: Data) => v.commit);
        const harnessDir = latestVersion
          ? (latestVersion.id === probeVersion?.id ? probeCwd : (await versionDirectory(host, key, d, latestVersion)).cwd)
          : probeCwd;
        const result = await launch(d.executor.commands.preflight, probeCwd, {
          config: '', run: '', seed: 0, job: '', start: Math.floor(Date.now() / 1000),
          harness: harnessDir, version: probeVersion?.id || '', commit: probeVersion?.commit || '',
        });
        const commit = await projectCommit(d.objective.projectPath);
        const environment = result.code === 0 ? reportedEnvironment(result.stdout) : null;
        if (stopped) return;
        await retain(host.storage, key, (state) => {
          const current = state.experiments[d.objective.id];
          if (current?.exec?.run?.id !== executionId || current.executor.state !== 'probing') return;
          // The environment a cycle started now would measure on, held against old readings before they are reused.
          if (environment) current.executor.environment = { ...environment, at: Date.now() };
          if (probeVersion?.commit) { const pv = current.versions.find((v: Data) => v.id === probeVersion.id); if (pv) rememberWorktree(pv, probeVersion, probeCwd); }
          if (latestVersion?.commit) { const lv = current.versions.find((v: Data) => v.id === latestVersion.id); if (lv) rememberWorktree(lv, latestVersion, harnessDir); }
          current.executor.state = result.code === 0 ? 'passed' : 'failed';
          current.executor.probe = { at: Date.now(), error: result.code === 0 ? null : clip(result.log || `exit ${result.code}`), log: result.log.slice(-LOG_KEEP) };
          const initial = current.versions.find((v: Data) => v.snapshot);
          if (result.code === 0 && initial) { initial.commit = commit; delete initial.snapshot; }
          const pending = current.executor.pending;
          delete current.executor.pending;
          if (result.code !== 0) recordInitExecution(state, d.objective.id, 'run', executionId, 'failed', Date.now(), { reason: current.executor.probe.error });
          else if (pending) submitInitStep(state, d.objective.id, { ...pending, executor: current.executor }, Date.now());
        });
        await changed(key);
        continue;
      }
      if (!probe && startRuns(owners)) continue;
      if (!lanes.size) return;
      await new Promise<void>((resolve) => { wakeLoop = resolve; });
      wakeLoop = undefined;
    }
  }

  // One cycle uses the machine at a time: the cycle that started first runs first, whichever objective it
  // belongs to, and a later one waits for the running lanes to end. Inside the cycle, runs take free pool
  // resources in plan order; a run that does not fit holds the ones behind it.
  function startRuns(owners: Awaited<ReturnType<typeof listOwners>>): number {
    const now = Date.now();
    const candidates = owners.flatMap(([key, entry]) => Object.values((entry.value as RsiState).experiments)
      .filter((d) => d.objective.projectPath && d.objective.state === 'running')
      // A cycle the schedule started runs only inside its window.
      .flatMap((d) => d.rounds.filter((r: Data) => r.state === 'running' && (!r.scheduled || insideWindow(d.policy.schedule, now)))
        .flatMap((round: Data) => queuedRuns(round).filter((run: Data) => !owns(run.id)).map((run: Data) => ({ key, d, round, run })))))
      .sort((x, y) => x.round.start - y.round.start);
    const head = candidates[0], active = [...lanes][0];
    if (!head || active && (active.objective !== head.d.objective.id || active.cycle !== head.round.n)) return 0;
    const { d, round } = head, policy = round.plan.slotPolicy;
    // A remote job that resumes keeps the resources it was submitted with, so it is placed first.
    const pending = candidates.filter(c => c.d === d && c.round === round).sort((a, b) => Number(!!b.run.jobId) - Number(!!a.run.jobId));
    let started = 0;
    for (const queued of pending) {
      // Quick checks always share the pool; formal runs only when the frozen policy allows it.
      const shared = !!policy && (queued.run.stage === 'quick' || policy.formal === 'parallel');
      if (lanes.size && !shared) break;
      let slot: Card[] | undefined;
      if (policy) {
        const taken = new Set([...lanes].flatMap(lane => lane.slot || []).map(cardKey));
        const reserved = new Set(executionRuns(round).filter((r: Data) => r.id !== queued.run.id && r.jobId && Array.isArray(r.slot) && ['queued', 'running'].includes(r.state))
          .flatMap((r: Data) => r.slot).map(cardKey));
        if (queued.run.jobId && Array.isArray(queued.run.slot)) {
          if (queued.run.slot.some((card: Card) => taken.has(cardKey(card)))) break;
          slot = [...queued.run.slot];
        } else {
          const free = (policy.pool as Card[]).filter(card => !taken.has(cardKey(card)) && !reserved.has(cardKey(card)));
          const need = groupNeed(round.plan.groups.find((g: Data) => g.id === queued.run.group));
          if (free.length < need) break;
          slot = free.slice(0, need);
        }
      }
      startLane(queued, slot);
      started++;
    }
    return started;
  }

  function startLane(queued: Data, slot?: Card[]) {
    const lane = newLane({ objective: queued.d.objective.id, key: queued.key, cycle: queued.round.n, runId: queued.run.id, ...(slot ? { slot } : {}) });
    lanes.add(lane);
    lane.done = execute(lane, queued)
      .catch((error: unknown) => host.log('error', 'RSI run failed', { run: queued.run.id, error: String(error) }))
      .finally(() => {
        clearTimeout(lane.abortSubmitTimer);
        if (stopped && lane.remote) stoppedRemotes.push(lane.remote);
        lanes.delete(lane);
        wakeLoop?.();
      });
  }

  async function execute(w: Lane, queued: Data) {
    const { key, d, round, run } = queued;
    const launchRun = launcher(w), runCommand = (template: string, cwd: string, values: Data, limit = 0) => command(template, cwd, values, limit, w);
    const quick = run.stage === 'quick' ? round.plan.quick : undefined;
    const entryOf = (state: RsiState) => findRun(state.experiments[d.objective.id]?.rounds.find((r: Data) => r.n === round.n), run.id);
    let executor = structuredClone(d.executor), execution = run.execution;
    const group = round.plan.groups.find((g: Data) => g.id === run.group);
    const v = d.versions.find((v: Data) => v.id === group.version);
    const version = executionVersion(v, round.executionRevisions?.[v.id] ?? 0);
    const cycleDir = join(d.objective.projectPath, 'runs', d.objective.id, String(round.n));
    const directory = quick ? join(cycleDir, 'quick', group.id) : join(cycleDir, `${group.id}-s${run.seed}`);
    // A persisted async job keeps the start of the attempt that submitted it: its {start} and timeout count from there.
    const configFile = join(directory, 'config.json'), start = run.jobId ? run.start : Date.now();
    let acquired = false;
    await retain(host.storage, key, (state) => {
      acquired = false;
      const objective = state.experiments[d.objective.id], cycle = objective?.rounds.find((r: Data) => r.n === round.n);
      const current = (cycle?.state === 'running' && objective?.objective.state === 'running') ? queuedRuns(cycle).find(r => r.id === run.id) : undefined;
      if (!current) return;
      acquired = true;
      Object.assign(current, { state: 'running', start, end: null, directory, ...(w.slot ? { slot: w.slot } : {}) });
    });
    if (!acquired || stopped || w.aborting) return;
    const priorEnv = run.jobId ? (run.attempts?.slice().reverse().find((a: Data) => a.jobId === run.jobId && record(a.env))?.env || (record(run.env) ? run.env : null)) : null;
    let collectedBlocks: ReturnType<typeof parseDataBlocks> = {};
    let metrics: Data = {}, slices: Data | undefined, env: Data = { ...(priorEnv || {}), seed: run.seed, ...(w.slot ? { slot: w.slot } : {}), hardware: { os: `${platform()} ${release()}`, arch: arch(), chip: cpus()[0]?.model || 'unknown' } };
    let window: { start: number; end: number } | undefined;
    let log = '', error: string | undefined, kind = 'env', step = 'prepare', jobId = run.jobId, timedOut = false, pollLost = false, pollLostRetryable = false, collectRetryable = false, remoteEnded = false, submitted = !!jobId;
    // The foreground submit's limit: the registered timeout, else three times this objective's longest successful attempt (at least 10 minutes); none before one has succeeded.
    const succeeded = d.rounds.flatMap((r: Data) => r.runs.flatMap((x: Data) => (x.attempts || []).filter((a: Data) => !a.error).map((a: Data) => a.end - a.start)));
    let limit = quick ? quick.timeoutSec * 1000 : executor.timeout ? executor.timeout * 1000 : succeeded.length ? Math.max(600_000, 3 * Math.max(...succeeded)) : 0;
    const remaining = () => start + quick.timeoutSec * 1000 - Date.now();
    const launchStep: typeof launch = (template, cwd, values, commandLimit = 0) => {
      if (!quick) return launchRun(template, cwd, values, commandLimit);
      const ms = remaining();
      return ms <= 0
        ? Promise.resolve({ code: -1, log: 'Quick check timed out', stdout: '', timedOut: true })
        : launchRun(template, cwd, values, commandLimit ? Math.min(ms, commandLimit) : ms);
    };
    const waitForPoll = async () => {
      const interval = (executor.poll || 1) * 1000;
      await new Promise<void>(done => {
        w.releasePoll = done;
        w.pollTimer = setTimeout(done, quick ? Math.min(interval, Math.max(0, remaining())) : interval);
      });
      w.releasePoll = undefined; w.pollTimer = undefined;
    };
    let where: { cwd: string; values: Data } | undefined = run.jobId && run.execution ? { cwd: run.execution.cwd, values: { ...run.execution.values, job: run.jobId } } : undefined;
    try {
      let cwd: string, values: Data, context: Data;
      const verifyContext = async () => {
        const bytes = await readFile(context.values.config, 'utf8').catch(() => '');
        if (fingerprint(bytes) !== context.configHash) throw new EvidenceBlocked('Original submitted config is missing or changed; rescreen before adopting evidence');
        if (!quick && run.jobId && context.tracked && !run.parameters) throw new EvidenceBlocked('Original execution fingerprint is unavailable; evidence cannot be recovered');
        if (context.tracked && (await projectRevision(context.cwd) !== context.revision
          || context.usesHarness && await projectRevision(context.values.harness) !== context.harnessRevision)) {
          throw new EvidenceBlocked('Original execution checkout or measurement harness changed; evidence cannot be recovered');
        }
      };
      if (jobId) {
        const ref = run.execution?.context;
        if (!ref) throw new EvidenceBlocked('Original execution context is unavailable; evidence cannot be recovered');
        const bytes = await readFile(ref.path, 'utf8').catch(() => '');
        if (fingerprint(bytes) !== ref.hash) throw new EvidenceBlocked('Original execution context is missing or changed; evidence cannot be recovered');
        context = JSON.parse(bytes);
        executor = context.executor; limit = context.limit; cwd = context.cwd;
        values = { ...context.values, job: jobId }; where = { cwd, values };
        await verifyContext();
      } else {
        const located = await versionDirectory(host, key, d, version);
        cwd = located.cwd; const commit = located.commit;
        const target = d.versions.find((v: Data) => v.id === round.version);
        const harness = target && executionVersion(target, round.executionRevisions?.[target.id] ?? 0);
        const harnessVersion = harness?.commit ? harness : version;
        const harnessRes = harnessVersion && harnessVersion.id !== version.id
          ? await versionDirectory(host, key, d, harnessVersion)
          : { cwd, commit };
        const harnessDir = harnessRes.cwd;
        env.commit = commit;
        if (version.executionRev) env.executionRev = version.executionRev;
        env.harness = { version: harnessVersion.id, commit: harnessRes.commit || null, ...(harnessVersion.executionRev ? { revision: harnessVersion.executionRev } : {}) };
        env.hw = `${env.hardware.os} / ${env.hardware.arch} / ${env.hardware.chip}`;
        await retain(host.storage, key, (state) => {
          const current = state.experiments[d.objective.id];
          if (!current) return;
          if (version.commit) rememberWorktree(current.versions.find((v: Data) => v.id === version.id), version, cwd);
          if (harnessVersion.commit && harnessVersion.id !== version.id) rememberWorktree(current.versions.find((v: Data) => v.id === harnessVersion.id), harnessVersion, harnessDir);
          const entry = entryOf(state);
          if (entry) Object.assign(entry, { cwd, env });
        });
        // An attempt starts in an empty run directory; an earlier attempt's files are kept beside it. A persisted async job keeps writing into its own.
        if (!jobId && await exists(directory)) {
          let k = 1;
          while (await exists(`${directory}.attempt-${k}`)) k++;
          await rename(directory, `${directory}.attempt-${k}`);
          log += `上一次尝试的文件保留在 ${directory}.attempt-${k}\n`;
        }
        await mkdir(directory, { recursive: true });
        const base = typeof version.config === 'string' ? JSON.parse(await readFile(resolve(cwd, version.config), 'utf8')) : version.config;
        if (!record(base)) throw new Error('Version config must be a JSON object');
        const workloadVars = record(round.plan.workloadVars) ? round.plan.workloadVars : {};
        const cycleVars = record(round.plan.cycleVars) ? round.plan.cycleVars : {};
        const merged: Data = { ...base, ...version.vars, ...group.vars, ...quick?.vars, ...workloadVars, ...cycleVars,
          ...(w.slot && round.plan.slotPolicy ? { [round.plan.slotPolicy.key]: slotValue(w.slot) } : {}), seed: run.seed };
        if (round.plan.tier) merged.tier = round.plan.tier;
        else delete merged.tier;
        if (!quick && (round.plan.tierRule?.adoption === false || round.plan.tier === 'explore') && Array.isArray(round.plan.reservedSeeds) && round.plan.reservedSeeds.length) merged.reservedSeeds = round.plan.reservedSeeds;
        else delete merged.reservedSeeds;
        const pairedGroups = activeGroups(round).filter((g: Data) => !g.reuse && !g.appended?.unpaired);
        if (!quick && !group.appended?.unpaired && pairedGroups.length > 1 && (round.plan.order === 'balanced' || round.plan.order === 'interleaved')) {
          const pairedIds = new Set(pairedGroups.map((g: Data) => g.id));
          merged.pairedPlan = activeRuns(round).filter((r: Data) => pairedIds.has(r.group)).map((r: Data) => ({ group: r.group, seed: r.seed }));
        } else {
          delete merged.pairedPlan;
        }
        const config = JSON.stringify(merged, null, 2) + '\n';
        env.config = env.configHash = createHash('sha256').update(config).digest('hex');
        await writeFile(configFile, config);
        values = { config: configFile, run: directory, seed: run.seed, job: jobId || '', start: Math.floor(start / 1000), harness: harnessDir, version: version.id, commit: commit || '' };
        where = { cwd, values };
        await retain(host.storage, key, (state) => {
          const entry = entryOf(state);
          if (entry) {
            entry.execution = { cwd, values, cancel: executor.commands.cancel, submitted };
          }
        });
      }
      const since = jobId ? start : Date.now();
      if (!jobId) {
        // Before submitting a new job, ensure no earlier failed run still holds an unconfirmed remote jobId.
        // Lanes of one objective check orphans one at a time, each against the state its predecessor left.
        const release = await orphanTurn(d.objective.id);
        try {
          const stored = await readState(host.storage, key, { readonly: true });
          const rounds: Data[] = isState(stored?.value) ? stored.value.experiments[d.objective.id]?.rounds || [] : d.rounds;
          const orphans = rounds.flatMap((r: Data) => executionRuns(r).filter(u => u.id !== run.id && ['failed', 'cancelled'].includes(u.state) && !u.retryable && u.jobId).map((u: Data) => ({ cycle: r.n, run: u })));
          for (const orphan of orphans) {
            step = 'orphan-check';
            const oldJob = String(orphan.run.jobId);
            const oldExecution = orphan.run.execution;
            if (!oldExecution) throw new EvidenceBlocked(`Original cleanup context unavailable for ${orphan.run.id}; confirm remote cleanup before rescreening`);
            const oldValues = { ...oldExecution.values, job: oldJob, end: Math.floor(Date.now() / 1000) };
            const oldGet = oldExecution.get, oldCancel = oldExecution.cancel;
            let cleared = false;
            if (oldGet) {
              const probe = await jobCommand(oldExecution, oldGet, oldValues, launchStep);
              log = (log + probe.log).slice(-16000);
              if (stopped) return;
              if (probe.code === 0) {
                try {
                  const st = parseResult(probe.stdout);
                  if (classifyJobState(st) === 'terminal') cleared = true;
                } catch {}
              }
            }
            if (!cleared && canCancel(oldCancel, oldValues)) {
              const res = await cancelExecution(oldExecution, oldValues, launchRun);
              log = (log + res.log).slice(-16000);
              if (stopped) return;
              if (res.code === 0) cleared = true;
            }
            if (cleared) {
              await retain(host.storage, key, (state) => {
                const target = findRun(state.experiments[d.objective.id]?.rounds.find((r: Data) => r.n === orphan.cycle), orphan.run.id);
                if (target) delete target.jobId;
              });
            } else {
              throw new EvidenceBlocked(`前序失败运行 ${orphan.run.id} 的远端作业 ${oldJob} 仍未确认结束或取消，暂停提交新作业`);
            }
          }
        } finally { release(); }
        step = 'preflight';
        const preflight = await launchStep(executor.commands.preflight, cwd, values);
        log += preflight.log;
        if (preflight.code !== 0) throw new Error(`preflight exited ${preflight.code}: ${preflight.log}`);
        // reported marks these fields as measured by the executor, unlike env.hardware (the plugin's own host).
        const reported = reportedEnvironment(preflight.stdout);
        if (reported) Object.assign(env, reported, { reported: true });
        const submittedConfig = await readFile(configFile, 'utf8');
        env.config = env.configHash = createHash('sha256').update(submittedConfig).digest('hex');
        context = { cwd, values: { ...values }, executor, limit, tracked: !!d.policy.tiers,
          usesHarness: Object.values(executor.commands).some((command) => typeof command === 'string' && command.includes('{harness}')),
          configHash: fingerprint(submittedConfig),
          revision: await projectRevision(cwd),
          harnessRevision: Object.values(executor.commands).some((command) => typeof command === 'string' && command.includes('{harness}'))
            ? await projectRevision(values.harness) : null };
        // Tier evidence, A/A calibration and any later reuse of a reading compare what actually ran, so every formal run records it.
        const submittedData = JSON.parse(submittedConfig);
        const tiered = !quick && !!round.plan.tierRule && !!d.policy.tiers;
        const parameters = !quick
          ? executionParameters(version, group, round.plan, submittedData, context.revision, measurementOf(executor, context.harnessRevision)) : undefined;
        const workloadKeys: string[] = round.plan.frozen?.workloadVars ?? d.executor?.workloadVars ?? [];
        const runWorkload = !quick && workloadKeys.length
          ? Object.fromEntries(workloadKeys.filter(k => Object.hasOwn(submittedData, k)).map(k => [k, submittedData[k]])) : undefined;
        if (tiered && parameters && !group.control && group.id !== 'control') {
          const rule = round.plan.tierRule, plan = { ...round.plan, groups: [group] };
          const actual = [{ group: group.id, parameters, ...(runWorkload ? { workload: runWorkload } : {}) }];
          if (rule.promoteFrom && tierEvidence(d, plan, rule.promoteFrom, rule.promotion, actual).length < (rule.promotion?.minCycles || 1)) {
            throw new EvidenceBlocked('Actual execution config or checkout differs from qualifying lower-tier evidence; submit was not started');
          }
          if (group.confirm && d.candidate && !tierEvidence(d, plan, rule.id, undefined, actual).includes(d.candidate.cycle)) {
            throw new EvidenceBlocked('Actual execution config or checkout differs from the selected candidate; submit was not started');
          }
        }
        const contextPath = join(directory, 'execution.json'), contextBytes = JSON.stringify(context);
        await writeFile(contextPath, contextBytes);
        execution = { cwd, values: { ...values }, cancel: executor.commands.cancel, get: executor.commands.get, submitted: false,
          inputs: { cwdRevision: context.revision, configHash: context.configHash, harnessRevision: context.harnessRevision },
          context: { path: contextPath, hash: fingerprint(contextBytes) } };
        await retain(host.storage, key, (state) => {
          const entry = entryOf(state);
          if (entry) { entry.execution = execution; if (parameters) entry.parameters = parameters; if (runWorkload) entry.workload = runWorkload; }
        });
        step = 'submit';
        if (w.aborting) throw new Error('Cycle aborted');
        submitted = true;
        await retain(host.storage, key, (state) => {
          const entry = entryOf(state);
          if (entry?.execution) entry.execution.submitted = true;
        });
        if (canCancel(executor.commands.cancel, values)) w.remote = { key, objective: d.objective.id, cycle: round.n, run: run.id, cancel: executor.commands.cancel, cwd, values, execution };
        w.awaitingJobId = !!executor.commands.get;
        w.awaitingQuickJobId = !!quick && w.awaitingJobId;
        w.asyncSubmitBounded = limit > 0;
        let result;
        try { result = await launchStep(executor.commands.submit, cwd, values, limit); }
        finally { w.awaitingJobId = w.awaitingQuickJobId = false; clearTimeout(w.abortSubmitTimer); w.abortSubmitTimer = undefined; }
        log += result.log;
        if (result.timedOut) timedOut = true;
        if (stopped && (!quick || !executor.commands.get || result.code !== 0)) return;
        if (!executor.commands.get) w.remote = undefined;
        if (result.code !== 0) {
          if (isNonRetryableOutput(result.stdout) || isNonRetryableOutput(result.log)) kind = 'real';
          throw new Error(`submit exited ${result.code}: ${result.log}`);
        }
        if (executor.commands.get) {
          const output = result.stdout.trim();
          jobId = output.startsWith('{') ? parseResult(output).jobId : output;
          if (typeof jobId !== 'string' || !jobId.trim()) throw new Error('Async submit must return a jobId');
          values.job = jobId;
          await retain(host.storage, key, (state) => { const entry = entryOf(state); if (entry) { entry.jobId = jobId; entry.env = env; } });
        }
      }
      if (executor.commands.get) {
        w.remote = { key, objective: d.objective.id, cycle: round.n, run: run.id, cancel: executor.commands.cancel, cwd, values, execution };
        step = 'get';
        let pollFails = 0, pollFailSince = 0;
        const MAX_POLL_FAILS = 3;
        const pollGraceMs = quick ? 0 : pollGraceWindowMs(executor.timeout);
        for (;;) {
          if (stopped) return;
          if (w.aborting) throw new Error('Cycle aborted');
          if (w.held) throw new Error('Run window closed');
          if (w.remote?.dropped) throw new Error('Objective deleted');
          if (quick && remaining() <= 0) throw new Error('Quick check timed out');
          const polled = await jobCommand(execution, executor.commands.get, values, launchStep);
          log = (log + polled.log).slice(-16000);
          if (stopped) return;
          if (w.aborting) throw new Error('Cycle aborted');
          if (w.held) throw new Error('Run window closed');
          if (w.remote?.dropped) throw new Error('Objective deleted');
          if (polled.unconfirmed) throw new EvidenceBlocked(polled.log);
          let status: Data | null = null;
          let pollErr = polled.code !== 0 ? `get exited ${polled.code}` : '';
          if (!pollErr) {
            try {
              const parsed = parseResult(polled.stdout);
              if (classifyJobState(parsed) !== 'unknown') status = parsed;
              else pollErr = 'get returned unknown job state (expected queued/running/done/failed/cancelled)';
            } catch (e) {
              pollErr = `get returned invalid JSON (${e instanceof Error ? e.message : String(e)})`;
            }
          }
          if (pollErr) {
            pollFails++;
            if (!pollFailSince) pollFailSince = Date.now();
            const pollRetryable = isRetryableOutput(polled.stdout) || isRetryableOutput(polled.log);
            if (pollFails > MAX_POLL_FAILS && (!pollGraceMs || Date.now() - pollFailSince >= pollGraceMs)) { pollLost = true; pollLostRetryable = pollRetryable; throw new Error(`${pollErr} (${pollFails} consecutive poll failures): ${polled.log}`); }
            if (!quick && executor.timeout && Date.now() - since > executor.timeout * 1000) { timedOut = true; throw new Error(`异步任务超过 ${executor.timeout} 秒没结束`); }
            await waitForPoll();
            continue;
          }
          pollFails = 0; pollFailSince = 0;
          if (status!.state === 'done' && (status!.exitCode === undefined || status!.exitCode === 0)) { remoteEnded = true; break; }
          if (classifyJobState(status) === 'terminal') {
            remoteEnded = true;
            if (status!.retryable === false || status!.errorKind === 'real' || status!.failureKind === 'real') kind = 'real';
            throw new Error(`Remote job ${status!.state}, exit ${status!.exitCode ?? 'unknown'}: ${status!.reason || ''}`);
          }
          if (!quick && executor.timeout && Date.now() - since > executor.timeout * 1000) { timedOut = true; throw new Error(`异步任务超过 ${executor.timeout} 秒没结束`); }
          await waitForPoll();
        }
        w.remote = undefined;
      }
      if (stopped) return;
      values.end = Math.floor(Date.now() / 1000);
      step = 'collect';
      await verifyContext();
      const collect = executor.commands.collect as string;
      let raw: string;
      if (/\.json$/.test(collect) && !/\s/.test(collect)) {
        const path = collect.replace(/\{(config|run|seed|job|start|end|harness|version|commit)\}/g, (_, k) => String(values[k] ?? ''));
        raw = await readFile(resolve(cwd, path), 'utf8');
      } else {
        const collected = await launchStep(collect, cwd, values);
        log = (log + collected.log).slice(-16000);
        if (collected.code !== 0) {
          collectRetryable = isRetryableOutput(collected.stdout) || isRetryableOutput(collected.log);
          throw new Error(`collect exited ${collected.code}: ${collected.log}`);
        }
        raw = collected.stdout;
      }
      if (quick && remaining() <= 0) throw new Error('Quick check timed out');
      kind = 'real';
      const output = parseResult(raw);
      if (!record(output)) throw new Error('Collected metrics must be a JSON object');
      if (!quick) collectedBlocks = parseDataBlocks(output.dataBlocks);
      if (output.dataVersion !== undefined) env.data = output.dataVersion;
      if (!quick) window = measurementWindow(output.window);
      const roundScale = roundMetrics(d, round);
      if (!quick) slices = normalizeSlicesInput(output.slices, roundScale.slices);
      const source = record(output.metrics) ? output.metrics : output, invalid: string[] = [];
      for (const metric of roundScale.items) {
        const mapping = executor.resultMap.find((m: Data) => m.metric === metric.id);
        const value = mapping ? field(output, mapping.field) : source[metric.id];
        metrics[metric.id] = value ?? null;
        if (typeof value !== 'number' || !Number.isFinite(value)) invalid.push(metric.id);
      }
      const failure = executor.failureField && field(output, executor.failureField);
      if (failure) error = `Declared failure ${executor.failureField}: ${JSON.stringify(failure)}`;
      else if (invalid.length) error = `Non-finite or missing metrics: ${invalid.join(', ')}`;
    } catch (failure) {
      if (failure instanceof EvidenceBlocked) kind = 'evidence';
      if (quick && remaining() <= 0) timedOut = true;
      error = failure instanceof Error ? failure.message : String(failure);
    }
    if (stopped && quick) return;
    w.remote = undefined;
    if (stopped) return;
    if (w.aborting) return;
    const collectOnlyRetry = step === 'collect' && remoteEnded && collectRetryable;
    const maxRetries = quick ? 0 : collectOnlyRetry ? 3 : 1;
    const final = error && kind === 'env' && (run.retries ?? 0) >= maxRetries, cancel = run.jobId ? run.execution?.cancel : executor.commands.cancel;
    // Held at its window's end, the run waits in the queue for the next night as if it had not started; a job that is not cancelled is polled again.
    if (w.held && error && kind === 'env') {
      const cancelled = canCancel(cancel, where?.values) && (await cancelExecution(execution, where!.values, runCommand)).code === 0;
      await retain(host.storage, key, (state) => {
        const entry = entryOf(state);
        if (entry?.state !== 'running') return;
        Object.assign(entry, { state: 'queued', end: Date.now() });
        if (cancelled) delete entry.jobId;
      });
      return;
    }
    // A run that fails for good (after its retry) is analysed for its error signature by the executor's analyze command, when registered.
    let analysis: string | undefined;
    if (!quick && final && executor.commands.analyze && where) {
      where.values.end ??= Math.floor(Date.now() / 1000);
      const analysed = await launchRun(executor.commands.analyze, where.cwd, where.values);
      analysis = clip((analysed.stdout.trim() || analysed.log).trim());
    }
    // A job past its timeout, failing for good, or retrying after a foreground submit failure is cancelled so that nothing is left behind remotely.
    // Never cancel when failure occurred before submit (prepare/preflight), and never let cancel output evict the failing step's log.
    const failureLog = log;
    let cancelLog = '', cancelOk = false, cleanup: Data | undefined;
    if (submitted && (timedOut || final || kind === 'evidence' || (pollLost && !pollLostRetryable) || (error && kind === 'env' && step === 'submit')) && canCancel(cancel, where?.values)) {
      const cancelled = await cancelExecution(execution, where!.values, launchRun);
      cleanup = { status: cancelled.code === 0 ? 'cancelled' : cancelled.unconfirmed ? 'unconfirmed' : 'failed', code: cancelled.code, log: cancelled.log.slice(-LOG_KEEP), at: Date.now() };
      cancelOk = cancelled.code === 0;
      cancelLog = cancelled.log;
      if (cancelLog) log = `${log}\n[cancel]\n${cancelLog}`.slice(-16000);
    }
    // Retain jobId whenever an async remote job was neither confirmed terminated nor confirmed cancelled, or when collect hit a retryable transport error before final failure.
    const keepJob = !!(jobId && ((!remoteEnded && !cancelOk) || (!quick && step === 'collect' && !final && collectRetryable)));
    // A deleted objective's run is neither logged nor recorded: its folder is being removed.
    if (stopped || dropped.has(d.objective.id)) return;
    // The full log stays with the run; the state keeps its tail. The run's result is recorded whether or not the file can be written.
    if (await exists(directory)) await writeFile(join(directory, 'rsi.log'), log).catch((failure) => host.log('error', 'RSI could not write the full run log', { run: run.id, error: String(failure) }));
    const keptLog = cancelLog
      ? `${failureLog.slice(-(LOG_KEEP - 400))}\n[cancel]\n${cancelLog.slice(-360)}`.slice(-LOG_KEEP)
      : failureLog.slice(-LOG_KEEP);
    let retrying = false;
    await retain(host.storage, key, (state) => {
      const current = state.experiments[d.objective.id];
      if (!current) return;
      const cycle = current.rounds.find((r: Data) => r.n === round.n), entry = findRun(cycle, run.id);
      if (entry?.state !== 'running') return;
      const unconfirmed = keepJob && !remoteEnded ? `远端作业 ${jobId} 未确认结束或取消，可能仍在运行` : '';
      const end = Date.now(), failure = error ? { kind, step, raw: clip(unconfirmed ? `${unconfirmed}；${error}` : error), ...(analysis ? { analysis } : {}) } : null;
      if (quick) {
        Object.assign(entry, { end, error: failure, state: error ? 'failed' : 'done', retryable: false });
        if (cleanup) entry.cancelResult = cleanup;
        if (!keepJob) delete entry.jobId;
        if (error && kind === 'evidence' && step === 'orphan-check') {
          entry.retryable = true;
          cycle.state = 'interrupted';
          cycle.end = end;
          current.objective.state = 'paused';
          current.objective.resumeTo = 'running';
          message(state, current, end, '待确认前序远端作业清理，已暂停', failure!.raw, 'failed');
          syncObjective(state, current);
          return;
        }
        if (error) {
          const reason = timedOut ? `Quick check exceeded ${quick.timeoutSec} seconds` : failure!.raw;
          markGroupSkipped(cycle, run.group, { stage: 'quick', reason: reason.slice(0, 240), by: 'system', at: end });
        } else {
          for (const formal of cycle.runs.filter((r: Data) => r.group === run.group && r.state === 'waitingQuick')) formal.state = 'queued';
        }
        finishCycle(state, current, cycle, end);
        return;
      }
      Object.assign(entry, { end, metrics, ...(slices ? { slices } : {}), env, log: keptLog, error: failure, evidence: !error || kind === 'real' });
      delete entry.dataBlocks;
      delete entry.dataBlocksIssue;
      // A retry that reports no window must not keep the previous attempt's.
      delete entry.window;
      if (window) entry.window = window;
      if (collectedBlocks.data) {
        const size = Buffer.byteLength(JSON.stringify(collectedBlocks.data));
        const stored = cycle.runs.reduce((sum: number, current: Data) => sum
          + (current !== entry && current.dataBlocks ? Buffer.byteLength(JSON.stringify(current.dataBlocks)) : 0), 0);
        if (stored + size <= RUN_BLOCKS_BUDGET) entry.dataBlocks = collectedBlocks.data;
        else collectedBlocks.error = 'Cycle data blocks exceed the 96 KiB budget; link the full artifact instead';
      }
      if (collectedBlocks.error) entry.dataBlocksIssue = collectedBlocks.error;
      entry.attempts ||= [];
      entry.attempts.push({ start, end, env, metrics, ...(slices ? { slices } : {}), ...(window ? { window } : {}), error: failure, jobId: jobId || null });
      if (cleanup) entry.cancelResult = cleanup;
      if (!keepJob) delete entry.jobId;
      if (error && kind === 'env' && entry.retries < maxRetries) {
        retrying = true;
        entry.retries++; entry.state = 'queued';
        cycle.events.push({ at: end, kind: 'retry', text: keepJob ? (remoteEnded ? `${entry.id} 远端作业 ${jobId} 采集遇瞬时传输错误，保留原作业重试采集（第 ${entry.retries}/${maxRetries} 次）` : `${entry.id} 远端作业 ${jobId} 未确认结束或取消，保留原作业继续轮询`) : `${entry.id} 环境失败，自动重试一次；不计入结果` });
      } else {
        entry.state = error && kind !== 'real' ? 'failed' : 'done';
        entry.retryable = false;
        if (error && kind === 'env') message(state, current, end, entry.retries > 1 ? `运行失败（已重试 ${entry.retries} 次）` : '运行失败（已重试一次）', `${entry.id}${unconfirmed ? `\n${unconfirmed}` : ''}\n${clip(error)}`, 'failed');
      }
      if (kind === 'evidence' && error) {
        for (const pending of cycle.runs.filter((r: Data) => r.state === 'queued')) Object.assign(pending, { state: 'cancelled', retryable: false, evidence: false, end });
      }
      finishCycle(state, current, cycle, end);
    });
    await changed(key);
    // Give transient network/SSH hiccups a bounded recovery window before retrying long-running remote jobs.
    if (retrying && !stopped && !w.held && !w.aborting && !dropped.has(d.objective.id) && executor.timeout && executor.timeout >= 60) {
      const backoffMs = collectOnlyRetry ? Math.min(60_000, 15_000 * (run.retries + 1)) : 15_000;
      await new Promise<void>((done) => { w.releasePoll = done; w.pollTimer = setTimeout(done, backoffMs); });
      w.releasePoll = undefined; w.pollTimer = undefined;
    }
  }
  function killChild(proc: ChildProcess | undefined) {
    if (!proc?.pid || proc.exitCode !== null || proc.signalCode !== null) return;
    try { killTree(proc.pid); }
    catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      // On macOS/POSIX, signalling a process group whose leader just exited and has not yet been reaped returns EPERM (ESRCH after reaping).
      if (code !== 'ESRCH' && code !== 'EPERM') throw error;
    }
  }
  return {
    async interruptAborts(key: string) {
      const targets = [...lanes].filter(lane => lane.key === key && lane.runId && !lane.aborting);
      if (!targets.length) return;
      const stored = await readState(host.storage, key, { readonly: true });
      if (!isState(stored?.value)) return;
      for (const lane of targets) {
        if (!stored.value.experiments[lane.objective!]?.rounds.some((r: Data) => r.state === 'aborting' && findRun(r, lane.runId!))) continue;
        lane.aborting = true;
        clearTimeout(lane.pollTimer); lane.releasePoll?.();
        if (!lane.awaitingJobId) killChild(lane.child);
        else if (!lane.asyncSubmitBounded) {
          // Preserve the submit's own timeout while waiting for its acknowledgement.
          // Legacy first submits may have no timeout; give those a finite abort grace.
          const submitting = lane.child;
          lane.abortSubmitTimer = setTimeout(() => killChild(submitting), 30_000);
        }
      }
    },
    // Deleting objectives: an async job is cancelled, a running command is killed, and no further command starts for them.
    async drop(ids: string[]) {
      const affected = [...lanes].filter(lane => lane.objective && ids.includes(lane.objective));
      for (const lane of affected) {
        const remote = lane.remote;
        if (!remote) continue;
        remote.dropped = true; clearTimeout(lane.pollTimer); lane.releasePoll?.();
        if (!remote.cancel) continue;
        const cancelled = await cancelExecution(remote.execution, remote.values, command);
        if (cancelled.code !== 0) host.log('error', 'RSI remote cancellation failed for a deleted objective', { jobId: remote.values.job, error: cancelled.log });
      }
      for (const id of ids) dropped.add(id);
      for (const lane of [...affected, ...(control.objective && ids.includes(control.objective) ? [control] : [])]) {
        clearTimeout(lane.pollTimer); lane.releasePoll?.();
        killChild(lane.child);
      }
    },
    // The window of the cycle the schedule started closed: its running runs are stopped and wait, like its queued ones, for the window to open again.
    hold(ids: string[]) {
      for (const lane of lanes) {
        if (lane.held || !lane.runId || !ids.includes(lane.runId)) continue;
        lane.held = true;
        clearTimeout(lane.pollTimer); lane.releasePoll?.();
        killChild(lane.child);
      }
    },
    wake() {
      if (stopped) return;
      if (job) { again = true; wakeLoop?.(); return; }
      again = false;
      job = work().catch((error: unknown) => host.log('error', 'RSI execution failed', { error: String(error) })).finally(() => { job = undefined; if (again && !stopped) this.wake(); });
    },
    async stop() {
      stopped = true;
      for (const lane of [control, ...lanes]) {
        clearTimeout(lane.pollTimer); lane.releasePoll?.();
        // Quick submit has a bounded deadline. Give it time to return the remote ID before cleanup.
        if (!lane.awaitingQuickJobId) killChild(lane.child);
      }
      wakeLoop?.();
      await job;
      for (const active of stoppedRemotes.splice(0)) {
        if (!active.cancel) continue;
        const cancelled = await cancelExecution(active.execution, active.values, command);
        if (cancelled.code !== 0) {
          await retain(host.storage, active.key, (state) => {
            const run = findRun(state.experiments[active.objective]?.rounds.find((r: Data) => r.n === active.cycle), active.run);
            if (run) run.cancelResult = { status: cancelled.unconfirmed ? 'unconfirmed' : 'failed', code: cancelled.code, log: cancelled.log.slice(-LOG_KEEP), at: Date.now() };
          });
          host.log('error', 'RSI remote cancellation failed; job retained', { jobId: active.values.job, error: cancelled.log });
          continue;
        }
        await retain(host.storage, active.key, (state) => {
          const cycle = state.experiments[active.objective]?.rounds.find((r: Data) => r.n === active.cycle);
          if (!cycle) return;
          const run = findRun(cycle, active.run);
          if (!run) return;
          delete run.jobId;
          if (cycle.aborted) { run.cancelResult = { status: 'cancelled', code: 0, log: cancelled.log.slice(-LOG_KEEP), at: Date.now() }; return; }
          cycle.state = 'interrupted';
          Object.assign(run, { state: 'failed', retryable: true, end: Date.now(), error: { kind: 'env', step: 'cancel', raw: '插件停止，已调用 cancel；可重试。' } });
        });
      }
    },
  };
}
