import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { seedState } from '../dist/fixtures.js';
import { appendGroups, comparison, conclude, submitGroups, validPlan } from '../dist/cycles.js';
import { buildComparisonTable, formatComparisonMarkdown } from '../dist/compare.js';
import { armOf } from '../dist/arms.js';
import { executionParameters, fingerprint, measurementOf } from '../dist/parameters.js';
import { manualPromotionEvidence } from '../dist/promotion.js';
import { historicalNewRuleAssessment } from '../dist/questions.js';
import { tierEvidence } from '../dist/tiers.js';
import { operateAction } from '../dist/tools.js';
import { RSI_MCP_TOOLS } from '../dist/mcp-server.js';
import { versionRevisionSync } from '../dist/versions.js';
import { viewModel } from '../dist/views.js';
import { gatedCompare } from '../dist/workload.js';

function makeGitRepo(t) {
  const dir = mkdtempSync(join(tmpdir(), 'rsi-s5-repo-'));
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
  const id = 'obj-s5';
  state.projects.push({ id: project, name: 'rsi-s5-proj', exp: true, projectPath: project });
  state.objectives[project] = [{ id, name: 'S5 Test Objective', parent: null, state: 'running', running: null, cycle: null, prediction: null, locked: 0 }];
  state.library[project] = [];
  state.groups[project] = [];
  base.objective = {
    ...base.objective,
    id,
    name: 'S5 Test Objective',
    projectId: project,
    projectPath: project,
    thread: 'thread-s5',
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
    { id: 'v1', parent: null, change: 'baseline', commit: c1, config: { bs: 16, mode: 'base' }, vars: {}, at: 100, current: true, status: 'confirmed' },
    { id: 'v2', parent: 'v1', change: 'opt-v2', commit: c2, config: { bs: 16, mode: 'fast' }, vars: {}, at: 200, current: false, status: 'proposed' },
    { id: 'v3', parent: 'v1', change: 'opt-v3', commit: c3, config: { bs: 16, mode: 'alt' }, vars: {}, at: 300, current: false, status: 'proposed' },
  ];
  base.rounds = [];
  base.upcoming = { groups: [{ id: 'control', label: '当前版本对照', version: 'v1', vars: {}, control: true }], seeds: [1] };
  state.experiments[id] = base;
  return { state, d: base, id, project, c1, c2, c3 };
}

function finishRuns(d, round, scoreByGroup, now = 2000) {
  const measurement = measurementOf(d.executor, null);
  const env = { reported: true, machine: 'A2-host', chip: '910B3', driver: '24.1', python: '3.12' };
  for (const run of round.runs) {
    const group = round.plan.groups.find((g) => g.id === run.group);
    const ver = d.versions.find((v) => v.id === group.version);
    const rev = versionRevisionSync(d, ver).revision;
    const effective = { ...(ver.config || {}), ...(ver.vars || {}), ...(group.vars || {}), ...(round.plan.cycleVars || {}) };
    const wlVars = {};
    for (const k of round.plan.frozen?.workloadVars || d.executor?.workloadVars || []) {
      if (Object.hasOwn(effective, k)) wlVars[k] = effective[k];
    }
    run.state = 'done';
    run.start = now - 300;
    run.end = now;
    run.evidence = true;
    run.metrics = { qps: scoreByGroup[run.group] ?? 100, err: 0 };
    run.env = { ...env };
    run.workload = wlVars;
    run.parameters = executionParameters(ver, group, round.plan, effective, rev, measurement);
  }
}

test('S5: MCP tool schema exposes questions/questionId on rsi_operate and candidate on rsi_conclude', () => {
  const opTool = RSI_MCP_TOOLS.find((t) => t.name === 'rsi_operate');
  const concTool = RSI_MCP_TOOLS.find((t) => t.name === 'rsi_conclude');
  assert.ok(opTool.inputSchema.properties.questions);
  assert.ok(opTool.inputSchema.properties.questionId);
  assert.ok(concTool.inputSchema.properties.candidate);
  assert.equal(validPlan({
    groups: [{ id: 'g1', label: 'A', version: 'v1', vars: { instances: 2 }, notes: { memo: '只给人看' } }],
    seeds: [1],
    questions: [{ id: 'q1', key: 'instances', reference: 2, label: '单卡实例数：3 对 2' }],
  }), true);
});

