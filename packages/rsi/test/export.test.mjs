import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { parse } from 'yaml';
import { fixture, now } from './helpers.mjs';
import { ownerKey } from '../dist/store.js';
import { exportCycle, freezeOriginalReport, recordAdoption } from '../dist/export-projection.js';
import { cycleResultRow, cycleRowsForArm, projectCycleResults } from '../dist/group-results.js';
import { comparison } from '../dist/cycles.js';

const scale = {
  version: 'E1',
  items: [{ id: 'score', name: 'Score', unit: 'pts', dir: 'up' }, { id: 'memory', name: 'Memory', dir: 'down', guard: true, threshold: 5 }],
  slices: [{ id: 'load', axis: 'Concurrency', axisUnit: 'workers', stats: [
    { id: 'qps', dir: 'up' }, { id: 'p99', dir: 'down' }, { id: 'avg', dir: 'down' },
  ] }],
  delivery: { table: 'load', best: 'qps', readouts: ['avg', 'p99'], limits: [{ stat: 'p99', dir: 'down', threshold: 30 }] },
};

const group = (id, version, extra = {}) => ({ id, label: id, version, vars: {}, ...extra });
const run = (group, seed, score, table, extra = {}) => ({
  id: 'run-' + group + '-' + seed, group, seed, state: 'done', start: now, end: now + 500,
  metrics: { score, memory: 4, secretMetric: 9e9 }, slices: { load: table, secretCurve: [{ at: '/private/curve', values: { leakage: 9e9 } }] },
  log: 'private-logs', jobId: 'private-job-id', ...extra,
});
const curve = [
  { at: 8, values: { qps: 100, avg: 12, p99: 20, privateStat: 9e9 } },
  { at: 16, values: { qps: 200, avg: 23, p99: 38 } },
];
const missingCurve = [{ at: 32, values: { qps: 300, avg: 27 } }];

function data(id) {
  const first = {
    n: 1, state: 'done', metrics: scale, start: now, end: now + 500, report: { verdict: 'keep', summary: 'Original public finding' },
    plan: {
      tierRule: { resourceVars: ['lease'] }, seeds: [11, 23],
      questions: [{ id: 'q-v', key: 'version', label: 'Implementation', reference: 'v1' }],
      groups: [group('reference', 'v1', { label: 'Baseline', control: true, vars: { lease: 'private-lease' } }),
        group('measured', 'v2', { label: '/Users/test/private-name', notes: 'private-note', vars: { lease: 'private-lease' } })],
      frozen: { method: null, arms: { reference: 1, measured: 2 } },
    },
    runs: [run('reference', 11, 90, curve), run('reference', 23, 90, curve),
      run('measured', 11, 100, curve, { metrics: { score: 100, memory: 6 } }), run('measured', 23, 100, missingCurve)],
  };
  const second = {
    n: 2, state: 'running', metrics: scale,
    plan: { seeds: [44], order: 'balanced', groups: [
      group('reused', 'v2', { reuse: { cycle: 1, group: 'measured', arm: 2 } }),
      group('repeated', 'v2'), group('appended', 'v2', { appended: { unpaired: true } }),
    ], frozen: { arms: { reused: 2, repeated: 2, appended: 3 } } },
    runs: [{ id: 'run-queued', group: 'appended', seed: 44, state: 'queued' }],
    quick: { repeated: { id: 'quick-1', group: 'repeated', state: 'running' } },
  };
  return {
    objective: { id, state: 'paused', currentVersion: 'v1' }, rounds: [first, second], metrics: scale, arms: [],
    versions: [{ id: 'v1', vars: {}, config: {} }, { id: 'v2', vars: {}, config: {} }],
    executor: {}, policy: {},
    explorations: [{
      id: 'exp-test', no: 1, title: 'Decisive probe', change: '/tmp/private-repro.sh', summary: 'Private summary',
      created: { at: now, by: 'private-author' }, hypothesisId: null, state: 'active', outcome: 'falsified',
      observations: [{ label: 'Latency', unit: 'ms', value: 40, debug: 'private-observation' }],
      links: [{ kind: 'report', title: 'Public report', url: 'https://git.example/rsi#L5' }, { kind: 'report', title: 'secret', url: 'https://git.example/rsi?token=leak' }],
      validationRefs: [{ cycle: 1, groupId: 'measured' }], revisions: [{ by: 'private-author' }],
    }],
  };
}

