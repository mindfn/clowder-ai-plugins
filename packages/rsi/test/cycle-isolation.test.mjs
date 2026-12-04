import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { seedState } from '../dist/fixtures.js';
import { act } from '../dist/actions.js';
import { appendGroups, comparison, conclude, cycleGroupReadouts, formatReadoutLines, runCycle, submitGroups, validPlan } from '../dist/cycles.js';
import { progressView } from '../dist/progress.js';
import { manualPromotionEvidence } from '../dist/promotion.js';
import { queuedRuns } from '../dist/quick.js';
import { tierEvidence } from '../dist/tiers.js';
import { statusAction, toolAction } from '../dist/tools.js';
import { RSI_MCP_TOOLS } from '../dist/mcp-server.js';
import { executionParameters, measurementOf } from '../dist/parameters.js';
import { executionVersion, versionRevisionSync } from '../dist/versions.js';

function makeGitRepo(t) {
  const dir = mkdtempSync(join(tmpdir(), 'rsi-s3-repo-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
  git('init');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'Test');
  writeFileSync(join(dir, 'app.txt'), 'v1\n');
  git('add', '.');
  git('commit', '-m', 'v1');
  const c1 = git('rev-parse', 'HEAD');
  writeFileSync(join(dir, 'app.txt'), 'v2\n');
  git('add', '.');
  git('commit', '-m', 'v2');
  const c2 = git('rev-parse', 'HEAD');
  writeFileSync(join(dir, 'app.txt'), 'v3\n');
  git('add', '.');
  git('commit', '-m', 'v3');
  const c3 = git('rev-parse', 'HEAD');
  return { dir, c1, c2, c3 };
}

function makeRealState(t) {
  const { dir: project, c1, c2, c3 } = makeGitRepo(t);
  const state = seedState();
  const base = structuredClone(state.experiments['cp-converge']);
  const id = 'obj-s3';
  state.projects.push({ id: project, name: 'rsi-s3-proj', exp: true, projectPath: project });
  state.objectives[project] = [{ id, name: 'S3 Test Objective', parent: null, state: 'running', running: null, cycle: null, prediction: null, locked: 0 }];
  state.library[project] = [];
  state.groups[project] = [];
  base.objective = {
    ...base.objective,
    id,
    name: 'S3 Test Objective',
    projectId: project,
    projectPath: project,
    thread: 'thread-s3',
    state: 'running',
    round: 0,
    currentVersion: 'v1',
    budget: { rounds: 10, used: 0 },
    stop: { target: null, maxCycles: 10 },
  };
  base.members = [
    { role: 'prepare', catId: 'cat-prep', name: '小狸', model: 'k3.1' },
    { role: 'evaluate', catId: 'cat-eval', name: '砚砚', model: 'gpt-6.2-sol' },
    { role: 'iterate', catId: 'cat-gov', name: '宪宪', model: 'claude-opus-5-5' },
  ];
  base.policy = {
    manager: { catId: 'cat-mgr', name: '墨墨', handle: '@gemini' },
    auto: [],
    schedule: { window: '不限制' },
  };
  base.plan = base.plan.map((p) => ({ ...p }));
  base.steps = Object.fromEntries(base.plan.map((p) => [p.k, { rev: 1, stale: false, redo: false }]));
  base.exec = {};
  base.prep = base.prep.map((p) => ({ ...p, state: 'confirmed', neededFrom: null }));
  base.executor = {
    mcp: 'rsi.executor',
    state: 'passed',
    commands: { preflight: 'echo ok', submit: 'echo run', collect: '{run}/metrics.json' },
    resultMap: [],
    workloadVars: ['tokens'],
    method: '闭环并发扫描',
    environment: { machine: 'A2-host', chip: '910B3', driver: '24.1', python: '3.12', at: 1000 },
  };
  base.metrics = {
    version: 'E1',
    items: [
      { id: 'qps', name: 'QPS', how: 'metrics.qps', dir: 'up', unit: 'req/s', minDelta: 10 },
      { id: 'err', name: '失败率', how: 'metrics.err', dir: 'down', guard: true, threshold: 0.01 },
    ],
  };
  base.versions = [
    { id: 'v1', parent: null, change: 'baseline', commit: c1, config: { bs: 16, tokens: 64 }, vars: {}, at: 100, current: true, status: 'confirmed' },
    { id: 'v2', parent: 'v1', change: 'opt-v2', commit: c2, config: { bs: 16, tokens: 64 }, vars: {}, at: 200, current: false, status: 'proposed' },
    { id: 'v3', parent: 'v1', change: 'opt-v3', commit: c3, config: { bs: 16, tokens: 64 }, vars: {}, at: 300, current: false, status: 'proposed' },
  ];
  base.rounds = [];
  base.upcoming = {
    groups: [
      { id: 'control', label: '当前版本对照', version: 'v1', vars: {}, control: true },
      { id: 'v2-arm', label: 'v2 候选', version: 'v2', vars: {} },
    ],
    seeds: [1, 2],
  };
  state.experiments[id] = base;
  return { state, d: base, id, project, c1, c2, c3 };
}

function finishRuns(d, round, scoreByGroup, now = 2000) {
  const measurement = measurementOf(d.executor, null);
  const env = { reported: true, machine: 'A2-host', chip: '910B3', driver: '24.1', python: '3.12' };
  for (const run of round.runs) {
    const group = round.plan.groups.find((g) => g.id === run.group);
    const ver = d.versions.find((v) => v.id === group.version);
    const submitted = { ...ver.config, ...ver.vars, ...group.vars, ...(round.plan.cycleVars || {}), seed: run.seed };
    run.state = 'done';
    run.start = now - 360_000; // 0.1 h
    run.end = now;
    run.error = null;
    run.evidence = true;
    run.env = { ...env, seed: run.seed };
    run.metrics = { qps: scoreByGroup[run.group] ?? 100, err: 0 };
    run.workload = { tokens: submitted.tokens };
    const rev = versionRevisionSync(d, ver, ver).revision;
    run.parameters = executionParameters(ver, group, round.plan, submitted, rev, measurement);
  }
}

test('S3: MCP tool schema exposes cycle-addressed rsi_task and submitGroups/appendGroups ops', () => {
  const taskTool = RSI_MCP_TOOLS.find((t) => t.name === 'rsi_task');
  assert.equal(taskTool.inputSchema.properties.cycle.type, 'integer');
  const opTool = RSI_MCP_TOOLS.find((t) => t.name === 'rsi_operate');
  assert.ok(opTool.inputSchema.properties.op.enum.includes('submitGroups'));
  assert.ok(opTool.inputSchema.properties.op.enum.includes('appendGroups'));
  assert.ok(opTool.inputSchema.properties.groups);
  assert.ok(opTool.inputSchema.properties.startSupplementary);
  assert.ok(opTool.inputSchema.properties.idempotencyKey);
});

test('S3: validPlan requires at least one executed (non-reuse) group and accepts method/reuse', () => {
  assert.equal(validPlan({
    groups: [{ id: 'ref', label: 'Ref', vars: {}, reuse: { cycle: 1, group: 'control' } }],
    seeds: [1],
  }), false);
  assert.equal(validPlan({
    groups: [
      { id: 'ref', label: 'Ref', vars: {}, reuse: { cycle: 1, group: 'control' } },
      { id: 'g2', label: 'New', vars: { bs: 32 }, method: '泊松开环' },
    ],
    seeds: [1],
  }), true);
});

test('S3: supplementary cycle starts immediately while C1 awaits evaluation; late C1 conclusion stays isolated', (t) => {
  const { state, d } = makeRealState(t);
  // Start C1 via one-call submitGroups
  const c1Res = submitGroups(state, d, {
    groups: [
      { id: 'control', label: 'v1 基线', version: 'v1', vars: {}, control: true },
      { id: 'v2-arm', label: 'v2 候选', version: 'v2', vars: {} },
    ],
    seeds: [10, 11],
  }, '墨墨（受托）', 'cat-mgr', 1000);
  assert.equal(c1Res.ok, true);
  assert.equal(c1Res.cycle, 1);
  assert.equal(c1Res.supplementary, false);

  // Finish C1 runs -> evaluating (budget.used = 1)
  const r1 = d.rounds[0];
  finishRuns(d, r1, { control: 100, 'v2-arm': 150 }, 2000);
  r1.state = 'evaluating';
  r1.end = 2000;
  d.objective.budget.used = 1;

  // Progress exposes canStartSupplementary = true while C1 is still evaluating
  const pv = progressView(d, 2100);
  assert.equal(pv.canRunCycle, false);
  assert.equal(pv.canStartSupplementary, true);
  assert.deepEqual(pv.evaluatingCycles, [1]);

  // Start supplementary C2 in one call without waiting for C1 evaluation, reusing C1's control and running a new arm!
  d.upcoming = { groups: [{ id: 'sentinel', label: 'Sentinel', version: 'v1', vars: {} }], seeds: [99] };
  const c2Res = submitGroups(state, d, {
    groups: [
      { id: 'ref-v1', label: '引用 v1', version: 'v1', vars: {}, control: true, reuse: { cycle: 1, group: 'control' } },
      { id: 'v3-arm', label: 'v3 补测', version: 'v3', vars: {} },
    ],
    seeds: [20, 21],
  }, '墨墨（受托）', 'cat-mgr', 2200);
  assert.equal(c2Res.ok, true, JSON.stringify(c2Res));
  assert.equal(c2Res.cycle, 2);
  assert.equal(c2Res.supplementary, true);
  assert.equal(c2Res.supplementaryOf, 1);
  // Reuse group MUST NOT have runs copied into C2
  const r2 = d.rounds[1];
  assert.equal(r2.runs.length, 2);
  assert.ok(r2.runs.every((r) => r.group === 'v3-arm'));
  assert.equal(r2.plan.groups[0].reuse.cycle, 1);
  assert.equal(r2.plan.groups[0].reuse.group, 'control');
  assert.equal(r2.plan.groups[0].reuse.arm, 1);

  // While C2 is running, evaluator claims C1 via cycle-addressed rsi_task and submits C1 conclusion
  const evalCtx = { catId: 'cat-eval', threadId: 'thread-s3', userId: 'u', invocationId: 'inv-c1', assertCurrent: async () => {} };
  const claimed = toolAction(state, 'rsi.task', { cycle: 1 }, evalCtx, 2300);
  assert.equal(claimed.evaluate.cycle, 1);
  assert.ok(Array.isArray(claimed.evaluate.readouts));

  const c1Conclude = toolAction(state, 'rsi.conclude', {
    cycle: 1,
    verdict: 'keep',
    findings: ['v2 在第 1 周期显著优于 v1'],
    options: [{ k: 'adopt', title: '采用 v2', why: '提升 50%' }],
  }, evalCtx, 2400);
  assert.equal(c1Conclude.ok, true, JSON.stringify(c1Conclude));
  assert.equal(c1Conclude.isolated, true);
  assert.equal(r1.state, 'done');
  assert.equal(r1.report.isolated, true);
  // C2, d.upcoming, d.candidate, d.objective.state, budget MUST BE UNTOUCHED!
  assert.equal(r2.state, 'running');
  assert.equal(d.objective.state, 'running');
  assert.equal(d.objective.budget.used, 1);
  assert.equal(d.candidate, undefined);
  assert.equal(d.upcoming.groups[0].id, 'sentinel');
  assert.equal(d.versions.find((v) => v.id === 'v2').status, 'proposed');

  // expDecide on superseded C1 is rejected with 409
  const staleDecide = act(state, { op: 'expDecide', objective: d.objective.id, n: 1, pick: 'direction', directionId: 'adopt' }, { project: d.objective.projectId }, 2500);
  assert.equal(staleDecide.status, 409);

  // C2 cross-cycle reference comparison marks crossCycleReference and NEVER makes reused comparison eligible for beatsControl
  finishRuns(d, r2, { 'v3-arm': 180 }, 3000);
  const cmp2 = comparison(d, r2);
  assert.equal(cmp2.comparable, false);
  assert.equal(cmp2.crossCycleReference, true);
  const gRef = cmp2.groups.find((g) => g.group === 'ref-v1');
  const gV3 = cmp2.groups.find((g) => g.group === 'v3-arm');
  assert.equal(gRef.mean, 100);
  assert.equal(gRef.eligible, false);
  assert.equal(gRef.beatsControl, false);
  assert.equal(gV3.mean, 180);
  assert.equal(gV3.delta, 80);
  assert.equal(gV3.eligible, false);
  assert.equal(gV3.beatsControl, false);
  assert.equal(gV3.crossCycleReference, true);

  // Shared readout projection formats reused provenance & measured readout identically
  const readouts = cycleGroupReadouts(d, r2);
  assert.match(readouts[0].line, /引用自 第 1 周期 · 实验 1/);
  assert.match(readouts[1].line, /180/);
  assert.equal(formatReadoutLines(readouts).split('\n').length, 2);
});

test('S3: appendGroups enforces idempotency, frozen slotPolicy, paired-order exclusion, and cycle-finished handoff', (t) => {
  const { state, d } = makeRealState(t);
  d.policy.slots = { key: 'card', pool: [0, 1], formal: 'serial', machine: 'A2-host' };
  const c1 = submitGroups(state, d, {
    groups: [
      { id: 'control', label: 'v1 对照', version: 'v1', vars: {}, control: true },
      { id: 'v2-arm', label: 'v2 候选', version: 'v2', vars: {} },
    ],
    seeds: [1, 2],
    order: 'balanced',
    quick: { vars: { quick: 1 }, timeoutSec: 60 },
  }, '墨墨（受托）', 'cat-mgr', 1000);
  assert.equal(c1.ok, true);
  const r1 = d.rounds[0];

  // Shrink d.policy.slots after C1 started; appendGroups MUST validate against C1's frozen 2-card pool!
  d.policy.slots = { key: 'card', pool: [0], formal: 'serial', machine: 'A2-host' };
  const tooWide = appendGroups(state, d, {
    n: 1,
    groups: [{ id: 'wide', label: 'Need 3 cards', version: 'v3', vars: {}, slots: 3 }],
  }, '墨墨（受托）', 'cat-mgr', 1050);
  assert.equal(tooWide.status, 409);

  // Valid append on balanced cycle: tagged unpaired, queued after paired schedule, idempotent on duplicate
  const ap1 = appendGroups(state, d, {
    n: 1,
    idempotencyKey: 'ap-k1',
    groups: [{ id: 'extra', label: '追加 v3', version: 'v3', vars: {}, slots: 2 }],
  }, '墨墨（受托）', 'cat-mgr', 1100);
  assert.equal(ap1.ok, true, JSON.stringify(ap1));
  assert.equal(ap1.appended, true);
  assert.equal(ap1.unpaired, true);
  assert.equal(ap1.note, '追加，未与已跑组时间配对');
  assert.equal(ap1.runsAdded, 2);
  assert.equal(r1.runs.length, 6);
  assert.deepEqual(r1.runs.slice(4).map((r) => r.group), ['extra', 'extra']);

  // Duplicate with same idempotencyKey -> idempotent, 0 runs added
  const apDup1 = appendGroups(state, d, {
    n: 1,
    idempotencyKey: 'ap-k1',
    groups: [{ id: 'extra', label: '追加 v3', version: 'v3', vars: {}, slots: 2 }],
  }, '墨墨（受托）', 'cat-mgr', 1105);
  assert.equal(apDup1.ok, true);
  assert.equal(apDup1.idempotent, true);
  assert.equal(apDup1.runsAdded, 0);
  assert.equal(r1.runs.length, 6);

  // Duplicate without idempotencyKey -> still idempotent, 0 runs added
  const apDup2 = appendGroups(state, d, {
    n: 1,
    groups: [{ id: 'extra', label: '追加 v3', version: 'v3', vars: {}, slots: 2 }],
  }, '墨墨（受托）', 'cat-mgr', 1106);
  assert.equal(apDup2.ok, true);
  assert.equal(apDup2.idempotent, true);
  assert.equal(apDup2.runsAdded, 0);
  assert.equal(r1.runs.length, 6);

  // Different payload with reused idempotencyKey -> 409
  const apConflict = appendGroups(state, d, {
    n: 1,
    idempotencyKey: 'ap-k1',
    groups: [{ id: 'extra2', label: '不同组', version: 'v3', vars: { bs: 32 } }],
  }, '墨墨（受托）', 'cat-mgr', 1107);
  assert.equal(apConflict.status, 409);

  // In balanced order, initial quick -> initial formal -> appended quick -> appended formal!
  assert.deepEqual(queuedRuns(r1).map((r) => r.id), ['obj-s3-1-quick:control', 'obj-s3-1-quick:v2-arm']);
  r1.quick.control.state = 'done';
  r1.quick['v2-arm'].state = 'done';
  for (const run of r1.runs.slice(0, 4)) run.state = 'queued';
  // Initial formal runs MUST come before appended quick check!
  assert.deepEqual(queuedRuns(r1).map((r) => r.group), ['control', 'v2-arm', 'v2-arm', 'control']);
  for (const run of r1.runs.slice(0, 4)) run.state = 'done';
  // Now appended quick runs
  assert.deepEqual(queuedRuns(r1).map((r) => r.id), ['obj-s3-1-quick:extra']);
  r1.quick.extra.state = 'done';
  for (const run of r1.runs.slice(4)) run.state = 'queued';
  assert.deepEqual(queuedRuns(r1).map((r) => r.group), ['extra', 'extra']);

  // Unpaired appended group gets absolute reading but is EXCLUDED from paired comparison, candidate, tierEvidence, and manualPromotionEvidence
  finishRuns(d, r1, { control: 100, 'v2-arm': 110, extra: 250 }, 2000);
  const cmp = comparison(d, r1);
  const gExtra = cmp.groups.find((g) => g.group === 'extra');
  assert.equal(gExtra.mean, 250);
  assert.equal(gExtra.unpaired, true);
  assert.equal(gExtra.eligible, false);
  assert.equal(gExtra.beatsControl, false);

  r1.state = 'evaluating';
  const evalRes = conclude(state, d, {
    cycle: 1,
    verdict: 'keep',
    findings: ['extra 绝对读数高但未时间配对；v2 略优'],
    options: [{ k: 'o1', title: '继续', why: '观察' }],
  }, 2100);
  assert.equal(evalRes.ok, true);
  // Candidate must be v2-arm (NOT extra!)
  assert.equal(d.candidate.id, 'v2-arm');
  // Manual promotion of unpaired extra must be rejected!
  assert.equal(manualPromotionEvidence(d, 'v3', 1, 'extra'), null);

  // Appending to finished cycle returns '本周期已跑完' (409) without startSupplementary
  const afterDone = appendGroups(state, d, {
    n: 1,
    groups: [{ id: 'late', label: '迟到组', version: 'v3', vars: {} }],
  }, '墨墨（受托）', 'cat-mgr', 2200);
  assert.equal(afterDone.status, 409);
  assert.equal(afterDone.code, 'CYCLE_FINISHED');
  assert.equal(afterDone.error, '本周期已跑完');

  // With startSupplementary: true, same call starts supplementary C2!
  const handoff = appendGroups(state, d, {
    n: 1,
    startSupplementary: true,
    groups: [{ id: 'late', label: '迟到转补充', version: 'v3', vars: {} }],
  }, '墨墨（受托）', 'cat-mgr', 2250);
  assert.equal(handoff.ok, true, JSON.stringify(handoff));
  assert.equal(handoff.appended, false);
  assert.equal(handoff.previousCycleFinished, true);
  assert.equal(handoff.cycle, 2);
  assert.equal(d.rounds[1].supplementary, true);
});

test('S3: adopting an old cycle proposed version requires re-checking against currentVersion, and maxCycles budget caps supplementary cycles', (t) => {
  const { state, d } = makeRealState(t);
  d.objective.stop.maxCycles = 2;
  d.objective.budget.rounds = 2;

  const c1 = submitGroups(state, d, {
    groups: [
      { id: 'control', label: 'v1 对照', version: 'v1', vars: {}, control: true },
      { id: 'v2-arm', label: 'v2', version: 'v2', vars: {} },
    ],
    seeds: [1, 2],
  }, '墨墨', 'cat-mgr', 1000);
  assert.equal(c1.ok, true);
  const r1 = d.rounds[0];
  finishRuns(d, r1, { control: 100, 'v2-arm': 150 }, 1500);
  r1.state = 'evaluating';
  d.objective.budget.used = 1;
  conclude(state, d, { cycle: 1, verdict: 'keep', findings: ['v2 beats v1'], options: [{ k: 'o', title: 't', why: 'w' }] }, 1600);
  // While currentVersion is still v1, manualPromotionEvidence for v2 from C1 passes
  assert.ok(manualPromotionEvidence(d, 'v2', 1, 'v2-arm'));
  // Once currentVersion advances to v3, C1's v2 (measured against v1) can no longer be manually adopted without re-checking against v3!
  d.versions.find((v) => v.id === 'v3').status = 'confirmed';
  d.versions.find((v) => v.id === 'v3').current = true;
  d.versions.find((v) => v.id === 'v1').current = false;
  d.objective.currentVersion = 'v3';
  assert.equal(manualPromotionEvidence(d, 'v2', 1, 'v2-arm'), null);

  // Max cycles budget gate: once budget.used >= maxCycles, supplementary submitGroups is blocked!
  d.objective.budget.used = 2;
  const overBudget = submitGroups(state, d, {
    groups: [{ id: 'g-over', label: 'Over budget', version: 'v3', vars: {} }],
  }, '墨墨', 'cat-mgr', 2000);
  assert.equal(overBudget.status, 409);
  assert.match(overBudget.error, /预算上限|最多 2 个周期/);
});

test('S3: submitGroups inherits existing arm by number and rejects incompatible reuse with reuseIssue reason', (t) => {
  const { state, d } = makeRealState(t);
  const c1 = submitGroups(state, d, {
    groups: [
      { id: 'control', label: 'v1 基线', version: 'v1', vars: {}, control: true },
      { id: 'bs32', label: 'v1 · bs=32', version: 'v1', vars: { bs: 32 } },
    ],
    seeds: [1],
  }, '墨墨', 'cat-mgr', 1000);
  assert.equal(c1.ok, true);
  const r1 = d.rounds[0];
  finishRuns(d, r1, { control: 100, bs32: 140 }, 1500);
  r1.state = 'evaluating';
  d.objective.budget.used = 1;

  // Inherit arm 2 (v1 · bs=32) by arm number without retyping vars/version
  const c2 = submitGroups(state, d, {
    groups: [
      { id: 'rerun-arm2', arm: 2 },
    ],
    seeds: [2],
  }, '墨墨', 'cat-mgr', 1600);
  assert.equal(c2.ok, true, JSON.stringify(c2));
  const r2 = d.rounds[1];
  assert.equal(r2.plan.groups[0].version, 'v1');
  assert.deepEqual(r2.plan.groups[0].vars, { bs: 32 });
  assert.equal(r2.plan.frozen.arms['rerun-arm2'], 2);

  // Finish C2 then test incompatible reuse (different environment machine)
  r2.state = 'done';
  d.executor.environment = { ...d.executor.environment, machine: 'A5-other' };
  const badReuse = submitGroups(state, d, {
    groups: [
      { id: 'ref-bad', label: 'Ref C1', version: 'v1', vars: {}, reuse: { cycle: 1, group: 'control' } },
      { id: 'g-new', label: 'New', version: 'v1', vars: { bs: 64 } },
    ],
    seeds: [3],
  }, '墨墨', 'cat-mgr', 1800);
  assert.equal(badReuse.status, 409);
  assert.match(badReuse.error, /运行环境不同/);

  // Status surfaces readouts and supplementary metadata
  const st = statusAction(state, { objectiveId: d.objective.id, cycle: 2 }, { catId: 'cat-mgr', threadId: 'thread-s3', userId: 'u', invocationId: 'i', assertCurrent: async () => {} });
  assert.equal(st.round.supplementary, true);
  assert.equal(st.round.supplementaryOf, 1);
  assert.ok(Array.isArray(st.round.readouts));
});

test('S3: tierEvidence excludes appended unpaired groups in paired-order cycles', (t) => {
  const { state, d } = makeRealState(t);
  d.policy.tiers = [
    { id: 'screen', label: '初筛', requireControl: true, seedPolicy: 'fresh', requireCycleVars: false },
    { id: 'full', label: '确认', requireControl: true, seedPolicy: 'fresh', requireCycleVars: false, promoteFrom: 'screen', promotion: { verdicts: ['keep'], minCycles: 1 } },
  ];
  d.hypotheses = [{ id: 'h1', title: 'H1', summary: 'S', source: { kind: 'manual' } }];
  const c1 = submitGroups(state, d, {
    tier: 'screen',
    order: 'interleaved',
    hypothesisIds: ['h1'],
    groups: [
      { id: 'control', label: 'v1', version: 'v1', vars: {}, control: true },
      { id: 'v2-arm', label: 'v2', version: 'v2', vars: {} },
    ],
    seeds: [1, 2],
  }, '墨墨', 'cat-mgr', 1000);
  assert.equal(c1.ok, true);
  const ap = appendGroups(state, d, {
    n: 1,
    groups: [{ id: 'extra-v3', label: '追加 v3', version: 'v3', vars: {} }],
  }, '墨墨', 'cat-mgr', 1050);
  assert.equal(ap.ok, true);
  const r1 = d.rounds[0];
  finishRuns(d, r1, { control: 100, 'v2-arm': 150, 'extra-v3': 300 }, 1500);
  r1.state = 'evaluating';
  conclude(state, d, { cycle: 1, verdict: 'keep', findings: ['ok'], options: [{ k: 'k1', title: 't', why: 'w' }] }, 1600);
  // Paired v2-arm qualifies for full tier; unpaired extra-v3 MUST NOT qualify!
  assert.deepEqual(tierEvidence(d, { tier: 'full', hypothesisIds: ['h1'], groups: [{ id: 'v2-arm', version: 'v2', vars: {} }] }, 'screen', { verdicts: ['keep'], minCycles: 1 }), [1]);
  assert.deepEqual(tierEvidence(d, { tier: 'full', hypothesisIds: ['h1'], groups: [{ id: 'extra-v3', version: 'v3', vars: {} }] }, 'screen', { verdicts: ['keep'], minCycles: 1 }), []);
});

test('S3: submitGroups blocks forged control version/vars and idempotencyKey payload drift; appendGroups blocks paused objective', (t) => {
  const { state, d } = makeRealState(t);
  d.versions[0].vars = { bs: 16 };
  // Forged control version -> 400
  const badVer = submitGroups(state, d, {
    groups: [
      { id: 'control', label: 'Fake', version: 'v2', vars: { bs: 16 }, control: true },
      { id: 'v3-arm', label: 'v3', version: 'v3', vars: {} },
    ],
    seeds: [1],
  }, '墨墨', 'cat-mgr', 1000);
  assert.equal(badVer.status, 400);
  assert.match(badVer.error, /当前默认版本/);

  // Forged control vars -> 400
  const badVars = submitGroups(state, d, {
    groups: [
      { id: 'control', label: 'Fake', version: 'v1', vars: { bs: 999 }, control: true },
      { id: 'v3-arm', label: 'v3', version: 'v3', vars: {} },
    ],
    seeds: [1],
  }, '墨墨', 'cat-mgr', 1001);
  assert.equal(badVars.status, 400);
  assert.match(badVars.error, /默认变量一致|一致/);

  // Valid submit with idempotencyKey
  const ok = submitGroups(state, d, {
    idempotencyKey: 'sub-k1',
    groups: [{ id: 'v2-arm', label: 'v2', version: 'v2', vars: {} }],
    seeds: [1],
  }, '墨墨', 'cat-mgr', 1002);
  assert.equal(ok.ok, true);

  // Same idempotencyKey with different seeds -> 409 conflict
  const drift = submitGroups(state, d, {
    idempotencyKey: 'sub-k1',
    groups: [{ id: 'v2-arm', label: 'v2', version: 'v2', vars: {} }],
    seeds: [99],
  }, '墨墨', 'cat-mgr', 1003);
  assert.equal(drift.status, 409);

  // Paused objective rejects appendGroups
  d.objective.state = 'paused';
  const pausedAp = appendGroups(state, d, {
    n: 1,
    groups: [{ id: 'extra', label: 'Extra', version: 'v3', vars: {} }],
  }, '墨墨', 'cat-mgr', 1004);
  assert.equal(pausedAp.status, 409);
  assert.match(pausedAp.error, /paused/);
});

test('S3 review: late standalone/direction rsi_version for C1 does not overwrite C2 d.upcoming', (t) => {
  const { state, d, c3 } = makeRealState(t);
  const c1 = submitGroups(state, d, {
    groups: [
      { id: 'control', label: 'v1', version: 'v1', vars: {}, control: true },
      { id: 'v2-arm', label: 'v2', version: 'v2', vars: {} },
    ],
    seeds: [1],
  }, '墨墨', 'cat-mgr', 1000);
  assert.equal(c1.ok, true);
  finishRuns(d, d.rounds[0], { control: 100, 'v2-arm': 102 }, 1100);
  d.rounds[0].state = 'evaluating';
  conclude(state, d, { cycle: 1, verdict: 'keep', findings: ['c1'], options: [{ k: 'k1', title: 't', why: 'w' }] }, 1200);

  // C1 opens a standalone versionRequest before C2 starts.
  d.versionRequest = {
    cycle: 1,
    since: 1210,
    title: 'standalone from C1',
    baseVersion: 'v1',
    standalone: { by: 'mgr', note: 'n', at: 1210 },
  };

  // Supplementary C2 starts, finishes, and concludes with its own clean d.upcoming.
  const c2 = submitGroups(state, d, {
    groups: [
      { id: 'control', label: 'v1', version: 'v1', vars: {}, control: true },
      { id: 'v3-arm', label: 'v3', version: 'v3', vars: {} },
    ],
    seeds: [2],
  }, '墨墨', 'cat-mgr', 1300);
  assert.equal(c2.ok, true);
  finishRuns(d, d.rounds[1], { control: 100, 'v3-arm': 105 }, 1400);
  d.rounds[1].state = 'evaluating';
  conclude(state, d, { cycle: 2, verdict: 'keep', findings: ['c2'], options: [{ k: 'k2', title: 't2', why: 'w2' }] }, 1500);
  const upcomingBefore = structuredClone(d.upcoming);
  assert.equal(upcomingBefore.requiresExplicitPlan, 'explicitSeeds');

  // Late C1 standalone rsi.version registers v4 and clears versionRequest WITHOUT rewriting C2's d.upcoming!
  const iterCat = d.members.find((m) => m.role === 'iterate').catId;
  const ctx = { catId: iterCat, threadId: d.objective.thread, userId: 'u1', invocationId: 'inv-ver-1' };
  const task = toolAction(state, 'rsi.task', {}, ctx, 1550);
  assert.equal(task.version?.cycle, 1);
  const ver = toolAction(state, 'rsi.version', { change: 'late standalone', commit: c3, config: { lr: 1e-4 } }, ctx, 1560);
  assert.equal(ver.ok, true);
  assert.equal(ver.isolated, true);
  assert.equal(d.versionRequest, undefined);
  assert.deepEqual(d.upcoming, upcomingBefore);

  // Also verify late C1 non-standalone direction rsi.version does not touch C2's d.upcoming!
  d.versionRequest = {
    cycle: 1,
    since: 1570,
    title: 'late direction from C1',
    baseVersion: 'v1',
    decision: { pick: 'direction', directionId: 'k1' },
  };
  const ctx2 = { catId: iterCat, threadId: d.objective.thread, userId: 'u1', invocationId: 'inv-ver-2' };
  toolAction(state, 'rsi.task', {}, ctx2, 1580);
  const ver2 = toolAction(state, 'rsi.version', { change: 'late direction', commit: c3, config: { lr: 2e-4 } }, ctx2, 1590);
  assert.equal(ver2.ok, true);
  assert.equal(ver2.isolated, true);
  assert.equal(d.versionRequest, undefined);
  assert.deepEqual(d.upcoming, upcomingBefore);
});

test('S3 review: unpaired appended group omits paired delta in comparison', (t) => {
  const { state, d } = makeRealState(t);
  const c1 = submitGroups(state, d, {
    order: 'interleaved',
    groups: [
      { id: 'control', label: 'v1', version: 'v1', vars: {}, control: true },
      { id: 'v2-arm', label: 'v2', version: 'v2', vars: {} },
    ],
    seeds: [1],
  }, '墨墨', 'cat-mgr', 1000);
  assert.equal(c1.ok, true);
  const ap = appendGroups(state, d, {
    n: 1,
    groups: [{ id: 'late', label: 'Late', version: 'v3', vars: {} }],
  }, '墨墨', 'cat-mgr', 1050);
  assert.equal(ap.ok, true);
  assert.equal(ap.unpaired, true);
  finishRuns(d, d.rounds[0], { control: 100, 'v2-arm': 105, late: 130 }, 1100);
  const cmp = comparison(d, d.rounds[0]);
  const pairedCmp = cmp.groups.find((g) => g.group === 'v2-arm');
  const lateCmp = cmp.groups.find((g) => g.group === 'late');
  assert.equal(pairedCmp.delta, 5);
  assert.equal(lateCmp.mean, 130);
  assert.equal(lateCmp.unpaired, true);
  assert.equal(lateCmp.delta, null);
  assert.equal(lateCmp.eligible, false);
  assert.equal(lateCmp.beatsControl, false);
});

test('S3 review: carried-over d.upcoming strips appended marker so next cycle runs time-paired', (t) => {
  const { state, d } = makeRealState(t);
  const c1 = submitGroups(state, d, {
    order: 'interleaved',
    groups: [
      { id: 'control', label: 'v1', version: 'v1', vars: {}, control: true },
    ],
    seedCount: 1,
  }, '墨墨', 'cat-mgr', 1000);
  assert.equal(c1.ok, true);
  const ap = appendGroups(state, d, {
    n: 1,
    groups: [{ id: 'late', label: 'Late', version: 'v3', vars: {} }],
  }, '墨墨', 'cat-mgr', 1050);
  assert.equal(ap.ok, true);
  finishRuns(d, d.rounds[0], { control: 100, late: 130 }, 1100);
  d.rounds[0].state = 'evaluating';
  const c1Conclude = conclude(state, d, { cycle: 1, verdict: 'tune', findings: ['c1'], options: [{ k: 'k1', title: 't', why: 'w' }] }, 1200);
  assert.equal(c1Conclude.ok, true, JSON.stringify(c1Conclude));

  // d.upcoming must not retain appended metadata from C1.
  assert.equal(d.upcoming.groups.find((g) => g.id === 'late')?.appended, undefined);

  // Starting C2 via carried-over plan makes 'late' a normal paired arm!
  d.rounds[0].decision = { pick: 'same', by: 'mgr', at: 1210 };
  d.objective.state = 'running';
  const r2Start = runCycle(state, d, 1300, 'mgr');
  assert.equal(r2Start.ok, true, JSON.stringify(r2Start));
  const r2 = d.rounds[1];
  assert.equal(r2.plan.groups.find((g) => g.id === 'late')?.appended, undefined);
  finishRuns(d, r2, { control: 100, late: 130 }, 1400);
  const cmp2 = comparison(d, r2);
  const late2 = cmp2.groups.find((g) => g.group === 'late');
  assert.equal(late2.unpaired, undefined);
  assert.equal(late2.delta, 30);
  assert.equal(late2.eligible, true);
  assert.equal(late2.beatsControl, true);
});

test('S3 review: failing guardrail on unpaired appended group does not veto valid paired tierEvidence or manualPromotionEvidence', (t) => {
  const { state, d } = makeRealState(t);
  d.hypotheses = [{ id: 'h1', title: '假设 1', kind: 'design', status: 'active', at: 500 }];
  d.policy.tiers = [
    { id: 'screen', label: '筛选', requireControl: true, seedPolicy: 'fresh', requireCycleVars: false },
    { id: 'full', label: '全量', requireControl: true, seedPolicy: 'fresh', requireCycleVars: false, promoteFrom: 'screen', promotion: { verdicts: ['keep'], minCycles: 1 } },
  ];
  const c1 = submitGroups(state, d, {
    tier: 'screen',
    order: 'interleaved',
    hypothesisIds: ['h1'],
    groups: [
      { id: 'control', label: 'v1', version: 'v1', vars: {}, control: true },
      { id: 'v2-arm', label: 'v2', version: 'v2', vars: {} },
    ],
    seeds: [1],
  }, '墨墨', 'cat-mgr', 1000);
  assert.equal(c1.ok, true);
  const ap = appendGroups(state, d, {
    n: 1,
    groups: [{ id: 'late', label: 'Late', version: 'v3', vars: {} }],
  }, '墨墨', 'cat-mgr', 1050);
  assert.equal(ap.ok, true);
  const r1 = d.rounds[0];
  finishRuns(d, r1, { control: 100, 'v2-arm': 130, late: 150 }, 1100);
  for (const run of r1.runs) {
    // err guard threshold is 0.01 (down): paired runs pass (0.005), unpaired appended run fails (0.5)!
    run.metrics.err = run.group === 'late' ? 0.5 : 0.005;
  }
  r1.state = 'evaluating';
  conclude(state, d, { cycle: 1, verdict: 'keep', findings: ['ok'], options: [{ k: 'k1', title: 't', why: 'w' }] }, 1200);

  // Paired v2-arm passes guardrails and MUST qualify for both tierEvidence and manualPromotionEvidence!
  assert.deepEqual(tierEvidence(d, { tier: 'full', hypothesisIds: ['h1'], groups: [{ id: 'v2-arm', version: 'v2', vars: {} }] }, 'screen', { verdicts: ['keep'], minCycles: 1 }), [1]);
  const promoV2 = manualPromotionEvidence(d, 'v2');
  assert.equal(promoV2?.source?.cycle, 1);
  assert.equal(promoV2?.source?.group, 'v2-arm');
  // Unpaired late group still has no evidence.
  assert.deepEqual(tierEvidence(d, { tier: 'full', hypothesisIds: ['h1'], groups: [{ id: 'late', version: 'v3', vars: {} }] }, 'screen', { verdicts: ['keep'], minCycles: 1 }), []);
  assert.equal(manualPromotionEvidence(d, 'v3'), null);
});

test('S3 review: reselecting arm by number preserves original effective vars after version.vars mutates and fails closed on un-reconstructable drift', (t) => {
  const { state, d, c3 } = makeRealState(t);
  const v2 = d.versions.find((v) => v.id === 'v2');
  v2.vars = { bs: 32 };
  const c1 = submitGroups(state, d, {
    groups: [
      { id: 'control', label: 'v1', version: 'v1', vars: {}, control: true },
      { id: 'g1', label: 'v2-bs32', version: 'v2', vars: {} },
    ],
    seeds: [1],
  }, '墨墨', 'cat-mgr', 1000);
  assert.equal(c1.ok, true);
  const armNo = c1.arms.g1;
  finishRuns(d, d.rounds[0], { control: 100, g1: 110 }, 1100);
  d.rounds[0].state = 'evaluating';

  // Mutate v2.vars bs from 32 -> 64; reselecting armNo must still reconstruct bs: 32 and keep the same arm number!
  v2.vars = { bs: 64 };
  const c2 = submitGroups(state, d, {
    groups: [
      { id: 'control', label: 'v1', version: 'v1', vars: {}, control: true },
      { id: 'g1', arm: armNo },
    ],
    seeds: [2],
  }, '墨墨', 'cat-mgr', 1200);
  assert.equal(c2.ok, true);
  assert.equal(c2.arms.g1, armNo);
  assert.equal(d.rounds[1].plan.groups.find((g) => g.id === 'g1').vars.bs, 32);
  assert.equal(d.rounds[1].plan.groups.find((g) => g.id === 'g1')._armRef, undefined);
  finishRuns(d, d.rounds[1], { control: 100, g1: 111 }, 1300);
  d.rounds[1].state = 'evaluating';

  // If v2.vars adds an extra un-overridable key or commit changes, exact arm reselection MUST fail closed with 409!
  v2.vars = { bs: 64, extraFlag: true };
  const driftedVar = submitGroups(state, d, {
    groups: [
      { id: 'control', label: 'v1', version: 'v1', vars: {}, control: true },
      { id: 'g1', arm: armNo },
    ],
    seeds: [3],
  }, '墨墨', 'cat-mgr', 1400);
  assert.equal(driftedVar.status, 409);
  assert.match(driftedVar.error, /无法按实验/);

  // Reset vars but mutate commit -> also fails closed with 409.
  v2.vars = { bs: 64 };
  v2.commit = c3;
  const driftedCommit = submitGroups(state, d, {
    groups: [
      { id: 'control', label: 'v1', version: 'v1', vars: {}, control: true },
      { id: 'g1', arm: armNo },
    ],
    seeds: [3],
  }, '墨墨', 'cat-mgr', 1410);
  assert.equal(driftedCommit.status, 409);
  assert.match(driftedCommit.error, /无法按实验/);
});

test('S3 review: submitGroups idempotencyKey rejects payload drift in comparison/scenario/options', (t) => {
  const { state, d } = makeRealState(t);
  const c1 = submitGroups(state, d, {
    idempotencyKey: 'same-key',
    comparison: { dataset: '64 token' },
    scenario: 'short',
    groups: [{ id: 'g1', label: 'v2', version: 'v2', vars: {} }],
    seeds: [1],
  }, '墨墨', 'cat-mgr', 1000);
  assert.equal(c1.ok, true);

  const c2 = submitGroups(state, d, {
    idempotencyKey: 'same-key',
    comparison: { dataset: '2048 token' },
    scenario: 'long',
    groups: [{ id: 'g1', label: 'v2', version: 'v2', vars: {} }],
    seeds: [1],
  }, '墨墨', 'cat-mgr', 1100);
  assert.equal(c2.status, 409);
  assert.match(c2.error, /different payload/);

  // Identical payload returns idempotent hit.
  const c1Retry = submitGroups(state, d, {
    idempotencyKey: 'same-key',
    comparison: { dataset: '64 token' },
    scenario: 'short',
    groups: [{ id: 'g1', label: 'v2', version: 'v2', vars: {} }],
    seeds: [1],
  }, '墨墨', 'cat-mgr', 1150);
  assert.equal(c1Retry.ok, true);
  assert.equal(c1Retry.idempotent, true);
  assert.equal(c1Retry.cycle, 1);
});

test('S3 review r2: appendGroups preserves start-time frozen executionRevisions (including default rev 0 and legacy running cycles)', (t) => {
  const { state, d, c1, c3 } = makeRealState(t);
  // C1 runs and finishes on v1 (rev 0).
  const r1Res = submitGroups(state, d, {
    groups: [
      { id: 'control', label: 'v1', version: 'v1', vars: {}, control: true },
      { id: 'v2-arm', label: 'v2', version: 'v2', vars: {} },
    ],
    seeds: [1],
  }, '墨墨', 'cat-mgr', 1000);
  assert.equal(r1Res.ok, true);
  finishRuns(d, d.rounds[0], { control: 100, 'v2-arm': 105 }, 1100);
  d.rounds[0].state = 'evaluating';

  // C2 starts while v1 still has NO revisions (frozen at rev 0).
  const r2Res = submitGroups(state, d, {
    groups: [
      { id: 'control', label: 'v1', version: 'v1', vars: {}, control: true },
      { id: 'v2-arm', label: 'v2', version: 'v2', vars: {} },
    ],
    seeds: [2, 3],
  }, '墨墨', 'cat-mgr', 1200);
  assert.equal(r2Res.ok, true);
  const r2 = d.rounds[1];
  assert.equal(r2.executionRevisions.v1, undefined);
  assert.equal(r2.frozenExecutionRevisions.v1, 0);

  // While C2 is running, C1 registers execution revision v1 r1 pointing to commit c3!
  const v1 = d.versions.find((v) => v.id === 'v1');
  v1.revisions = [{ rev: 1, commit: c3, change: 'late repair on C1', cycle: 1, by: 'cat-gov', at: 1250, kind: 'execution' }];

  // 1) Appending a v1 group to C2 must NOT backfill executionRevisions.v1 = 1!
  const ap1 = appendGroups(state, d, {
    n: 2,
    groups: [{ id: 'extra-v1', label: 'Extra v1', version: 'v1', vars: { bs: 32 } }],
  }, '墨墨', 'cat-mgr', 1300);
  assert.equal(ap1.ok, true);
  assert.equal(r2.executionRevisions.v1, undefined);
  assert.equal(executionVersion(v1, r2.executionRevisions?.v1 ?? 0).commit, c1);

  // 2) Legacy already-running cycle (without frozenExecutionRevisions) must also preserve rev 0 for v1!
  delete r2.frozenExecutionRevisions;
  const ap2 = appendGroups(state, d, {
    n: 2,
    groups: [{ id: 'extra-v1-legacy', label: 'Extra v1 Legacy', version: 'v1', vars: { bs: 64 } }],
  }, '墨墨', 'cat-mgr', 1350);
  assert.equal(ap2.ok, true);
  assert.equal(r2.executionRevisions.v1, undefined);
  assert.equal(executionVersion(v1, r2.executionRevisions?.v1 ?? 0).commit, c1);
});

test('S3 review r2: idempotencyKey detects confirm drift and accepts verbatim replay after currentVersion changes', (t) => {
  const { state, d } = makeRealState(t);
  // 1) Submit with omitted version (resolved to currentVersion v1) and confirm: false.
  const first = submitGroups(state, d, {
    idempotencyKey: 'idem-r2-sub',
    tier: 'explore',
    groups: [{ id: 'g1', label: 'Arm 1', vars: { bs: 32 }, confirm: false }],
    seeds: [1],
  }, '墨墨', 'cat-mgr', 1000);
  assert.equal(first.ok, true);

  // Changing confirm false -> true with the same idempotencyKey MUST return 409!
  const confirmDrift = submitGroups(state, d, {
    idempotencyKey: 'idem-r2-sub',
    tier: 'explore',
    groups: [{ id: 'g1', label: 'Arm 1', vars: { bs: 32 }, confirm: true }],
    seeds: [1],
  }, '墨墨', 'cat-mgr', 1010);
  assert.equal(confirmDrift.status, 409);
  assert.match(confirmDrift.error, /different payload/);

  // Switching currentVersion v1 -> v2 and replaying the EXACT original request MUST still be idempotent!
  d.objective.currentVersion = 'v2';
  for (const v of d.versions) v.current = v.id === 'v2';
  const replay = submitGroups(state, d, {
    idempotencyKey: 'idem-r2-sub',
    tier: 'explore',
    groups: [{ id: 'g1', label: 'Arm 1', vars: { bs: 32 }, confirm: false }],
    seeds: [1],
  }, '墨墨', 'cat-mgr', 1020);
  assert.equal(replay.ok, true, JSON.stringify(replay));
  assert.equal(replay.idempotent, true);
  assert.equal(replay.cycle, 1);

  // 2) Same checks for appendGroups: confirm drift -> 409, omitted-version verbatim replay after currentVersion switch -> idempotent!
  const apFirst = appendGroups(state, d, {
    idempotencyKey: 'idem-r2-ap',
    n: 1,
    groups: [{ id: 'g2', label: 'Append 2', vars: { bs: 64 }, confirm: false }],
  }, '墨墨', 'cat-mgr', 1030);
  assert.equal(apFirst.ok, true);

  const apConfirmDrift = appendGroups(state, d, {
    idempotencyKey: 'idem-r2-ap',
    n: 1,
    groups: [{ id: 'g2', label: 'Append 2', vars: { bs: 64 }, confirm: true }],
  }, '墨墨', 'cat-mgr', 1040);
  assert.equal(apConfirmDrift.status, 409);

  d.objective.currentVersion = 'v3';
  for (const v of d.versions) v.current = v.id === 'v3';
  const apReplay = appendGroups(state, d, {
    idempotencyKey: 'idem-r2-ap',
    n: 1,
    groups: [{ id: 'g2', label: 'Append 2', vars: { bs: 64 }, confirm: false }],
  }, '墨墨', 'cat-mgr', 1050);
  assert.equal(apReplay.ok, true, JSON.stringify(apReplay));
  assert.equal(apReplay.idempotent, true);
  assert.equal(apReplay.cycle, 1);
});

test('S3 review r3: append idempotency rejects changed explicit cycle while preserving omitted-n verbatim replay', (t) => {
  const { state, d } = makeRealState(t);
  const submit = (now, extra = {}) => submitGroups(state, d, {
    groups: [{ id: 'main', label: 'Main', version: 'v2', vars: { bs: 32 } }],
    seeds: [1],
    ...extra,
  }, 'manager', 'cat-mgr', now);
  assert.equal(submit(1000).ok, true);

  // 1) Explicit n: 1 -> exact replay succeeds, changing n to 2 or omitting n returns 409!
  const payload = { n: 1, idempotencyKey: 'append-same-key', groups: [{ id: 'extra', label: 'Extra', version: 'v2', vars: { bs: 64 } }] };
  const first = appendGroups(state, d, payload, 'manager', 'cat-mgr', 1050);
  assert.equal(first.ok, true, JSON.stringify(first));
  finishRuns(d, d.rounds[0], {}, 1100);
  d.rounds[0].state = 'evaluating';
  const second = submit(1200, { supplementary: true, seeds: [2] });
  assert.equal(second.cycle, 2, JSON.stringify(second));

  const exactRetry = appendGroups(state, d, payload, 'manager', 'cat-mgr', 1300);
  assert.equal(exactRetry.ok, true);
  assert.equal(exactRetry.idempotent, true);
  assert.equal(exactRetry.cycle, 1);

  const changedTarget = appendGroups(state, d, { ...payload, n: 2 }, 'manager', 'cat-mgr', 1400);
  assert.equal(changedTarget.status, 409, JSON.stringify(changedTarget));

  const omittedTarget = appendGroups(state, d, { idempotencyKey: 'append-same-key', groups: payload.groups }, 'manager', 'cat-mgr', 1410);
  assert.equal(omittedTarget.status, 409, JSON.stringify(omittedTarget));

  // 2) Omitted n (with internal _pinnedN simulating CAS retry) -> verbatim omitted-n replay stays idempotent, explicit n returns 409!
  const implicitPayload = { idempotencyKey: 'append-implicit-key', groups: [{ id: 'extra-imp', label: 'Extra Imp', version: 'v2', vars: { bs: 128 } }] };
  const impFirst = appendGroups(state, d, { ...implicitPayload, _pinnedN: 2 }, 'manager', 'cat-mgr', 1420);
  assert.equal(impFirst.ok, true, JSON.stringify(impFirst));
  const impReplay = appendGroups(state, d, implicitPayload, 'manager', 'cat-mgr', 1430);
  assert.equal(impReplay.ok, true, JSON.stringify(impReplay));
  assert.equal(impReplay.idempotent, true);
  assert.equal(impReplay.cycle, 2);
  const impChangedToExplicit = appendGroups(state, d, { ...implicitPayload, n: 2 }, 'manager', 'cat-mgr', 1440);
  assert.equal(impChangedToExplicit.status, 409, JSON.stringify(impChangedToExplicit));
});

test('S3 review r3: append reuse validates against target cycle frozen execution revision (including harness and legacy cycles)', (t) => {
  const { state, d, c3 } = makeRealState(t);
  d.executor.commands.submit = 'echo {harness}';
  const cohort = { groups: [{ id: 'main', label: 'Main', version: 'v2', vars: { bs: 32 } }], seeds: [1] };
  const submit = (now, extra = {}) => submitGroups(state, d, { ...cohort, ...extra }, 'manager', 'cat-mgr', now);
  assert.equal(submit(1000).ok, true);
  // Record harness revision from C1's actual measurement (v2 r0) on C1 runs.
  const v2 = d.versions.find((v) => v.id === 'v2');
  const v2Rev0 = versionRevisionSync(d, v2, executionVersion(v2, 0)).revision;
  finishRuns(d, d.rounds[0], { main: 100 }, 1100);
  for (const run of d.rounds[0].runs) {
    run.parameters.measurement = measurementOf(d.executor, v2Rev0);
  }
  d.rounds[0].state = 'evaluating';
  assert.equal(submit(1200, { supplementary: true, seeds: [2] }).cycle, 2);

  const ref = { n: 2, groups: [{ id: 'reused', label: 'Reused', version: 'v2', vars: { bs: 32 }, reuse: { cycle: 1, group: 'main' } }] };
  const before = appendGroups(structuredClone(state), structuredClone(d), ref, 'manager', 'cat-mgr', 1300);
  assert.equal(before.ok, true, JSON.stringify(before));
  assert.equal(d.rounds[1].frozenExecutionRevisions.v2, 0);

  // Register late execution revision v2 r1 (commit c3) after C2 already froze at v2 r0.
  v2.revisions = [{ rev: 1, commit: c3, change: 'late repair', cycle: 1, by: 'cat-gov', at: 1250, kind: 'execution' }];

  // 1) Target C2 has frozenExecutionRevisions.v2 === 0 -> append reuse still succeeds!
  const after = appendGroups(structuredClone(state), structuredClone(d), ref, 'manager', 'cat-mgr', 1310);
  assert.equal(after.ok, true, JSON.stringify(after));

  // 2) Legacy running C2 (without frozenExecutionRevisions) also stays frozen at r0 -> append reuse still succeeds!
  const legacyD = structuredClone(d);
  delete legacyD.rounds[1].frozenExecutionRevisions;
  const afterLegacy = appendGroups(structuredClone(state), legacyD, ref, 'manager', 'cat-mgr', 1320);
  assert.equal(afterLegacy.ok, true, JSON.stringify(afterLegacy));

  // 3) Starting a brand-new C3 after r1 IS registered rejects reusing C1's r0 reading!
  finishRuns(d, d.rounds[1], { main: 105 }, 1350);
  d.rounds[1].state = 'evaluating';
  const c3WithStaleReuse = submitGroups(state, d, {
    supplementary: true,
    seeds: [3],
    groups: [
      { id: 'fresh', label: 'Fresh', version: 'v2', vars: { bs: 64 } },
      { id: 'reused', label: 'Reused', version: 'v2', vars: { bs: 32 }, reuse: { cycle: 1, group: 'main' } },
    ],
  }, 'manager', 'cat-mgr', 1400);
  assert.equal(c3WithStaleReuse.status, 409, JSON.stringify(c3WithStaleReuse));
  assert.match(c3WithStaleReuse.error, /执行修订不同/);
});

test('S3 review r4: appending a new tested version does not change the target cycle harness used by reuseIssue', (t) => {
  const { state, d } = makeRealState(t);
  const revisionOf = (id) => versionRevisionSync(d, d.versions.find((v) => v.id === id)).revision;
  const c1 = revisionOf('v1'), c2 = revisionOf('v2');
  const control = { id: 'control', label: 'Control', version: 'v1', vars: {}, control: true };
  d.executor.commands.submit = 'echo {harness}';
  const stable = { id: 'stable-vars', label: 'Stable vars', version: 'v1', vars: { bs: 32 } };
  const differentVersion = { id: 'new-version', label: 'New version', version: 'v2', vars: { bs: 64 } };
  const submit = (input, time) => submitGroups(state, d, input, 'manager', 'cat-mgr', time);
  const append = (input, time) => appendGroups(state, d, input, 'manager', 'cat-mgr', time);

  assert.equal(submit({ groups: [control, stable, differentVersion], seeds: [1] }, 1000).cycle, 1);
  const [source] = d.rounds;
  assert.equal(source.version, 'v2');
  finishRuns(d, source, {}, 1100);
  for (const run of source.runs) run.parameters.measurement = measurementOf(d.executor, c2);
  source.state = 'evaluating';

  assert.equal(submit({ groups: [control, stable], seeds: [2], supplementary: true }, 1200).cycle, 2);
  const target = d.rounds[1];
  assert.equal(target.version, 'v1');
  assert.notEqual(measurementOf(d.executor, c1), measurementOf(d.executor, c2));
  const ref = { n: 2, groups: [{ ...stable, id: 'reused', reuse: { cycle: 1, group: stable.id } }] };
  const incorrectBeforeAppend = append(ref, 1250);
  assert.equal(incorrectBeforeAppend.status, 409, JSON.stringify(incorrectBeforeAppend));
  assert.match(incorrectBeforeAppend.error, /测法不同/);

  const fresh = append({ n: 2, groups: [differentVersion] }, 1300);
  assert.equal(fresh.ok, true, JSON.stringify(fresh));
  assert.equal(target.version, 'v1');
  const stillIncorrect = append(ref, 1350);
  assert.equal(stillIncorrect.status, 409, JSON.stringify(stillIncorrect));
  assert.match(stillIncorrect.error, /测法不同/);
});

test('S3 review r4: fallback receipt rejects retry that changes startSupplementary consent', (t) => {
  const { state, d } = makeRealState(t);
  const fresh = { id: 'main', label: 'Main', version: 'v2', vars: { bs: 32 } };
  const first = submitGroups(state, d, { groups: [fresh], seeds: [1] }, 'manager', 'cat-mgr', 1000);
  assert.equal(first.ok, true, JSON.stringify(first));
  finishRuns(d, d.rounds[0], {}, 1100);
  d.rounds[0].state = 'evaluating';

  const input = { n: 1, idempotencyKey: 'finished-fallback', startSupplementary: true, seeds: [2], groups: [{ ...fresh, id: 'extra' }] };
  const append = (payload, time) => appendGroups(state, d, payload, 'manager', 'cat-mgr', time);
  const fallback = append(input, 1200);
  assert.equal(fallback.cycle, 2, JSON.stringify(fallback));
  assert.equal(fallback.previousCycle, 1);
  assert.equal(append(input, 1300).idempotent, true);

  const changedIntent = append({ ...input, startSupplementary: false }, 1400);
  assert.equal(changedIntent.status, 409, JSON.stringify(changedIntent));
  assert.match(changedIntent.error, /different payload/);
});
