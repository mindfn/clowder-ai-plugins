import test from 'node:test';
import assert from 'node:assert/strict';
import { act } from '../dist/actions.js';
import { championVsBaseline } from '../dist/baseline.js';
import { buildCloseoutReport, comparison, validPlan } from '../dist/cycles.js';
import { createFixtures } from '../dist/fixtures.js';
import { collectHypotheses, editHypothesis, hypothesisViews } from '../dist/hypotheses.js';
import { progress } from '../dist/progress.js';
import { operateAction, statusAction, toolAction } from '../dist/tools.js';
import { viewModel } from '../dist/views.js';

const now = 1800000000000;
const ctx = { catId: 'evaluator', threadId: 'thread', invocationId: 'turn' };

test('creation and editing keep the brief available to Step 1 and leave confirmed items intact', () => {
  const { state } = createFixtures(now);
  const args = { op: 'newExp', statement: 'Embedding peak QPS', projectPath: '/isolated/embedding', targetThread: { id: 'thread', projectRef: '/isolated/embedding' },
    prepare: 'preparer', evaluate: 'evaluator', background: 'Compare existing implementations',
    brief: { baselineNote: 'HF VA', priorOptimizations: 'Pinned workers', primaryOutput: 'QPS ≤30 ms' } };
  assert.equal(act(state, { ...args, brief: { background: 4 } }, {}, now).status, 400);
  assert.equal(act(state, args, {}, now).ok, true);
  const d = Object.values(state.experiments).find(d => d.objective.thread === 'thread');
  const id = d.objective.id;
  assert.match(state.outbox.find(entry => entry.objective === id && entry.section === 'goal').message.body, /HF VA/);
  assert.deepEqual(toolAction(state, 'rsi.task', {}, ctx, now).steps[0].brief, args.brief);
  const values = d.prep.filter(item => item.section === 'goal' && !item.mine).map(item => ({ id: item.id, value: 'Approved conditions' }));
  assert.equal(toolAction(state, 'rsi.submit', { step: 'goal', items: [...values, { id: 'prior', title: 'Prior optimizations', value: 'Pinned workers' }] }, ctx, now).ok, true);
  assert.equal(d.prep.find(item => item.id === 'prior').state, 'submitted');
  assert.equal(act(state, { op: 'prep', objective: id, id: 'prior', action: 'confirm' }, {}, now).ok, true);
  assert.equal(operateAction(state, { op: 'brief', brief: { baselineNote: 'unauthorized' } }, ctx, now).status, 403);
  assert.equal(act(state, { op: 'brief', objective: id, brief: { priorOptimizations: '', background: 'New context' } }, {}, now).ok, true);
  const updated = state.experiments[id];
  assert.equal(updated.objective.brief.priorOptimizations, undefined);
  assert.equal(updated.prep.find(item => item.id === 'prior').value, 'Pinned workers');
  assert.equal(updated.prep.find(item => item.id === 'prior').state, 'confirmed');
  assert.equal(statusAction(state, { objectiveId: id }, ctx).objective.brief.background, 'New context');
});

const measures = [
  { id: 'qps', name: 'QPS', unit: 'req/s', dir: 'up' },
  { id: 'p99', name: 'P99', unit: 'ms', dir: 'down', guard: true, threshold: 30 },
];
const plan = (dataset = 'main', spec = '1c1i') => ({ comparison: { dataset, spec }, groups: [], seeds: [1, 2] });
function cycle(n, scale, groups, dataset = 'main', spec = '1c1i') {
  return { n, state: 'done', scenario: 'embedding', metrics: { version: scale, items: measures },
    plan: { ...plan(dataset, spec), groups: groups.map(({ result, ...g }) => ({ vars: {}, ...g })) },
    runs: groups.flatMap(({ id, result }) => [1, 2].map(seed => ({
      group: id, seed, state: 'done', metrics: { qps: result, p99: seed === 1 ? 25 : 31 },
    }))), report: { verdict: 'keep', headline: 'Measured' } };
}
const champion = { id: 'control', control: true, version: 'v2', result: 130 };
const external = { id: 'va', version: 'v3', result: 100 };
const history = () => ({ objective: { currentVersion: 'v2' }, versions: [{ id: 'v1' }, { id: 'v2', vars: {}, current: true }, { id: 'v3' }],
  metrics: { version: 'E2', items: measures }, rounds: [] });