test('S5: per-question variable comparison matches identical conditions (ignoring remarks), explains other diffs, and reports missing reference', (t) => {
  const { state, d } = makeRealState(t);
  const res = submitGroups(state, d, {
    tier: 'explore',
    questions: [{ id: 'q-inst', label: '单卡实例数：3 对 2，参照 2', key: 'instances', reference: 2 }],
    groups: [
      { id: 'inst2', label: 'v1 · 64t · 2实例', version: 'v1', vars: { instances: 2, tokens: 64 }, comparison: { dataset: '64 token' }, notes: { note: '备注 A' } },
      { id: 'inst3', label: 'v1 · 64t · 3实例', version: 'v1', vars: { instances: 3, tokens: 64 }, comparison: { dataset: '64 token' }, notes: { note: '备注 B（不同备注不影响）' } },
      { id: 'inst3-bs64', label: 'v1 · 64t · 3实例 · bs64', version: 'v1', vars: { instances: 3, tokens: 64, bs: 64 }, comparison: { dataset: '64 token' } },
      { id: 'inst3-128t', label: 'v1 · 128t · 3实例', version: 'v1', vars: { instances: 3, tokens: 128 }, comparison: { dataset: '128 token' } },
    ],
    seeds: [1],
  }, '墨墨', 'cat-mgr', 1000);
  assert.equal(res.ok, true, JSON.stringify(res));
  // Remarks do not affect arm identity: re-submitting inst2 with different notes keeps the same arm no!
  const armInst2 = armOf(d, 1, 'inst2');
  const r1 = d.rounds[0];
  finishRuns(d, r1, { inst2: 1000, inst3: 1180, 'inst3-bs64': 1300, 'inst3-128t': 900 }, 1100);

  const cmp = comparison(d, r1);
  assert.equal(cmp.comparable, true);
  assert.equal(cmp.questions.length, 1);
  const q = cmp.questions[0];
  assert.equal(q.blocked, false);

  const pMatch = q.pairs.find((p) => p.group === 'inst3');
  assert.equal(pMatch.reference, 'inst2');
  assert.equal(pMatch.delta, 180);
  assert.equal(pMatch.eligible, true);
  assert.equal(pMatch.beats, true);

  const pOtherDiff = q.pairs.find((p) => p.group === 'inst3-bs64');
  assert.equal(pOtherDiff.reference, null);
  assert.equal(pOtherDiff.delta, null);
  assert.equal(pOtherDiff.eligible, false);
  assert.equal(pOtherDiff.beats, false);
  assert.match(pOtherDiff.diffReason, /另有.*bs 不同/);
  assert.match(pOtherDiff.missingReference.description, /^缺：.*instances=2/);

  const pMissingWl = q.pairs.find((p) => p.group === 'inst3-128t');
  assert.equal(pMissingWl.reference, null);
  assert.equal(pMissingWl.delta, null);
  assert.match(pMissingWl.workload, /不同负载，不比较/);
  assert.match(pMissingWl.missingReference.description, /^缺：.*128 token.*instances=2/);

  // Re-submitting same inst2 conditions with changed notes reuses exact arm number!
  r1.state = 'evaluating';
  const c2 = submitGroups(state, d, {
    tier: 'explore',
    groups: [{ id: 'inst2-renamed', label: '改名改备注', version: 'v1', vars: { instances: 2, tokens: 64 }, comparison: { dataset: '64 token' }, notes: '换了备注' }],
    seeds: [2],
  }, '墨墨', 'cat-mgr', 1200);
  assert.equal(c2.ok, true, JSON.stringify(c2));
  assert.equal(c2.arms['inst2-renamed'], armInst2);
});

test('S5: workload (dataset/spec/workloadVars), method, notes, and resourceVars can never be comparison axes (LoCoMo vs 64 token regression)', (t) => {
  const { state, d } = makeRealState(t);
  d.policy.tiers = [
    { id: 'screen', label: '筛选', requireControl: false, seedPolicy: 'fresh', requireCycleVars: false, resourceVars: ['gpu'] },
    { id: 'full', label: '全量', requireControl: true, seedPolicy: 'fresh', requireCycleVars: false, resourceVars: ['gpu'], promoteFrom: 'screen' },
  ];
  const res = submitGroups(state, d, {
    tier: 'screen',
    questions: [
      { id: 'q-ds', key: 'dataset', reference: 'LoCoMo' },
      { id: 'q-tok', key: 'tokens', reference: 64 },
      { id: 'q-method', key: 'method', reference: '闭环并发扫描' },
      { id: 'q-notes', key: 'notes', reference: 'a' },
      { id: 'q-res', key: 'gpu', reference: 0 },
    ],
    groups: [
      { id: 'locomo', label: 'LoCoMo', version: 'v1', vars: { tokens: 512, gpu: 0 }, comparison: { dataset: 'LoCoMo' } },
      { id: 'tok64', label: '64 token', version: 'v2', vars: { tokens: 64, gpu: 1 }, comparison: { dataset: '64 token' }, method: '泊松开环' },
    ],
    seeds: [1],
  }, '墨墨', 'cat-mgr', 1000);
  assert.equal(res.ok, true, JSON.stringify(res));
  finishRuns(d, d.rounds[0], { locomo: 300, tok64: 1500 }, 1100);
  const cmp = comparison(d, d.rounds[0]);
  assert.equal(cmp.comparable, false);
  assert.equal(cmp.evidence.length, 0);
  assert.ok(cmp.questions.every((q) => q.blocked === true && q.pairs.length === 0));
  assert.match(cmp.questions.find((q) => q.id === 'q-ds').reason, /不同测试集是不同负载/);
  assert.match(cmp.questions.find((q) => q.id === 'q-tok').reason, /不同负载，不比较/);
  assert.match(cmp.questions.find((q) => q.id === 'q-method').reason, /测法不能作比较项/);
  assert.match(cmp.questions.find((q) => q.id === 'q-notes').reason, /备注不是实验条件/);
  assert.match(cmp.questions.find((q) => q.id === 'q-res').reason, /不属于实验条件/);
  assert.ok(cmp.groups.every((g) => g.delta === null && g.eligible === false && g.beatsControl === false));

  // Legacy control cycle with different method must also be incomparable!
  d.rounds[0].state = 'evaluating';
  const legacyRes = submitGroups(state, d, {
    tier: 'screen',
    groups: [
      { id: 'control', label: 'v1 闭环', version: 'v1', vars: {}, comparison: { dataset: '64 token' }, control: true },
      { id: 'open-loop', label: 'v2 开环', version: 'v2', vars: {}, comparison: { dataset: '64 token' }, method: '泊松开环' },
    ],
    seeds: [2],
  }, '墨墨', 'cat-mgr', 1200);
  assert.equal(legacyRes.ok, true, JSON.stringify(legacyRes));
  finishRuns(d, d.rounds[1], { control: 500, 'open-loop': 900 }, 1300);
  const legacyCmp = comparison(d, d.rounds[1]);
  const openEntry = legacyCmp.groups.find((g) => g.group === 'open-loop');
  assert.equal(openEntry.delta, null);
  assert.equal(openEntry.eligible, false);
  assert.equal(openEntry.beatsControl, false);
  assert.match(openEntry.methodMismatch, /测法不同/);
});