const policy = {
  text: ['Baseline', 'Implementation', 'Original public finding', '/Users/test/private-name', 'Decisive probe',
    'Latency', 'ms', 'Public report', 'https://git.example/rsi#L5', 'https://git.example/rsi?token=leak'],
  labels: ['version', 'lease', 'method'],
};
const args = (objectiveId, selector) => ({ schemaVersion: 1, objectiveId, ...selector });

const members = (catId, userId = 'owner-a') => ({ catId, userId, threadId: 'thread', invocationId: 'invocation', async assertCurrent() {} });

test('S6 group rows share arm coordinates, isolate quick checks and reuse, and preserve same-point delivery and failed guards', () => {
  const d = data('obj-group'), first = d.rounds[0], second = d.rounds[1];
  const before = JSON.stringify(d);
  const results = projectCycleResults(d, first);
  const measured = cycleResultRow(results, 'measured');
  assert.deepEqual(results.rows.map(row => row.groupId), ['reference', 'measured']);
  assert.ok(results.diffLabelKeys.includes('version'));
  assert.ok(!Object.hasOwn(measured.labels, 'lease'));
  assert.deepEqual(measured.keyMetrics.map(m => [m.metricKey, m.mean, m.n, m.sd]), [['qps', 100, 1, null], ['avg', 12, 1, null], ['p99', 20, 1, null]]);
  assert.equal(measured.deliveryStatus, 'partial');
  assert.equal(measured.selectedPoints[0].at, 8);
  assert.deepEqual(measured.selectedPoints[1].missing, [{ at: 32, stats: ['p99'] }]);
  assert.deepEqual(measured.guardrailViolations.map(g => [g.metricKey, g.value, g.threshold]), [['memory', 6, 5]]);
  assert.equal(measured.comparisons[0].reference, 'reference');
  assert.equal(measured.comparisons[0].eligible, false);
  const other = projectCycleResults(d, second);
  assert.deepEqual(cycleRowsForArm(other, 2).map(row => row.groupId), ['reused', 'repeated']);
  assert.deepEqual(other.rows.map(row => row.state), ['reference', 'running', 'queued']);
  assert.deepEqual(other.rows[0].runs, []);
  assert.equal(other.rows[2].unpaired, true);
  assert.equal(JSON.stringify(d), before);
});

test('S6 publication preserves frozen reports, advances delivery assessment, and keeps adoption attached to measured source groups', () => {
  const d = data('obj-export'), first = d.rounds[0];
  first.metrics = { ...first.metrics, items: [...first.metrics.items, { id: 'quality.strict', dir: 'up' }] };
  first.runs[0].metrics['quality.strict'] = 0.99;
  const compared = comparison(d, first);
  freezeOriginalReport(d, first, now, compared);
  const baseline = exportCycle(d, first, policy);
  assert.equal(baseline.report.assessmentAtReport.delivery.revision, 1);
  first.report = { verdict: 'tune', summary: 'Reevaluation report', compare: compared };
  first.deliveryReviews = [{ at: now + 1000, reason: 'Average limit', criterion: {
    ...scale.delivery, limits: [{ stat: 'avg', dir: 'down', threshold: 30 }],
  } }];
  freezeOriginalReport(d, first, now + 1000, compared);
  recordAdoption(d, 1, 'measured', { id: 'v3', parent: 'v2' }, 'v1', 'manual_adoption', now + 500);
  recordAdoption(d, 1, 'measured', { id: 'v3', parent: 'v2' }, 'v3', 'manual_adoption', now + 501);
  recordAdoption(d, 1, 'does-not-exist', { id: 'v4' }, 'v3', 'manual_adoption', now + 502);
  const result = exportCycle(d, first, policy);
  assert.deepEqual(result.facts.groups[0].runs[0].curves[0].points[0], { at: 8, values: { qps: 100, avg: 12, p99: 20 } });
  assert.equal(result.assessment.delivery.revision, 2);
  assert.deepEqual(result.report, baseline.report);
  assert.equal(result.assessment.groups[1].keyMetrics[0].mean, 200);
  assert.deepEqual(result.adoptionDecisions, [{
    decisionId: 'adopt-1', sequence: 1, mode: 'manual_adoption', decidedAt: new Date(now + 500).toISOString(),
    sourceGroupId: 'measured', adoptedVersionId: 'v3', adoptedVersionParentId: 'v2', previousVersionId: 'v1',
  }]);
  assert.equal(result.facts.groups[1].versionId, 'v2');
  assert.equal(result.facts.groups[0].runs[0].metrics['quality.strict'], 0.99);
  assert.ok(result.facts.metricScale.metrics.some(item => item.key === 'quality.strict'));
  assert.equal(Object.hasOwn(result.facts.groups[0].labels, 'method'), false);
  assert.equal(result.facts.groups[1].name, '实验 2');
  assert.ok(!JSON.stringify(result).match(/private[-/]|9e9|9000000000|secretMetric|secretCurve/));
});