test('champion vs baseline requires complete same-scale and same-scope data, including later backfill', () => {
  const d = history();
  d.rounds = [
    cycle(1, 'E1', [{ ...external, role: 'baseline' }]),
    cycle(2, 'E2', [champion, { ...external, role: 'baseline' }], 'other', '2c1i'),
    cycle(3, 'E2', [champion, { id: 'v1', version: 'v1', result: 80 }]),
    cycle(4, 'E2', [{ ...external, role: 'baseline' }]),
    cycle(5, 'E2', [{ ...champion, result: 999 }]),
    cycle(6, 'E2', [{ ...champion, result: 300, id: 'trial', control: false, vars: { knob: 'untested-default' } }]),
  ];
  d.rounds[3].runs.pop();
  d.rounds[4].aborted = { reason: 'manual' };
  const reusedScale = cycle(9, 'E2', [{ ...external, role: 'baseline' }]);
  reusedScale.metrics.items = measures.map(item => ({ ...item, how: 'different measurement' }));
  d.rounds.push(reusedScale);
  const before = structuredClone(d);
  const initial = championVsBaseline(d);
  assert.equal(initial.baselineMode, 'explicit');
  assert.equal(initial.rows[0].champion.cycle, 3);
  assert.equal(initial.rows[0].baseline, null);
  assert.equal(initial.rows[0].metrics[0].delta, null);
  assert.match(initial.notice, /补测/);
  assert.deepEqual(d, before);
  d.versions[2].role = 'baseline';
  d.rounds.push(cycle(7, 'E2', [external]));
  const result = championVsBaseline(d);
  assert.equal(result.rows[0].baseline.cycle, 7);
  assert.equal(result.rows[0].metrics[0].delta, 30);
  assert.equal(result.rows[0].metrics[1].champion.guardPassed, false);
  assert.deepEqual(buildCloseoutReport(d, now).championVsBaseline, result);
  assert.match(buildCloseoutReport(d, now).markdown, /v3·C7·va/);
});

test('legacy v1 fallback and group scope overrides do not pair different workloads', () => {
  const d = history();
  d.rounds = [cycle(1, 'E2', [champion, { id: 'stock', version: 'v1', result: 80 }])];
  assert.equal(championVsBaseline(d).rows[0].metrics[0].delta, 50);
  d.rounds[0].plan.groups[1].comparison = { dataset: 'other' };
  assert.equal(championVsBaseline(d).rows[0].metrics[0].delta, null);
  assert.equal(validPlan({ ...d.rounds[0].plan, comparison: { dataset: [] }, groups: [{ id: 'control', label: 'default', vars: {} }] }), false);
});

test('baseline role survives plan normalization without becoming a winning candidate', () => {
  const d = { ...history(), objective: { state: 'running', currentVersion: 'v2' }, prep: [], plan: [], members: [],
    executor: { state: 'passed', commands: { submit: 'test' } }, policy: { schedule: { mode: 'anytime' } },
    upcoming: { ...plan(), groups: [
      { id: 'control', label: 'Current', vars: {}, comparison: { spec: '1c1i' } },
      { id: 'va', label: 'VA', vars: {}, version: 'v3', role: 'baseline' },
    ] } };
  const next = progress(d, now).plan;
  assert.equal(next.groups[1].role, 'baseline');
  assert.deepEqual(next.groups[0].comparison, { spec: '1c1i' });
  const round = cycle(1, 'E2', [champion, { ...external, result: 999 }]);
  round.plan = next;
  round.runs.forEach(run => { run.metrics.p99 = 25; });
  assert.equal(comparison(d, round).groups.find(g => g.group === 'va').beatsControl, false);
  d.versions[2].role = 'baseline';
  delete d.upcoming.groups[1].role;
  d.upcoming.groups.push({ id: 'va-trial', label: 'Different VA settings', vars: { knob: 2 }, version: 'v3' });
  assert.deepEqual(progress(d, now).plan.groups.map(g => g.role), [undefined, 'baseline', undefined]);
});