test('S5: two questions record independent evidence, conclude never blindly picks wins[0], and explicit candidate/promotion select exact evidence', (t) => {
  const { state, d } = makeRealState(t);
  const res = submitGroups(state, d, {
    tier: 'confirm',
    questions: [
      { id: 'q-inst', label: '64t 实例数：3 对 2', key: 'instances', reference: 2 },
      { id: 'q-ver', label: '2048t 版本：v2 对 v1', key: 'version', reference: 'v1' },
    ],
    groups: [
      { id: 'v1-64-i2', label: 'v1 64t 2实例', version: 'v1', vars: { instances: 2, tokens: 64 }, comparison: { dataset: '64 token' } },
      { id: 'v1-64-i3', label: 'v1 64t 3实例', version: 'v1', vars: { instances: 3, tokens: 64 }, comparison: { dataset: '64 token' } },
      { id: 'v1-2k', label: 'v1 2048t', version: 'v1', vars: { instances: 2, tokens: 2048 }, comparison: { dataset: '2048 token' } },
      { id: 'v2-2k', label: 'v2 2048t', version: 'v2', vars: { instances: 2, tokens: 2048 }, comparison: { dataset: '2048 token' } },
    ],
    seeds: [1],
  }, '墨墨', 'cat-mgr', 1000);
  assert.equal(res.ok, true, JSON.stringify(res));
  // Because questions already supply same-cycle references, confirm tier did NOT inject a spurious control group!
  assert.equal(d.rounds[0].plan.groups.some((g) => g.id === 'control'), false);

  finishRuns(d, d.rounds[0], { 'v1-64-i2': 100, 'v1-64-i3': 160, 'v1-2k': 200, 'v2-2k': 310 }, 1100);
  d.rounds[0].state = 'evaluating';

  // 1) Without explicit candidate, conclude MUST NOT blindly elect wins[0]!
  const stAmbig = structuredClone(state), dAmbig = stAmbig.experiments[d.objective.id];
  const ambigRes = conclude(stAmbig, dAmbig, {
    cycle: 1,
    verdict: 'keep',
    findings: ['两条问题均出现胜出'],
    options: [{ k: 'k1', title: '继续', why: '两路都有效' }],
  }, 1200);
  assert.equal(ambigRes.ok, true, JSON.stringify(ambigRes));
  assert.equal(dAmbig.candidate, undefined);
  assert.equal(dAmbig.rounds[0].confirmation.status, 'ambiguous');
  assert.equal(dAmbig.rounds[0].confirmation.winners.length, 2);
  // Markdown comparison table includes per-question summary!
  const md = formatComparisonMarkdown(dAmbig, dAmbig.rounds[0]);
  assert.match(md, /本轮问题对比/);
  assert.match(md, /v2-2k vs v1-2k/);

  // Manual promotion on v2 succeeds with exact questionId provenance!
  const promo = manualPromotionEvidence(dAmbig, 'v2', 1, 'v2-2k', 'q-ver');
  assert.equal(promo?.source?.questionId, 'q-ver');
  assert.equal(promo?.source?.reference, 'v1-2k');

  // 2) With explicit candidate targeting q-ver / v2-2k, conclude elects that exact candidate with evidence provenance!
  const pickRes = conclude(state, d, {
    cycle: 1,
    verdict: 'keep',
    findings: ['选择 v2-2k 进入确认'],
    candidate: { group: 'v2-2k', questionId: 'q-ver', reference: 'v1-2k' },
    options: [{ k: 'k1', title: '确认 v2', why: '2048t 显著提升' }],
  }, 1200);
  assert.equal(pickRes.ok, true, JSON.stringify(pickRes));
  assert.equal(d.candidate.id, 'v2-2k');
  assert.deepEqual(d.candidate.evidence, { questionId: 'q-ver', group: 'v2-2k', reference: 'v1-2k' });
  // Confirmation plan preserves the selected question (q-ver) and its exact reference arm (v1-2k) on the elected workload!
  assert.deepEqual(d.upcoming.questions.map((q) => q.id), ['q-ver']);
  assert.deepEqual(d.upcoming.groups.map((g) => g.id), ['v1-2k', 'v2-2k']);

  // 3) Head-to-head question between non-current versions (v3 vs v2 when currentVersion=v1) records evidence
  //    but does NOT auto-elect d.candidate against currentVersion v1!
  const { state: st3, d: d3 } = makeRealState(t);
  const rH2H = submitGroups(st3, d3, {
    tier: 'confirm',
    questions: [{ id: 'q-h2h', key: 'version', reference: 'v2' }],
    groups: [
      { id: 'v2-ref', label: 'v2', version: 'v2', vars: { tokens: 64 }, comparison: { dataset: '64 token' } },
      { id: 'v3-arm', label: 'v3', version: 'v3', vars: { tokens: 64 }, comparison: { dataset: '64 token' } },
    ],
    seeds: [1],
  }, '墨墨', 'cat-mgr', 1000);
  assert.equal(rH2H.ok, true, JSON.stringify(rH2H));
  finishRuns(d3, d3.rounds[0], { 'v2-ref': 100, 'v3-arm': 200 }, 1100);
  d3.rounds[0].state = 'evaluating';
  const h2hConc = conclude(st3, d3, {
    cycle: 1,
    verdict: 'keep',
    findings: ['v3 胜过 v2'],
    options: [{ k: 'k1', title: '对比 v1', why: '需同当前版本对比' }],
  }, 1200);
  assert.equal(h2hConc.ok, true);
  assert.equal(h2hConc.comparison.evidence[0].beats, true);
  assert.equal(d3.candidate, undefined);
});