test('S6 owner grants scope both MCP transports, enforce rotation and revocation, and bind digests to root CAS', async () => {
  const f = fixture();
  await f.seed();
  const id = await f.newObjective();
  const secondId = await f.newObjective({ statement: 'Another scope' });
  await f.update(s => {
    const base = data(id);
    // Keep both cycles closed here to avoid exercising startup reconciliation in this transport test.
    base.rounds[1].state = 'aborted';
    Object.assign(s.experiments[id], base);
  });
  const plugin = f.start();
  const root = () => f.storage.get(ownerKey('owner-a'));
  const rpc = async (token, method, params, id = undefined) => {
    const response = await plugin.webhook.handle({ contributionId: 'rsi-export-mcp', request: {
      method: 'POST', headers: { 'x-rsi-export-token': token, 'mcp-protocol-version': '2025-03-26' },
      body: { jsonrpc: '2.0', method, params, ...(id === undefined ? {} : { id }) },
    } });
    assert.equal(response.headers['mcp-session-id'], undefined);
    return { ...response, payload: response.body && JSON.parse(response.body) };
  };
  const call = (token, input) => rpc(token, 'tools/call', { name: 'rsi_export', arguments: input }, 4);
  const native = (input, ctx) => plugin.actions['rsi.export'](input, ctx);
  const grantRequest = { op: 'exportAuthorize', objectiveId: id, expiresAt: Date.now() + 60_000,
    catIds: ['reader'], publicText: policy.text, publicLabels: policy.labels };
  assert.equal((await rpc('garbage', 'initialize', {}, 1)).status, 403);
  assert.equal((await f.act(grantRequest, {}, { active: false })).status, 403);
  assert.equal((await f.act(grantRequest, {}, { userId: 'owner-b' })).status, 404);
  assert.equal((await native(args(id, { index: {} }), members('evaluate-id'))).status, 403);
  const issued = await f.act(grantRequest);
  assert.equal(issued.status, 200, JSON.stringify(issued.payload));
  const { token, sourceId } = issued.payload;
  const before = await root(), stableStorage = await f.storage.list();
  assert.ok(!JSON.stringify(stableStorage).includes(token));
  assert.equal((await rpc(token, 'initialize', { protocolVersion: '2025-03-26' }, 1)).payload.result.protocolVersion, '2025-03-26');
  assert.equal((await rpc(token, 'notifications/initialized', {})).status, 202);
  assert.deepEqual((await rpc(token, 'tools/list', {}, 2)).payload.result.tools.map(tool => tool.name), ['rsi_export']);
  const full = (await call(token, args(id, { index: {} }))).payload.result.structuredContent;
  assert.equal(full.sourceId, sourceId);
  assert.equal(full.sourceRevision, before.value.seq);
  assert.notEqual(full.sourceRevision, before.revision);
  assert.deepEqual(full.index, { cycles: [1, 2].map(cycle => ({ cycle, revision: full.sourceRevision })),
    explorations: [{ explorationId: 'exp-test', revision: full.sourceRevision }], adoptionSequence: 0 });
  assert.deepEqual(await native(args(id, { index: {} }), members('reader')), full);
  assert.equal((await native(args(id, { index: {} }), members('reader', 'owner-b'))).status, 403);
  assert.equal((await call(token, args(secondId, { index: {} }))).status, 403);
  for (const selector of [{}, { cycle: 1, index: {} }, { cycle: 0 }, { index: { sinceRevision: -1 } }, { cycle: 1, extra: true }])
    assert.equal((await call(token, args(id, selector))).status, 400);
  assert.equal((await call(token, args(id, { cycle: 9 }))).status, 404);
  assert.equal((await call(token, args(id, { index: { sinceRevision: full.sourceRevision + 1 } }))).status, 409);
  const cycle = (await call(token, args(id, { cycle: 1 }))).payload.result.structuredContent;
  assert.equal(cycle.report.assessmentAtReport, null, 'a pre-S6 report has no frozen assessment');
  assert.equal(cycle.report.recordedAt, null);
  const ownerRead = await f.view({ view: 'export', schemaVersion: '1', objectiveId: id, cycle: '1' });
  assert.deepEqual(ownerRead.payload, cycle);
  const probe = (await call(token, args(id, { explorationId: 'exp-test' }))).payload.result.structuredContent;
  assert.deepEqual(probe.facts.links, [{ kind: 'report', title: 'Public report', url: 'https://git.example/rsi#L5' }]);
  assert.equal(probe.facts.change, '');
  assert.deepEqual(probe.facts.observations, [{ label: 'Latency', value: 40, unit: 'ms' }]);
  assert.deepEqual(probe.facts.validationRefs, [{ cycle: 1, groupId: 'measured', armNo: 2 }]);
  assert.deepEqual([probe.assessment, probe.report, probe.adoptionDecisions], [null, null, []]);
  assert.deepEqual(await root(), before);
  assert.deepEqual(await f.storage.list(), stableStorage);

  await f.update(s => { s.experiments[id].rounds[0].runs[0].log = 'new private log'; });
  const since = () => call(token, args(id, { index: { sinceRevision: full.sourceRevision } }));
  assert.deepEqual((await since()).payload.result.structuredContent.index, { cycles: [], explorations: [], adoptionSequence: 0 });

  await f.update(s => {
    const d = s.experiments[id];
    d.explorations[0].state = 'voided';
    recordAdoption(d, 1, 'measured', { id: 'v3', parent: 'v2' }, 'v1', 'manual_adoption', now);
  });
  const after = (await since()).payload.result.structuredContent;
  assert.deepEqual(after.index, { cycles: [{ cycle: 1, revision: after.sourceRevision }],
    explorations: [{ explorationId: 'exp-test', revision: after.sourceRevision }], adoptionSequence: 1 });
  const unchanged = (await call(token, args(id, { index: { sinceRevision: after.sourceRevision } }))).payload.result.structuredContent;
  assert.deepEqual(unchanged.index, { cycles: [], explorations: [], adoptionSequence: 1 });

  const realCAS = f.storage.compareAndSet;
  let attempts = 0;
  f.storage.compareAndSet = async (key, expected, value) => {
    if (key === ownerKey('owner-a') && ++attempts === 1) return { applied: false };
    return realCAS(key, expected, value);
  };
  const rotated = (await f.act(grantRequest)).payload;
  assert.equal(attempts, 2);
  assert.equal(rotated.sourceId, sourceId);
  assert.notEqual(rotated.token, token);
  assert.equal((await call(token, args(id, { cycle: 1 }))).status, 403);
  assert.equal((await call(rotated.token, args(id, { cycle: 1 }))).status, 200);
  assert.equal((await f.act({ op: 'exportRevoke', objectiveId: id })).status, 200);
  assert.equal((await call(rotated.token, args(id, { cycle: 1 }))).status, 403);
  assert.equal((await native(args(id, { index: {} }), members('reader'))).status, 403);
  await plugin.stop();
});

test('S6 declares the POST resource as an anonymous, credential-gated webhook', () => {
  const manifest = parse(readFileSync(new URL('../plugin.yaml', import.meta.url), 'utf8'));
  const hook = manifest.contributions.find(item => item.id === 'rsi-export-mcp');
  assert.deepEqual(hook, { type: 'webhook', id: 'rsi-export-mcp', path: 'rsi/export-mcp', methods: ['POST'], verificationSecretRef: 'exportToken' });
  assert.ok(manifest.configuration.some(item => item.key === hook.verificationSecretRef && item.kind === 'secret' && item.hidden));
});