test('hypothesis references resolve live conclusions and automatic intake leaves legacy entries intact', () => {
  const d = history();
  const legacy = { id: 'old', title: 'Old diagnosis', source: { kind: 'direction', cycle: 1, directionId: 'diag', member: 'cat' } };
  d.hypotheses = [legacy];
  const prior = cycle(1, 'E2', [champion]);
  const next = cycle(2, 'E2', [champion]);
  const link = { kind: 'experiment', cycle: 2, group: 'control' };
  prior.report.directions = [
    { id: 'try', by: 'cat', kind: 'code', title: 'Tune HTTP', why: 'fewer round trips', category: 'Transport',
      method: 'Connection reuse', source: 'RFC 9110', summary: 'Reuse the same connection', refs: [link, { kind: 'external', url: 'https://example.test/paper' }] },
    { id: 'check', by: 'cat', kind: 'discriminate', title: 'Diagnose startup', why: 'check logs' },
  ];
  d.rounds = [prior, next];
  collectHypotheses(d, prior, now);
  collectHypotheses(d, prior, now + 1);
  assert.deepEqual(d.hypotheses[0], legacy);
  assert.equal(d.hypotheses.length, 2);
  const h = d.hypotheses[1];
  assert.equal(h.source.member, 'cat');
  assert.equal(h.methodSource, 'RFC 9110');
  assert.equal(editHypothesis(d, { hypothesisId: h.id, refs: [{ ...link, group: 'missing' }] }, 'owner', now).status, 400);
  assert.equal(editHypothesis(d, { hypothesisId: h.id, category: 'Networking', refs: [link] }, 'owner', now).ok, true);
  assert.deepEqual(h.refs, [link]);
  assert.equal(hypothesisViews(d)[1].referenceViews[0].conclusion.headline, 'Measured');
  next.report = { verdict: 'rollback', headline: 'Failed SLO', rejectionReason: 'P99 31 ms exceeds 30 ms' };
  assert.equal(hypothesisViews(d)[1].referenceViews[0].conclusion.headline, 'Failed SLO');
  assert.match(buildCloseoutReport(d, now).markdown, /P99 31 ms exceeds 30 ms/);
  assert.equal(h.refs[0].conclusion, undefined);
});

test('champion version can never be marked as or compared against itself as baseline across cycles', () => {
  const { state } = createFixtures(now);
  const d = history();
  d.objective.id = 'exp-self-guard';
  d.objective.projectId = 'cartpole';
  d.objective.currentVersion = 'v2';
  d.versions = [
    { id: 'v1', parent: null, vars: {} },
    { id: 'v2', parent: 'v1', current: true, vars: {} },
    { id: 'v3', parent: null, role: 'baseline', vars: {} },
  ];
  const scope = { dataset: 'locomo', spec: '1c4i' };
  const vaGroup = { id: 'va', label: 'VA', version: 'v3', role: 'baseline', vars: {}, result: 600 };
  const c1Champ = { id: 'control', label: 'v2', version: 'v2', control: true, vars: {}, result: 620 };
  const c2Champ = { id: 'control', label: 'v2', version: 'v2', control: true, vars: {}, result: 641 };
  d.rounds = [
    cycle(1, 'E2', [c1Champ, vaGroup], { comparison: scope }),
    cycle(2, 'E2', [c2Champ], { comparison: scope }),
  ];
  state.experiments[d.objective.id] = d;
  state.objectives.cartpole.push({ id: d.objective.id, name: 'Self baseline guard', mode: 'exp', state: 'running', parent: null });

  const normal = championVsBaseline(d);
  assert.equal(normal.rows.length, 1);
  assert.equal(normal.rows[0].champion.cycle, 2);
  assert.equal(normal.rows[0].baseline.cycle, 1);
  assert.equal(normal.rows[0].baseline.version, 'v3');
  assert.equal(normal.rows[0].metrics[0].delta, 41);

  // Action rejects marking the current default version as baseline.
  assert.equal(act(state, { op: 'baselineRole', objective: d.objective.id, version: 'v2', role: 'baseline' }, {}, now).status, 409);

  // Even if legacy/manual state tags v2 as baseline (or marks its group), champion never compares against itself.
  d.versions[1].role = 'baseline';
  d.rounds[1].plan.groups[0].role = 'baseline';
  const guarded = championVsBaseline(d);
  assert.equal(guarded.rows.length, 1);
  assert.equal(guarded.rows[0].champion.cycle, 2);
  assert.equal(guarded.rows[0].champion.version, 'v2');
  assert.equal(guarded.rows[0].baseline.cycle, 1);
  assert.equal(guarded.rows[0].baseline.version, 'v3');
  assert.equal(guarded.rows[0].metrics[0].delta, 41);

  // Clearing a legacy baseline role on currentVersion remains allowed.
  assert.equal(act(state, { op: 'baselineRole', objective: d.objective.id, version: 'v2', role: null }, {}, now).ok, true);
  assert.equal(d.versions[1].role, undefined);
});