test('S5: reused reference is cross-cycle reference only; same-cycle reference qualifies for tierEvidence and predictions check own reference', (t) => {
  const { state, d } = makeRealState(t);
  d.hypotheses = [{ id: 'h1', title: '假设 1', kind: 'design', status: 'active', at: 500 }];
  d.policy.tiers = [
    { id: 'screen', label: '筛选', requireControl: false, seedPolicy: 'fresh', requireCycleVars: false },
    { id: 'full', label: '全量', requireControl: true, seedPolicy: 'fresh', requireCycleVars: false, promoteFrom: 'screen', promotion: { verdicts: ['keep'], minCycles: 1 } },
  ];
  // C1 runs v1 baseline on 64 token.
  const c1 = submitGroups(state, d, {
    tier: 'screen',
    groups: [{ id: 'v1-ref', label: 'v1 参照', version: 'v1', vars: { tokens: 64 }, comparison: { dataset: '64 token' } }],
    seeds: [1],
  }, '墨墨', 'cat-mgr', 1000);
  assert.equal(c1.ok, true);
  finishRuns(d, d.rounds[0], { 'v1-ref': 100 }, 1100);
  d.rounds[0].state = 'evaluating';

  // C2 compares v2 against reused v1 from C1 -> crossCycleReference: true, delta=50, eligible: false, beats: false!
  const c2 = submitGroups(state, d, {
    tier: 'screen',
    supplementary: true,
    hypothesisIds: ['h1'],
    questions: [{ id: 'q-ver', key: 'version', reference: 'v1' }],
    groups: [
      { id: 'v1-reuse', label: 'v1 引用', version: 'v1', vars: { tokens: 64 }, comparison: { dataset: '64 token' }, reuse: { cycle: 1, group: 'v1-ref' } },
      { id: 'v2-run', label: 'v2 实测', version: 'v2', vars: { tokens: 64 }, comparison: { dataset: '64 token' } },
    ],
    seeds: [2],
  }, '墨墨', 'cat-mgr', 1200);
  assert.equal(c2.ok, true, JSON.stringify(c2));
  finishRuns(d, d.rounds[1], { 'v2-run': 150 }, 1300);
  const cmp2 = comparison(d, d.rounds[1]);
  const p2 = cmp2.evidence[0];
  assert.equal(p2.delta, 50);
  assert.equal(p2.crossCycleReference, true);
  assert.equal(p2.eligible, false);
  assert.equal(p2.beats, false);

  // C3 runs both v1 and v2 in the same cycle + checks version prediction against its own question reference!
  d.rounds[1].state = 'evaluating';
  d.versions.find((v) => v.id === 'v2').prediction = { metric: 'qps', lo: 30, hi: 80, by: 'cat-eval', text: 'v2 提速', expect: '+30~+80' };
  const c3 = submitGroups(state, d, {
    tier: 'screen',
    supplementary: true,
    hypothesisIds: ['h1'],
    questions: [{ id: 'q-ver', key: 'version', reference: 'v1' }],
    groups: [
      { id: 'v1-live', label: 'v1 同周期', version: 'v1', vars: { tokens: 64 }, comparison: { dataset: '64 token' } },
      { id: 'v2-live', label: 'v2 同周期', version: 'v2', vars: { tokens: 64 }, comparison: { dataset: '64 token' } },
    ],
    seeds: [3],
  }, '墨墨', 'cat-mgr', 1400);
  assert.equal(c3.ok, true, JSON.stringify(c3));
  finishRuns(d, d.rounds[2], { 'v1-live': 100, 'v2-live': 155 }, 1500);
  d.rounds[2].state = 'evaluating';
  const conc3 = conclude(state, d, {
    cycle: 3,
    verdict: 'keep',
    findings: ['v2 同周期胜出'],
    options: [{ k: 'k1', title: '晋级', why: '过筛选' }],
  }, 1600);
  assert.equal(conc3.ok, true, JSON.stringify(conc3));
  assert.equal(d.rounds[2].report.predictions.length, 1);
  assert.equal(d.rounds[2].report.predictions[0].result, 'hit');
  assert.deepEqual(
    tierEvidence(d, { tier: 'full', hypothesisIds: ['h1'], groups: [{ id: 'v2-live', version: 'v2', vars: { tokens: 64 }, comparison: { dataset: '64 token' } }] }, 'screen', { verdicts: ['keep'], minCycles: 1 }),
    [3],
  );
});

