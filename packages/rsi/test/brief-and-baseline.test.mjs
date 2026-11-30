import test from 'node:test';
import assert from 'node:assert/strict';
import { act } from '../dist/actions.js';
import { championVsBaseline } from '../dist/baseline.js';
import { buildCloseoutReport, comparison, validPlan } from '../dist/cycles.js';
import { createFixtures } from '../dist/fixtures.js';
import { collectHypotheses, editHypothesis, hypothesisViews } from '../dist/hypotheses.js';
import { progress } from '../dist/progress.js';
import { operateAction, statusAction, toolAction } from '../dist/tools.js';

const now = 1800000000000;
const ctx = { catId: 'evaluator', threadId: 'thread', invocationId: 'turn' };

test('creation and editing keep the brief available to Step 1 and leave confirmed items intact', () => {
  const { state } = createFixtures(now);
  const args = { op: 'newExp', statement: 'Embedding peak QPS', projectPath: '/isolated/embedding', reuseThread: 'thread',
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