test('derived champion falls back to its promotedFrom measured arm until it has its own same-scale cycle', () => {
  const { state, templates } = createFixtures(now);
  const d = structuredClone(templates['cp-converge']);
  const h = history();
  d.objective = { ...d.objective, id: 'exp-promoted-from', name: 'Derived champion', projectId: 'cartpole', state: 'running', currentVersion: 'v24' };
  d.metrics = h.metrics;
  d.metricHistory = h.metricHistory;
  d.versions = [
    { id: 'v1', parent: null, vars: {}, at: now - 3000 },
    { id: 'v22', parent: 'v1', vars: {}, at: now - 2000 },
    { id: 'v24', parent: 'v22', current: true, vars: { workers: 2 }, at: now - 1000,
      promotedFrom: { version: 'v22', cycle: 27, group: 'gateway-weighted-8c2i', evidence: 'parameters' } },
  ];
  const scope = { dataset: 'short', spec: '8c' };
  const baseArm = { id: 'control', label: '8c1i', version: 'v1', control: true, vars: {}, result: 81 };
  const adoptedArm = { id: 'gateway-weighted-8c2i', label: '8c2i', version: 'v22', vars: { workers: 2 }, result: 100 };
  d.rounds = [cycle(27, 'E2', [baseArm, adoptedArm], { comparison: scope })];
  d.rounds[0].report = { ...d.rounds[0].report, matrix: [], compare: { comparable: true, groups: [] }, directions: [], predictions: [], attribution: { assessedLayers: [] } };
  state.experiments[d.objective.id] = d;
  state.objectives.cartpole.push({ id: d.objective.id, name: 'Derived champion', mode: 'exp', state: 'running', parent: null });

  const cvb = championVsBaseline(d);
  assert.equal(cvb.notice, null);
  assert.equal(cvb.rows.length, 1);
  assert.deepEqual(cvb.rows[0].champion.promotedFrom, { version: 'v22', cycle: 27, group: 'gateway-weighted-8c2i' });
  assert.equal(cvb.rows[0].champion.version, 'v22');
  assert.equal(cvb.rows[0].champion.cycle, 27);
  assert.equal(cvb.rows[0].baseline.version, 'v1');
  assert.equal(cvb.rows[0].metrics[0].delta, 19);

  const vm = viewModel(state, 'exp', { project: 'cartpole', pick: `obj:${d.objective.id}`, expSec: 'execute' });
  assert.equal(vm.championSummary.rows.length, 1);
  assert.equal(vm.championSummary.rows[0].championPromoted, true);
  assert.match(vm.championSummary.rows[0].championLabel, /v22 · C27/);
  assert.match(buildCloseoutReport(d, now).markdown, /采用自 v22·C27·gateway-weighted-8c2i/);

  // Once v24 runs its own complete same-scale cycle, its own measurement supersedes promotedFrom.
  const ownArm = { id: 'control', label: 'v24-own', version: 'v24', control: true, vars: { workers: 2 }, result: 105 };
  d.rounds.push(cycle(28, 'E2', [ownArm], { comparison: scope }));
  const afterOwn = championVsBaseline(d);
  assert.equal(afterOwn.rows[0].champion.promotedFrom, undefined);
  assert.equal(afterOwn.rows[0].champion.version, 'v24');
  assert.equal(afterOwn.rows[0].champion.cycle, 28);
  assert.equal(afterOwn.rows[0].metrics[0].delta, 24);
});