test('S5: no questions and no control produces absolute readings plus display-only sideBySide pairs', (t) => {
  const { state, d } = makeRealState(t);
  const res = submitGroups(state, d, {
    tier: 'explore',
    groups: [
      { id: 'g-locomo', label: 'v1 LoCoMo', version: 'v1', vars: { bs: 16 }, comparison: { dataset: 'LoCoMo' } },
      { id: 'g-64t', label: 'v1 64t', version: 'v1', vars: { bs: 16 }, comparison: { dataset: '64 token' } },
    ],
    seeds: [1],
  }, '墨墨', 'cat-mgr', 1000);
  assert.equal(res.ok, true);
  finishRuns(d, d.rounds[0], { 'g-locomo': 300, 'g-64t': 1200 }, 1100);
  const cmp = comparison(d, d.rounds[0]);
  assert.equal(cmp.comparable, false);
  assert.ok(cmp.groups.every((g) => g.delta === null && g.eligible === false && g.beatsControl === false));
  assert.equal(cmp.sideBySide.length, 1);
  assert.equal(cmp.sideBySide[0].axis, 'dataset');
  assert.equal(cmp.sideBySide[0].displayOnly, true);
  assert.equal(cmp.sideBySide[0].workloadAxis, true);
});

test('S5: historical cross-workload wins stay preserved in report, never roll back adoption, and display 「按新规则不可比」 alongside', (t) => {
  const { state, d, id, project } = makeRealState(t);
  // Simulate a historical cycle recorded before S1/S5 where LoCoMo control vs 64 token treatment recorded beatsControl=true,
  // and v2 was already promoted as currentVersion.
  d.objective.currentVersion = 'v2';
  d.versions[0].current = false;
  d.versions[1].current = true;
  d.versions[1].status = 'confirmed';
  d.rounds.push({
    n: 1,
    tier: 'confirm',
    version: 'v2',
    start: 1000,
    end: 1100,
    state: 'done',
    plan: {
      groups: [
        { id: 'control', label: 'v1 LoCoMo', version: 'v1', vars: {}, comparison: { dataset: 'LoCoMo' }, control: true },
        { id: 'change', label: 'v2 64t', version: 'v2', vars: {}, comparison: { dataset: '64 token' }, control: false },
      ],
      seeds: [1],
    },
    metrics: structuredClone(d.metrics),
    runs: [
      { id: `${id}-1-control-s1`, group: 'control', seed: 1, state: 'done', evidence: true, metrics: { qps: 400, err: 0 }, env: {}, error: null },
      { id: `${id}-1-change-s1`, group: 'change', seed: 1, state: 'done', evidence: true, metrics: { qps: 1200, err: 0 }, env: {}, error: null },
    ],
    report: {
      verdict: 'keep',
      headline: '旧记录：v2 胜出',
      summary: '旧记录：v2 胜出',
      matrix: [
        { group: 'control', metric: 'qps', mean: 400, sd: null, n: 1, seeds: [{ seed: 1, value: 400, state: 'done' }] },
        { group: 'change', metric: 'qps', mean: 1200, sd: null, n: 1, seeds: [{ seed: 1, value: 1200, state: 'done' }] },
      ],
      predictions: [],
      asks: [],
      directions: [],
      agree: true,
      compare: {
        against: 'control',
        metric: 'qps',
        dir: 'up',
        comparable: true,
        groups: [
          { group: 'control', version: 'v1', control: true, mean: 400, delta: 0, eligible: true, guardrails: [], beatsControl: false },
          { group: 'change', version: 'v2', control: false, mean: 1200, delta: 800, eligible: true, guardrails: [], beatsControl: true },
        ],
      },
      confirmation: { status: 'confirmed', group: 'change', version: 'v2', cycle: 1 },
      attribution: { verdict: 'unresolved', primaryLayer: null, assessedLayers: [], competingLayers: [], uncertainty: 'interval', comparability: 'unchanged', reasons: [], evidence: [] },
    },
    decision: { pick: 'same', by: '你', at: 1200 },
    events: [],
  });

  const assessment = historicalNewRuleAssessment(d, d.rounds[0]);
  assert.equal(assessment.label, '按新规则不可比');
  assert.equal(assessment.hasIncomparableWin, true);
  assert.equal(assessment.items[0].historicalBeatsControl, true);
  assert.equal(assessment.items[0].comparable, false);
  assert.match(assessment.items[0].reason, /不同负载，不比较/);

  // View model exposes newRule alongside preserved historical report, without rolling back currentVersion,
  // and console/pdl.yaml binds $.exp.cycle.compare.newRule for visible rendering.
  const vm = viewModel(state, 'exp', { project, pick: `obj:${id}`, cycle: '1' });
  assert.equal(vm.cycle.compare.newRule.label, '按新规则不可比');
  assert.ok(vm.cycle.compare.newRule.summary.includes('按新规则不可比'));
  assert.equal(vm.cycle.compare.table.newRule.label, '按新规则不可比');
  assert.equal(d.objective.currentVersion, 'v2');
  assert.equal(d.rounds[0].report.compare.groups[1].beatsControl, true);
  const pdlText = readFileSync(new URL('../console/pdl.yaml', import.meta.url), 'utf8');
  assert.ok(pdlText.includes('$.exp.cycle.compare.newRule'), 'console/pdl.yaml must bind $.exp.cycle.compare.newRule');
  assert.ok(pdlText.includes('rsi.cmp.newRuleNotice'), 'console/pdl.yaml must reference rsi.cmp.newRuleNotice');

  // Evidence gate still blocks it from qualifying for new promotion/tiers!
  const gated = gatedCompare(d.rounds[0]);
  assert.equal(gated.groups[1].beatsControl, false);
  assert.equal(gated.groups[1].delta, null);
});

test('S5 r1 regression (Finding 2 unit): question pairing blocks delta when measured run.parameters.effective drifts from declared conditions', (t) => {
  const { state, d } = makeRealState(t);
  d.versions[0].vars = { mode: 'base' };
  const res = submitGroups(state, d, {
    tier: 'explore',
    questions: [{ id: 'q-inst', key: 'instances', reference: 2 }],
    groups: [
      { id: 'a', label: 'i2', version: 'v1', vars: { instances: 2 } },
      { id: 'b', label: 'i3', version: 'v1', vars: { instances: 3 } },
    ],
    seeds: [1],
  }, '墨墨', 'cat-mgr', 1000);
  assert.equal(res.ok, true);
  const round = d.rounds[0];
  finishRuns(d, round, { a: 100, b: 150 }, 1100);
  const aRun = round.runs.find((r) => r.group === 'a');
  const bRun = round.runs.find((r) => r.group === 'b');
  aRun.parameters = { format: 3, definition: 'd', effective: fingerprint({ instances: 2, mode: 'base' }), measurement: 'm', revision: 'r' };
  bRun.parameters = { format: 3, definition: 'd', effective: fingerprint({ instances: 3, mode: 'changed-at-runtime' }), measurement: 'm', revision: 'r' };

  const cmp = comparison(d, round);
  const pair = cmp.questions[0].pairs[0];
  assert.equal(pair.mean, 150);
  assert.equal(pair.referenceMean, 100);
  assert.equal(pair.delta, null);
  assert.equal(pair.eligible, false);
  assert.equal(pair.beats, false);
  assert.equal(pair.comparable, false);
  assert.match(pair.conditionDrift, /实测条件偏离计划声明/);
});

test('S5 r1 regression (Finding 4 unit): requireControl rejects partial question reference coverage with 409 naming uncovered candidate', (t) => {
  const { state, d } = makeRealState(t);
  d.policy.tiers = [{ id: 'formal', name: 'Formal', requireControl: true, seedPolicy: 'fresh', adoption: true }];
  const res = submitGroups(state, d, {
    tier: 'formal',
    questions: [{ id: 'bs', key: 'batch_size', reference: 16 }],
    groups: [
      { id: 'a-ref', label: '64t bs=16', version: 'v1', vars: { batch_size: 16 }, comparison: { spec: '64t' } },
      { id: 'a-test', label: '64t bs=32', version: 'v1', vars: { batch_size: 32 }, comparison: { spec: '64t' } },
      { id: 'b-test', label: '512t bs=32', version: 'v1', vars: { batch_size: 32 }, comparison: { spec: '512t' } },
    ],
    seeds: [1],
  }, '墨墨', 'cat-mgr', 1000);
  assert.equal(res.status, 409);
  assert.match(res.error, /b-test/);
  assert.match(res.missingReference.description, /512t/);
  assert.match(res.missingReference.description, /batch_size=16/);
});

test('S5 r1 regression (Finding 3 unit): console buildComparisonTable suppresses cross-workload delta on side-by-side cycles', (t) => {
  const { state, d } = makeRealState(t);
  const res = submitGroups(state, d, {
    tier: 'explore',
    groups: [
      { id: 'g-locomo', label: 'v1 LoCoMo', version: 'v1', vars: { bs: 16 }, comparison: { dataset: 'LoCoMo' } },
      { id: 'g-64t', label: 'v1 64t', version: 'v1', vars: { bs: 16 }, comparison: { dataset: '64 token' } },
    ],
    seeds: [1],
  }, '墨墨', 'cat-mgr', 1000);
  assert.equal(res.ok, true);
  const round = d.rounds[0];
  finishRuns(d, round, { 'g-locomo': 300, 'g-64t': 1200 }, 1100);
  const cmp = comparison(d, round);
  round.state = 'done';
  round.report = { verdict: 'keep', headline: 'h', summary: 's', matrix: cmp.matrix, compare: cmp };
  const table = buildComparisonTable(d, round, [round], {});
  const mainRow = table.sections.find((s) => s.k === 'main').rows[0];
  assert.equal(mainRow.delta, null);
  assert.equal(mainRow.deltaSuppressed, true);
  assert.notEqual(mainRow.status, 'win');
  assert.match(table.pairBlockedReason, /不同负载/);
});

test('S5 r2 regression (Finding 2A unit): requireControl submitGroups detects executor workloadVars differences (tokens) without comparison scope', (t) => {
  const { state, d } = makeRealState(t);
  d.policy.tiers = [{ id: 'only', label: 'Only', requireControl: true, seedPolicy: 'fresh', requireCycleVars: false }];
  const res = submitGroups(state, d, {
    tier: 'only',
    seeds: [1],
    questions: [{ id: 'q-bs', key: 'bs', reference: 16 }],
    groups: [
      { id: 'a-ref', label: '64 ref', version: 'v1', vars: { tokens: 64, bs: 16 } },
      { id: 'a-test', label: '64 test', version: 'v1', vars: { tokens: 64, bs: 32 } },
      { id: 'b-test', label: '512 test', version: 'v1', vars: { tokens: 512, bs: 32 } },
    ],
  }, 'manager', 'cat-mgr', 1000);
  assert.equal(res.status, 409, JSON.stringify(res));
  assert.match(res.error, /b-test/);
  assert.match(res.missingReference.description, /tokens=512/);
  assert.match(res.missingReference.description, /bs=16/);
});

test('S5 r2 regression (Finding 2B unit): requireControl appendGroups blocks uncovered candidate and accepts paired append', (t) => {
  const { state, d } = makeRealState(t);
  d.policy.tiers = [{ id: 'only', label: 'Only', requireControl: true, seedPolicy: 'fresh', requireCycleVars: false }];
  const started = submitGroups(state, d, {
    tier: 'only',
    seeds: [1],
    questions: [{ id: 'q', key: 'bs', reference: 16 }],
    groups: [
      { id: 'ref', label: '64 ref', version: 'v1', vars: { tokens: 64, bs: 16 }, comparison: { dataset: '64 token' } },
      { id: 'test', label: '64 test', version: 'v1', vars: { tokens: 64, bs: 32 }, comparison: { dataset: '64 token' } },
    ],
  }, 'manager', 'cat-mgr', 1000);
  assert.equal(started.ok, true, JSON.stringify(started));

  const badAppend = appendGroups(state, d, {
    n: 1,
    groups: [{ id: 'no-ref', label: '512 test', version: 'v1', vars: { tokens: 512, bs: 32 }, comparison: { dataset: '512 token' } }],
  }, 'manager', 'cat-mgr', 1100);
  assert.equal(badAppend.status, 409, JSON.stringify(badAppend));
  assert.match(badAppend.error, /no-ref/);

  const goodAppend = appendGroups(state, d, {
    n: 1,
    groups: [
      { id: 'ref-512', label: '512 ref', version: 'v1', vars: { tokens: 512, bs: 16 }, comparison: { dataset: '512 token' } },
      { id: 'test-512', label: '512 test', version: 'v1', vars: { tokens: 512, bs: 32 }, comparison: { dataset: '512 token' } },
    ],
  }, 'manager', 'cat-mgr', 1150);
  assert.equal(goodAppend.ok, true, JSON.stringify(goodAppend));
});

test('S5 r3 regression (Finding 3 unit): delegated operateAction promote honors explicit questionId and rejects mismatched question with 409', (t) => {
  const { state, d } = makeRealState(t);
  const res = submitGroups(state, d, {
    tier: 'confirm',
    questions: [
      { id: 'q-inst', label: '64t 实例数：3 对 2', key: 'instances', reference: 2 },
      { id: 'q-ver', label: '2048t 版本：v2 对 v1', key: 'version', reference: 'v1' },
    ],
    groups: [
      { id: 'v1-64-i2', label: 'v1 64t 2实例', version: 'v1', vars: { instances: 2, tokens: 64 }, comparison: { dataset: '64 token' } },
      { id: 'v1-64-i3', label: 'v1 64t 3实例', version: 'v1', vars: { instances: 3, tokens: 64 }, comparison: { dataset: '64 token' } },
      { id: 'v1-2k', label: 'v1 2048t', version: 'v1', vars: { instances: 2, tokens: 2048 }, comparison: { dataset: '2048 token' } },
      { id: 'v2-2k', label: 'v2 2048t', version: 'v2', vars: { instances: 2, tokens: 2048 }, comparison: { dataset: '2048 token' } },
    ],
    seeds: [1],
  }, '墨墨', 'cat-mgr', 1000);
  assert.equal(res.ok, true, JSON.stringify(res));
  finishRuns(d, d.rounds[0], { 'v1-64-i2': 100, 'v1-64-i3': 160, 'v1-2k': 200, 'v2-2k': 310 }, 1100);
  d.rounds[0].state = 'evaluating';
  assert.equal(conclude(state, d, {
    cycle: 1, verdict: 'keep', findings: ['两条问题均出现胜出'],
    options: [{ k: 'k1', title: '继续', why: '两路都有效' }],
  }, 1200).ok, true);

  const baseReq = { op: 'promote', objectiveId: d.objective.id, version: 'v2', cycle: 1, group: 'v2-2k', note: 'Explicit question adoption' };
  const wrong = operateAction(state, { ...baseReq, questionId: 'q-inst' }, { catId: 'cat-mgr', threadId: 'elsewhere' }, 1300);
  assert.equal(wrong.status, 409, JSON.stringify(wrong));
  assert.equal(d.objective.currentVersion, 'v1');

  const right = operateAction(state, { ...baseReq, questionId: 'q-ver' }, { catId: 'cat-mgr', threadId: 'elsewhere' }, 1310);
  assert.equal(right.ok, true, JSON.stringify(right));
  const promoted = d.versions.find((v) => v.id === d.objective.currentVersion);
  assert.equal(promoted.promotedFrom.questionId, 'q-ver');
  assert.equal(promoted.promotedFrom.reference, 'v1-2k');
});

test('S5 r4 regression: delegated promote checks full (cycle, group, questionId) coordinates against active same-version candidate without mutating state on 409', (t) => {
  const { state, d } = makeRealState(t);
  const res = submitGroups(state, d, {
    tier: 'confirm',
    seeds: [1],
    questions: [{ id: 'q-ver', key: 'version', reference: 'v1' }],
    groups: [
      { id: 'ref-a', label: 'v1 64 tokens', version: 'v1', vars: { tokens: 64 } },
      { id: 'test-a', label: 'v2 64 tokens', version: 'v2', vars: { tokens: 64 } },
      { id: 'ref-b', label: 'v1 2048 tokens', version: 'v1', vars: { tokens: 2048 } },
      { id: 'test-b', label: 'v2 2048 tokens', version: 'v2', vars: { tokens: 2048 } },
    ],
  }, 'manager', 'cat-mgr', 1000);
  assert.equal(res.ok, true, JSON.stringify(res));
  const r = d.rounds[0];
  finishRuns(d, r, { 'ref-a': 100, 'test-a': 150, 'ref-b': 200, 'test-b': 275 }, 1100);
  r.state = 'evaluating';

  // Branch 1: With active candidate test-a (64 tokens), conflicting group/cycle/questionId MUST return 409 leaving currentVersion & candidate untouched.
  const stCand = structuredClone(state), dCand = stCand.experiments[d.objective.id];
  const c1 = conclude(stCand, dCand, {
    cycle: 1, verdict: 'keep', findings: ['Both groups win'],
    options: [{ k: 'choose', title: 'Confirm a', why: 'Select 64-token candidate' }],
    candidate: { questionId: 'q-ver', group: 'test-a', reference: 'ref-a' },
  }, 1200);
  assert.equal(c1.ok, true, JSON.stringify(c1));
  const candSnapshot = structuredClone(dCand.candidate);

  const conflictGroup = operateAction(stCand, {
    op: 'promote', objectiveId: dCand.objective.id, version: 'v2',
    cycle: 1, group: 'test-b', questionId: 'q-ver', note: 'Adopt 2048-token result',
  }, { catId: 'cat-mgr', threadId: 'elsewhere' }, 1300);
  assert.equal(conflictGroup.status, 409, JSON.stringify(conflictGroup));
  assert.equal(dCand.objective.currentVersion, 'v1');
  assert.deepEqual(dCand.candidate, candSnapshot);

  const conflictCycle = operateAction(stCand, {
    op: 'promote', objectiveId: dCand.objective.id, version: 'v2',
    cycle: 2, group: 'test-a', questionId: 'q-ver', note: 'Wrong cycle',
  }, { catId: 'cat-mgr', threadId: 'elsewhere' }, 1305);
  assert.equal(conflictCycle.status, 409, JSON.stringify(conflictCycle));
  assert.equal(dCand.objective.currentVersion, 'v1');
  assert.deepEqual(dCand.candidate, candSnapshot);

  const conflictQ = operateAction(stCand, {
    op: 'promote', objectiveId: dCand.objective.id, version: 'v2',
    cycle: 1, group: 'test-a', questionId: 'q-other', note: 'Wrong question',
  }, { catId: 'cat-mgr', threadId: 'elsewhere' }, 1308);
  assert.equal(conflictQ.status, 409, JSON.stringify(conflictQ));
  assert.equal(dCand.objective.currentVersion, 'v1');
  assert.deepEqual(dCand.candidate, candSnapshot);

  // Exact matching coordinates succeed and adopt test-a (tokens: 64).
  const exactMatch = operateAction(stCand, {
    op: 'promote', objectiveId: dCand.objective.id, version: 'v2',
    cycle: 1, group: 'test-a', questionId: 'q-ver', note: 'Adopt elected 64-token candidate',
  }, { catId: 'cat-mgr', threadId: 'elsewhere' }, 1310);
  assert.equal(exactMatch.ok, true, JSON.stringify(exactMatch));
  assert.equal(dCand.objective.currentVersion, 'v2');
  assert.equal(dCand.versions.find((v) => v.id === 'v2').vars.tokens, 64);
  assert.equal(dCand.candidate, undefined);

  // Branch 2: Without active candidate (ambiguous conclude), explicit group:'test-b' adopts 2048-token group accurately.
  const stAmbig = structuredClone(state), dAmbig = stAmbig.experiments[d.objective.id];
  assert.equal(conclude(stAmbig, dAmbig, {
    cycle: 1, verdict: 'keep', findings: ['Both groups win'],
    options: [{ k: 'choose', title: 'Keep', why: 'Two winning workloads' }],
  }, 1200).ok, true);
  assert.equal(dAmbig.candidate, undefined);
  const pickB = operateAction(stAmbig, {
    op: 'promote', objectiveId: dAmbig.objective.id, version: 'v2',
    cycle: 1, group: 'test-b', questionId: 'q-ver', note: 'Adopt explicit 2048-token winner',
  }, { catId: 'cat-mgr', threadId: 'elsewhere' }, 1320);
  assert.equal(pickB.ok, true, JSON.stringify(pickB));
  const adoptedB = dAmbig.versions.find((v) => v.id === dAmbig.objective.currentVersion);
  assert.equal(adoptedB.vars.tokens, 2048);
  assert.equal(adoptedB.promotedFrom.group, 'test-b');
  assert.equal(adoptedB.promotedFrom.questionId, 'q-ver');
});
