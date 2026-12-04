import assert from 'node:assert/strict';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { copyFile, access, mkdir, mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import plugin from '../dist/index.js';
import { ownerKey, readState } from '../dist/backend.js';
import { executionParameters, fingerprint } from '../dist/parameters.js';
import { retain } from '../dist/store.js';
import { pollGraceWindowMs, quote } from '../dist/runs.js';

const clone = (value) => value === undefined ? undefined : JSON.parse(JSON.stringify(value));
const script = `
import {readFile,writeFile,mkdir,rm,appendFile} from 'node:fs/promises';
const [configFile,run,seed]=process.argv.slice(2);
const config=JSON.parse(await readFile(configFile,'utf8'));
const lock=process.cwd()+'/active-run';
await mkdir(lock);
try {
 await writeFile(run+'/pid',String(process.pid));
 if(config.logDir) await mkdir(run+'/rsi.log');
 await appendFile('starts',run+'\\n');
 if(config.holdForRelease) {
  for(let attempt=0;attempt<250;attempt++) {
   if(await readFile('release-run','utf8').catch(()=>'')) break;
   await new Promise(r=>setTimeout(r,20));
  }
 }
 if(config.slow) await new Promise(r=>setTimeout(r,30000));
 // Attempts are counted outside the run directory: a retry starts in an empty one.
 const counter=process.cwd()+'/attempts-'+run.split('/').slice(-2).join('-');
 const attempt=await readFile(counter,'utf8').then(Number,()=>0)+1;
 await writeFile(counter,String(attempt));
 if(config.fail==='always'||config.fail==='once'&&attempt===1) {process.exitCode=7;}
 else await writeFile(run+'/metrics.json',JSON.stringify({metrics:{score:Number(seed)+(config.delta||0)},dataBlocks:config.reportData}));
} finally {await rm(lock,{recursive:true,force:true});}
`;

async function until(read, predicate, description = 'state transition') {
  const end = performance.now() + 60000;
  while (performance.now() < end) { const value = await read(); if (predicate(value)) return value; await delay(100); }
  assert.fail(`Timed out: ${description}`);
}

async function fixture(t) {
  const project = await mkdtemp(join(tmpdir(), 'rsi phase2-'));
  await writeFile(join(project, 'simulate.mjs'), script);
  for (const file of ['experiment.py', 'async-executor.sh']) await copyFile(new URL(`fixtures/${file}`, import.meta.url), join(project, file));
  const entries = new Map(), threads = [{ id: 'source', projectRef: project, lastActiveAt: 100 }], sends = [], subscriptions = [], unsubscriptions = [];
  let revision = 0, activation, sendHook;
  const storage = {
    async list() { return clone(Object.fromEntries(entries)); },
    async get(key) { return clone(entries.get(key)); },
    async compareAndSet(key, expected, value) {
      // The Host refuses a value over 1 MiB (plugin-private-storage.ts).
      if (Buffer.byteLength(JSON.stringify(value)) > 1024 * 1024) throw new TypeError('plugin storage value exceeds 1048576 bytes');
      if ((entries.get(key)?.revision ?? null) !== expected) return { applied: false };
      entries.set(key, { revision: ++revision, value: clone(value) }); return { applied: true };
    },
    async delete(key) { return { deleted: entries.delete(key) }; },
  };
  const host = { pluginInstanceId: 'rsi-live-test', storage, dataPath: join(project, 'plugin-data'),
    log(_level, message, fields) { assert.fail(`${message}: ${JSON.stringify(fields)}`); },
    threads: {
      async list({ before, limit } = {}) { const offset = before ? threads.findIndex((t) => t.id === before.id) + 1 : 0; return clone(threads.slice(offset, offset + (limit || 100))); },
      async get(id) { return clone(threads.find((t) => t.id === id) || null); },
      async create(input) {
        if (typeof input.title !== 'string' || !input.title.trim() || input.title.length > 200) throw new Error('invalid_member_thread_title');
        const thread = { ...input, id: `objective-thread-${threads.length}`, lastActiveAt: 99 }; threads.push(thread); return clone(thread);
      },
    },
    messaging: {
      async subscribe(input) { subscriptions.push(input); },
      async unsubscribe(input) { unsubscriptions.push(input); },
      async send(input) {
        let sent = sends.find((s) => s.idempotencyKey === input.idempotencyKey);
        if (!sent) { sent = { ...input, messageId: `message-${sends.length}` }; sends.push(sent); if (sendHook) await sendHook(sent); }
        return { messageId: sent.messageId };
      },
    },
  };
  const start = () => activation = plugin.create().start(host);
  start();
  const owner = { kind: 'owner-http-request', pluginInstanceId: host.pluginInstanceId, userId: 'owner', assertCurrent: async () => {} };
  const http = async (method, body, query) => {
    const response = await activation.actions[method === 'GET' ? 'rsi.view' : 'rsi.act']({ request: { method, body, query } }, undefined,
      { ...owner, operation: method === 'GET' ? 'read' : 'write' });
    return { status: response.status, ...JSON.parse(response.body) };
  };
  const read = async () => (await readState(storage, ownerKey('owner')))?.value;
  // The suite runs at any hour: the night decides nothing by itself unless a test asks for it.
  const create = async (extra = {}) => {
    const before = new Set(Object.keys((await read())?.experiments || {}));
    const result = await http('POST', { op: 'new', project: '', thread: 'source', threadMode: 'new', statement: 'Improve a measured score', prepare: 'codex', evaluate: 'cat-b5ddoo9l',
      cats: [{ id: 'codex', name: '砚砚', model: 'gpt-5.6-sol', handle: '@codex', on: true }, { id: 'cat-b5ddoo9l', name: '小狸', model: 'k3.1', handle: '@kimi', on: true }], auto: 'none', ...extra });
    assert.equal(result.status, 200, JSON.stringify(result));
    assert.deepEqual(result.acts?.map((a) => a.act), ['thread', 'open'], JSON.stringify(result));
    const state = await read(), d = Object.values(state.experiments).find((d) => d.objective.projectPath === project && !before.has(d.objective.id));
    return { id: d.objective.id, thread: result.acts[0].args.id, result };
  };
  const tool = (method, input, catId, threadId, invocationId = `${catId}-turn`) => activation.actions[`rsi.${method}`](input,
    { catId, threadId, userId: 'owner', invocationId, assertCurrent: async () => {} });
  const commands = { preflight: 'test -f simulate.mjs', submit: `'${process.execPath}' simulate.mjs {config} {run} {seed}`, collect: '{run}/metrics.json' };
  // Members submit every step they are working on (first submissions and redos), then the user confirms what changed.
  async function prepare(objective, plan = { groups: [{ id: 'control', label: 'Control', vars: { delta: 0 }, control: true }, { id: 'change', label: 'Change', vars: { delta: 1 } }], seeds: [11, 23] }, options = {}) {
    for (let guard = 0; guard < 12; guard++) {
      const d = (await read()).experiments[objective.id];
      if (d.plan.every((p) => d.steps[p.k] && !d.steps[p.k].stale)) break;
      const [section, execution] = Object.entries(d.exec).find(([, e]) => e.state === 'started');
      const task = await tool('task', {}, execution.by, objective.thread);
      const step = task.steps.find((s) => s.section === section);
      assert.ok(step?.ask); assert.ok(step.items.every((i) => i.meaning && i.format && i.example));
      const result = await tool('submit', { step: step.step, items: (step.examples ? step.examples.map((x) => ({ id: `own-${x.id}`, title: `Own ${x.title}` })) : step.items.filter((i) => !i.userOwned)).map((i) => ({ id: i.id, title: i.title, value: `Observed ${i.title}` })),
        unknowns: '', next: '', ...(section === 'run' ? { window: options.window || '20:00–08:00' } : {}), ...(section === 'rules' ? { metrics: options.metrics || { version: 'E1', items: [{ id: 'score', name: 'Score', how: 'metrics.score', dir: 'up' }] } } : {}),
        ...(section === 'design' ? { upcoming: plan, ...(options.specification ? { specification: options.specification } : {}) } : section === 'baseline' && options.baselinePlan ? { upcoming: options.baselinePlan } : {}) }, execution.by, objective.thread);
      assert.equal(result.ok, true, JSON.stringify(result));
      if (section === 'run') {
        assert.equal(result.state, 'awaiting-preflight');
        assert.equal((await tool('executor', commands, execution.by, objective.thread)).state, 'probing');
        await until(read, (s) => s.experiments[objective.id].steps.run, 'preflight and pending submission');
      }
    }
    let d = (await read()).experiments[objective.id];
    assert.ok(d.plan.every((p) => d.steps[p.k]));
    for (const item of d.prep.filter((p) => p.neededFrom === 'human' && p.state !== 'confirmed')) {
      assert.equal((await http('POST', { op: 'prep', objective: objective.id, id: item.id, action: 'confirm' }, { project })).status, 200);
    }
  }
  async function initialize(objective, plan, options) {
    await prepare(objective, plan, options);
    assert.equal((await read()).experiments[objective.id].objective.state, 'ready');
  }
  t.after(async () => { await activation.stop(); await rm(project, { recursive: true, force: true }); });
  return { project, host, storage, sends, subscriptions, unsubscriptions, threads, http, read, create, tool, prepare, initialize, commands, start,
    activation: () => activation, onSend(fn) { sendHook = fn; } };
}

test('host projects, current-thread dialog selection, real threads and exact wakes preserve demo behavior', async (t) => {
  const f = await fixture(t);
  const home = await f.http('GET', undefined, { view: 'home' });
  assert.equal(home.projects[0].id, f.project); assert.equal(home.projects[0].name, basename(f.project)); assert.equal(home.projects[0].exp, true);
  assert.equal(home.projects.length, 7);
  const objective = await f.create();
  assert.deepEqual(objective.result.acts, [{ act: 'thread', args: { id: objective.thread } }, { act: 'open', args: { ref: 'plugin:official.rsi/rsi.panel' } }]);
  // A woken member gets a brief pointer to the registered `rsi` skill and native `rsi_task({})` tool (not hardcoded plugin_call boilerplate).
  assert.ok(f.sends.some((x) => x.wake && x.payload.elements[0].payload.text.includes('rsi skill') && x.payload.elements[0].payload.text.includes('rsi_task({})')));
  assert.equal(f.threads.at(-1).projectRef, f.project);
  assert.deepEqual(f.threads.at(-1).participants, ['codex', 'cat-b5ddoo9l']);
  assert.equal((await f.read()).experiments[objective.id].objective.projectPath, f.project);
  assert.equal(f.sends.length, 3);
  assert.deepEqual(f.sends.filter((s) => s.wake).map((s) => s.wake), [{catId:'cat-b5ddoo9l',exact:true},{catId:'codex',exact:true}]);
  assert.ok(f.sends.filter((s) => s.wake).every((s) => s.payload.elements[0].payload.text.includes('rsi_task')));
  assert.ok(f.subscriptions.some((s) => s.threadId === objective.thread && s.method === 'rsi.delivery'));
  assert.equal((await f.http('POST', { op: 'new', project: '', thread: 'missing', statement: 'x', prepare: 'a', evaluate: 'b' })).status, 400);
  assert.equal((await f.http('POST', { op: 'new', project: 'cartpole', projectPath: '/ignored-owner-input', statement: 'Demo', prepare: 'a', evaluate: 'b' })).status, 200);
  assert.equal(f.sends.length, 3); assert.equal(f.threads.length, 2);
});

const textOf = (send) => send.payload.elements[0].payload.text;
const creationCard = (f) => textOf(f.sends.find((s) => s.payload.elements.some((e) => e.kind === 'rich_block' && e.payload.title.startsWith('新评估项'))));
// The first word of a wake's last line: who it hands the work to.
const handedTo = (f) => f.sends.filter((s) => s.wake).map((s) => textOf(s).split('\n').at(-1).split(' ')[0]);

test('messages mention a member by its handle at a line start, like any routing message, never by @nickname', async (t) => {
  const f = await fixture(t); await f.create();
  const card = creationCard(f).split('\n');
  for (const line of ['@codex 负责准备', '@kimi 负责评估', '@codex 负责治理执行（按你选的方向出新版本）']) assert.ok(card.includes(line), card.join('\n'));
  assert.doesNotMatch(card.join('\n'), /@砚砚|@小狸/);
  assert.deepEqual(handedTo(f), ['@kimi', '@codex']);
});

test('a member without a handle is named without @; saving the members with the same roles fills the handles in', async (t) => {
  const f = await fixture(t), o = await f.create({ cats: [{ id: 'codex', name: '砚砚', model: 'gpt-5.6-sol', on: true }, { id: 'cat-b5ddoo9l', name: '小狸', model: 'k3.1', on: true }] });
  assert.ok(creationCard(f).split('\n').includes('砚砚 负责准备') && !creationCard(f).includes('@'), creationCard(f));
  assert.deepEqual(handedTo(f), ['小狸', '砚砚']);
  assert.ok((await f.read()).experiments[o.id].members.every((m) => !('handle' in m)));
  const sent = f.sends.length;
  assert.equal((await f.http('POST', { op: 'members', objective: o.id, prepare: 'codex', evaluate: 'cat-b5ddoo9l', iterate: 'codex',
    cats: [{ id: 'codex', name: '砚砚', model: 'gpt-5.6-sol', handle: '@codex', on: true }, { id: 'cat-b5ddoo9l', name: '小狸', model: 'k3.1', handle: '@kimi', on: true }] })).status, 200);
  assert.deepEqual((await f.read()).experiments[o.id].members.map((m) => [m.role, m.handle]), [['prepare', '@codex'], ['evaluate', '@kimi'], ['iterate', '@codex']]);
  // Nobody changed roles, so nothing is announced; the next step handed on mentions the handle.
  assert.equal(f.sends.length, sent);
  assert.equal((await f.http('POST', { op: 'initRetry', objective: o.id, k: 'goal', force: true })).status, 200);
  assert.equal(handedTo(f).at(-1), '@kimi');
});

test('tools enforce caller, dependencies, complete input and owner CAS without delivering rejected writes', async (t) => {
  const f = await fixture(t), o = await f.create();
  assert.equal((await f.tool('task', {}, 'outsider', o.thread)).status, 403);
  assert.equal((await f.tool('task', {}, 'codex', 'wrong-thread')).status, 404);
  assert.ok((await f.tool('submit', {step:2,items:[]}, 'codex', o.thread)).error);
  const task = await f.tool('task', {}, 'cat-b5ddoo9l', o.thread);
  const items = task.steps[0].items.filter((i) => !i.userOwned).map((i) => ({id:i.id,value:'Observed'}));
  assert.ok((await f.tool('submit', {step:1,items:items.slice(1)}, 'cat-b5ddoo9l', o.thread)).error);
  const cas = f.storage.compareAndSet, before = await f.read(), sent = f.sends.length;
  f.storage.compareAndSet = async () => ({applied:false});
  assert.equal((await f.tool('submit', {step:1,items}, 'cat-b5ddoo9l', o.thread)).status, 409);
  assert.deepEqual(await f.read(), before); assert.equal(f.sends.length, sent);
  f.storage.compareAndSet = cas;
  assert.equal((await f.tool('submit', {step:1,items}, 'cat-b5ddoo9l', o.thread)).ok, true);
  const prepare = await f.tool('task', {}, 'codex', o.thread);
  const scope = prepare.steps[0];
  assert.deepEqual(scope.items, []); assert.ok(scope.itemsAreYours && scope.examples.length);
  { const r = await f.tool('submit',{step:2,items:scope.examples.map((x)=>({id:`own-${x.id}`,title:`Own ${x.title}`,value:'Scope'}))},'codex',o.thread); assert.equal(r.ok,true); }
  assert.ok((await f.read()).experiments[o.id].prep.filter((p)=>p.section==='scope').every((p)=>p.title.startsWith('Own ') && p.state==='submitted'));
  const rules = await f.tool('task', {}, 'cat-b5ddoo9l', o.thread);
  assert.ok(rules.steps[0].deps.every((d)=>d.version===1 && d.items.length));
  const invalidGuard = await f.tool('submit', {step:4, items:rules.steps[0].examples.map((x)=>({id:`own-${x.id}`,title:`Own ${x.title}`,value:'metric'})), metrics:{version:'E1',items:[{id:'score',name:'Score',how:'score',dir:'up'},{id:'cost',name:'Cost',how:'cost',dir:'down',guard:true}]}}, 'cat-b5ddoo9l', o.thread);
  assert.match(invalidGuard.error, /finite threshold/);
  const conflictingThresholds = await f.tool('submit', {step:4, items:rules.steps[0].examples.map((x)=>({id:`own-${x.id}`,title:`Own ${x.title}`,value:'metric'})), metrics:{version:'E1',items:[{id:'score',name:'Score',how:'score',dir:'up',minDelta:1,margin:1}]}}, 'cat-b5ddoo9l', o.thread);
  assert.match(conflictingThresholds.error, /不能同时.*minDelta.*margin/);
  assert.equal((await f.read()).experiments[o.id].steps.rules, undefined);
  await f.http('POST',{op:'prep',objective:o.id,id:'cp-good',action:'edit',note:'',value:'New criterion'},{project:f.project});
  assert.equal((await f.tool('submit',{step:4,items:rules.steps[0].items.map((i)=>({id:i.id,value:'metric'}))},'cat-b5ddoo9l',o.thread)).status,409);
  const revised = await f.tool('task', {}, 'cat-b5ddoo9l', o.thread);
  assert.notEqual(revised.steps[0].executionId, rules.steps[0].executionId);
  assert.equal(revised.steps[0].deps[0].version, 2);
});

test('three real cycles execute groups × seeds serially, render measured runs, conclude, decide and use new versions', async (t) => {
  const f = await fixture(t), o = await f.create(); await f.initialize(o);
  for (let n = 1; n <= 3; n++) {
    const started = await f.http('POST', { op: 'runCycle', objective: o.id }, {project:f.project});
    assert.equal(started.status, 200, JSON.stringify(started));
    assert.ok((await f.http('POST',{op:'runCycle',objective:o.id})).error);
    const state = await until(f.read, (s) => s.experiments[o.id].rounds.at(-1)?.state === 'evaluating');
    const round = state.experiments[o.id].rounds.at(-1);
    assert.equal(round.n, n); assert.equal(round.runs.length, 4);
    assert.ok(round.runs.every((r) => r.state === 'done' && r.retries === 0));
    const ordered = [...round.runs].sort((a,b) => a.start - b.start);
    for (let i=1;i<ordered.length;i++) assert.ok(ordered[i].start >= ordered[i-1].end);
    const task = await f.tool('task', {}, 'cat-b5ddoo9l', o.thread);
    assert.equal(task.evaluate.runs.length, 4); assert.equal(task.projectPath, f.project);
    assert.ok(f.sends.some((s)=>s.wake?.catId==='cat-b5ddoo9l' && s.payload.elements[0].payload.text.includes(`第 ${n} 周期跑完`)));
    const page = await f.http('GET',undefined,{view:'exp',project:f.project,pick:`obj:${o.id}`});
    assert.equal(page.cycle.runs.length,4); assert.equal(page.cycle.runs[0].metricRows[0].k,'Score');
    // A real objective's policy shows what its cycles use, not the demo template's.
    if (n===1) { assert.equal(page.policy.seeds,2); assert.deepEqual(page.policy.vars,[{name:'delta',values:['1']}]); assert.equal(page.policy.autoText.t,'rsi.exp.pol.manual'); }
    // While the evaluator works, the notice says whose conclusion the page waits for.
    assert.equal(page.next.k,'evaluating'); assert.equal(page.next.v,round.version); assert.ok(page.next.by);
    assert.ok(page.cycle.runs.every((r)=>typeof r.durationSeconds==='number'));
    assert.equal((await f.tool('conclude',{cycle:n,verdict:'tune',findings:['Measured improvement'],options:[{k:'lower',title:'Lower rate',why:'Try a smaller update',cites:task.evaluate.library.map((d)=>d.id)}]},'codex',o.thread)).status,403);
    assert.equal((await f.tool('conclude',{cycle:n,verdict:'tune',findings:['Measured improvement'],options:[{k:'lower',title:'Lower rate',why:'Try a smaller update',...(n===2?{kind:'code'}:{}),cites:task.evaluate.library.map((d)=>d.id)}]},'cat-b5ddoo9l',o.thread)).ok,true);
    const concluded=await f.http('GET',undefined,{view:'exp',project:f.project,pick:`obj:${o.id}`});
    assert.equal(concluded.cycle.waiting,true); assert.equal(concluded.cycle.report.directions[0].id,'lower');
    // A direction is labelled only with the kind its member declared.
    assert.equal(concluded.cycle.report.directions[0].kind,n===2?'code':undefined);
    assert.ok(f.sends.some((s)=>s.payload.elements.some((e)=>e.kind==='rich_block' && e.payload.kind==='card' && e.payload.title.includes(`第 ${n} 周期结论`))));
    if(n===3) break;
    assert.equal((await f.http('POST',{op:'expDecide',objective:o.id,n,pick:'direction',directionId:'lower'},{project:f.project})).status,200);
    if (n === 1) {
      assert.equal((await f.read()).experiments[o.id].candidate.cycle,1);
    } else {
      assert.ok((await f.http('POST',{op:'runCycle',objective:o.id})).error);
      // Until the version arrives, the notice says who prepares it and for which direction.
      const asked=await f.http('GET',undefined,{view:'exp',project:f.project,pick:`obj:${o.id}`});
      assert.equal(asked.next.k,'version'); assert.equal(asked.next.v,'Lower rate'); assert.ok(asked.next.by);
      const taskVersion=await f.tool('task',{},'codex',o.thread); assert.equal(taskVersion.version.title,'Lower rate');
      await writeFile(join(f.project, 'next-config.json'), JSON.stringify({delta:10}));
      assert.equal((await f.tool('version',{change:'Delta 10',config:'next-config.json'},'codex',o.thread)).version,'v3');
    }
  }
  const d=(await f.read()).experiments[o.id];
  assert.equal(d.rounds.length,3); assert.equal(d.versions.length,3);
  // A cycle belongs to the version it tests: cycles 1–2 try and confirm a variable on v1, cycle 3 tests v3 against v2.
  assert.deepEqual(d.rounds.map((r)=>r.version),['v1','v1','v3']);
  assert.equal(d.objective.currentVersion,'v2');
  assert.equal(d.rounds[1].confirmation.status,'confirmed');
  // The adoption names the interval in short numbers.
  const adopted=d.messages.find((m)=>m.body.includes('确认赢家，采用 v2'));
  assert.match(adopted.body,/确认赢家，采用 v2：\d+(\.\d{1,4})? ± (\d+(\.\d{1,4})?|无法估计)。/);
  assert.equal(d.rounds[1].runs.find((r)=>r.group==='change'&&r.seed===24).metrics.score,25);
  assert.equal(d.rounds[2].runs.find((r)=>r.group==='change'&&r.seed===26).metrics.score,36);
  assert.equal(d.rounds[2].runs.find((r)=>r.group==='control'&&r.seed===26).metrics.score,27);
  assert.equal((await readFile(join(f.project,'starts'),'utf8')).trim().split('\n').length,12);
});

test('non-zero submit retries once, invokes run-scoped cancel before retry, then persists failures and sends a failure card', async (t) => {
  const f=await fixture(t),o=await f.create({ repair: '0' });
  const cancelled=join(f.project,'retry-cancel.log');
  f.commands.cancel=`node -e "require('fs').appendFileSync(process.argv[1], process.argv[2] + '\\n')" "${cancelled}" {run}`;
  await f.initialize(o,{groups:[{id:'once',label:'Retry succeeds',vars:{fail:'once'}},{id:'always',label:'Fails twice',vars:{fail:'always'}}],seeds:[1,2]});
  await f.http('POST',{op:'runCycle',objective:o.id});
  const state=await until(f.read,(s)=>s.experiments[o.id].rounds[0]?.state==='evaluating');
  const runs=state.experiments[o.id].rounds[0].runs;
  assert.ok(runs.filter((r)=>r.group!=='control').every((r)=>r.retries===1));
  assert.ok(runs.filter((r)=>r.group==='control').every((r)=>r.retries===0));
  assert.ok(runs.filter((r)=>r.group==='once').every((r)=>r.state==='done'));
  assert.ok(runs.filter((r)=>r.group==='always').every((r)=>r.state==='failed'&&r.error.raw.includes('exited 7')));
  assert.equal((await readFile(cancelled,'utf8')).trim().split('\n').length,6);
  assert.equal(f.sends.filter((s)=>s.payload.elements[0].payload.text.includes('运行失败（已重试一次）')).length,2);
});

test('exit-0 preflight with multi-line NDJSON diagnostic stdout proceeds to submit instead of throwing JSON parse error', async (t) => {
  const f=await fixture(t),o=await f.create();
  f.commands.preflight=`node -e "console.log(JSON.stringify({npu:4,aicore:0})); console.log(JSON.stringify({npu:5,aicore:0}));"`;
  await f.initialize(o,{groups:[{id:'control',label:'Control',vars:{},control:true}],seeds:[5]});
  const run=(await execute(f,o)).runs[0];
  assert.equal(run.state,'done',JSON.stringify(run.error));
  assert.equal(run.error,null);
});

test('re-running Step 3 executor probe executes preflight in currentVersion worktree when currentVersion has a commit', async (t) => {
  const f = await fixture(t);
  await writeFile(join(f.project, '.gitignore'), 'runs/\nplugin-data/\nstarts\nactive-run/\n');
  git(f.project, 'init', '-b', 'main'); git(f.project, 'config', 'user.name', 'Fixture'); git(f.project, 'config', 'user.email', 'fixture@example.invalid');
  git(f.project, 'add', '.'); git(f.project, 'commit', '-m', 'Baseline fixture');
  const o = await f.create();
  await f.initialize(o, { groups: [{ id: 'control', label: 'Control', vars: {}, control: true }], seeds: [1] });
  const wt = join(f.project, '..', `probe-wt-${Date.now()}`);
  git(f.project, 'worktree', 'add', '-b', 'feat/probe-worktree-test', wt, 'HEAD');
  t.after(() => { try { git(f.project, 'worktree', 'remove', '--force', wt); } catch {} });
  await writeFile(join(wt, 'only-in-version.sh'), '#!/bin/sh\necho \'{"ok":true}\'\n');
  git(wt, 'add', 'only-in-version.sh'); git(wt, 'commit', '-m', 'add version-only preflight');
  const commit = git(wt, 'rev-parse', 'HEAD');
  await retain(f.storage, ownerKey('owner'), (state) => {
    const d = state.experiments[o.id];
    d.versions.push({ id: 'v2', commit, config: 'config.json', vars: {} });
    d.objective.currentVersion = 'v2';
  });
  await f.http('POST', { op: 'initStepRefresh', objective: o.id, k: 'run' }, { project: f.project });
  const by = (await f.read()).experiments[o.id].exec.run.by;
  await f.tool('task', {}, by, o.thread);
  const res = await f.tool('executor', { ...f.commands, preflight: 'sh only-in-version.sh' }, by, o.thread);
  assert.equal(res.state, 'probing', JSON.stringify(res));
  const after = await until(f.read, (s) => s.experiments[o.id].executor.state !== 'probing');
  assert.equal(after.experiments[o.id].executor.state, 'passed', JSON.stringify(after.experiments[o.id].executor.probe));
});

test('preflight failure skips cancel and verbose cancel on submit failure never evicts submit log', async (t) => {
  const f = await fixture(t), o1 = await f.create({ repair: '0' });
  const cancelled = join(f.project, 'pre-cancel.log');
  f.commands.cancel = `node -e "require('fs').appendFileSync(process.argv[1],'called\\n'); console.error('CANCEL_NOISE_'.repeat(300));" "${cancelled}"`;
  await f.initialize(o1, { groups: [{ id: 'control', label: 'Control', vars: {}, control: true }], seeds: [1] });
  await retain(f.storage, ownerKey('owner'), (state) => {
    state.experiments[o1.id].executor.commands.preflight = 'echo PREFLIGHT_BOOM_MARKER && exit 2';
  });
  const preRun = (await execute(f, o1)).runs[0];
  assert.equal(preRun.state, 'failed');
  assert.match(preRun.log, /PREFLIGHT_BOOM_MARKER/);
  await assert.rejects(access(cancelled));

  const o2 = await f.create({ repair: '0' });
  await f.initialize(o2, { groups: [{ id: 'control', label: 'Control', vars: {}, control: true }], seeds: [2] });
  await retain(f.storage, ownerKey('owner'), (state) => {
    state.experiments[o2.id].executor.commands.submit = 'echo SUBMIT_ROOT_CAUSE_MARKER && exit 9';
  });
  const subRun = (await execute(f, o2)).runs[0];
  assert.equal(subRun.state, 'failed');
  assert.match(subRun.log, /SUBMIT_ROOT_CAUSE_MARKER/);
  assert.match(subRun.log, /\[cancel\]/);
});

test('collect stdout larger than 16KB parses cleanly without truncating JSON', async (t) => {
  const f = await fixture(t), o = await f.create();
  f.commands.collect = `node -e "console.log(JSON.stringify({ pad: 'x'.repeat(24000), metrics: { score: 42 } }))"`;
  await f.initialize(o, { groups: [{ id: 'control', label: 'Control', vars: {}, control: true }], seeds: [7] });
  const run = (await execute(f, o)).runs[0];
  assert.equal(run.state, 'done', JSON.stringify(run.error));
  assert.equal(run.error, null);
  assert.equal(run.metrics.score, 42);
});

test('execution lifecycle uses v2 replyTo, tolerates send acknowledgement races and rejects late old-step events', async (t) => {
  const f=await fixture(t);
  f.onSend(async (s)=>{
    if(s.wake?.catId!=='codex')return;
    for(const event of [{state:'started',replyTo:s.messageId},{state:'settled',outcome:'cancelled',chainDone:true}])
      assert.deepEqual(await f.activation().deliver({kind:'execution_status',deliveryId:`delivery-${event.state}`,threadId:s.threadId,executionId:'lifecycle-scope',...event}),{deliveryId:`delivery-${event.state}`});
  });
  const o=await f.create();
  assert.equal((await f.read()).experiments[o.id].exec.scope.state,'cancelled');
  f.onSend(undefined);
  const old=(await f.read()).experiments[o.id].exec.scope.id;
  await f.http('POST',{op:'initRetry',objective:o.id,k:'scope'},{project:f.project});
  assert.notEqual((await f.read()).experiments[o.id].exec.scope.id,old);
  await f.activation().deliver({kind:'execution_status',state:'settled',outcome:'failed',chainDone:true,executionId:'lifecycle-scope',deliveryId:'old',threadId:o.thread});
  assert.equal((await f.read()).experiments[o.id].exec.scope.state,'started');
  const dispatch=f.sends.filter((s)=>s.wake?.catId==='codex').at(-1);
  await f.activation().deliver({kind:'execution_status',state:'started',replyTo:dispatch.messageId,executionId:'new-exec',deliveryId:'new-start',threadId:o.thread});
  await f.activation().deliver({kind:'execution_status',state:'settled',outcome:'failed',chainDone:true,executionId:'new-exec',deliveryId:'new-fail',threadId:o.thread});
  assert.equal((await f.read()).experiments[o.id].exec.scope.state,'failed');
});

test('stop kills the owned process and restart restores subscriptions with failed-retryable interrupted runs', async (t) => {
  const f=await fixture(t),o=await f.create();
  await f.initialize(o,{groups:[{id:'control',label:'Slow run',vars:{slow:true},control:true}],seeds:[1]});
  await f.http('POST',{op:'runCycle',objective:o.id});
  const running=await until(f.read,(s)=>s.experiments[o.id].rounds[0]?.runs[0]?.state==='running');
  const directory=running.experiments[o.id].rounds[0].runs[0].directory;
  const pid=await until(()=>readFile(join(directory,'pid'),'utf8').then(Number,()=>null),(p)=>p!==null,'child process start');
  await f.activation().stop();
  assert.throws(()=>process.kill(pid,0),{code:'ESRCH'});
  await rm(join(f.project,'active-run'),{recursive:true,force:true});
  const subscriptions=f.subscriptions.length;
  f.start();
  // The page says the cycle was interrupted and does not resume on its own.
  assert.equal((await f.http('GET',undefined,{view:'exp',project:f.project,pick:`obj:${o.id}`})).next.k,'resuming');
  let d=(await f.read()).experiments[o.id];
  assert.equal(d.rounds[0].state,'interrupted'); assert.equal(d.rounds[0].runs[0].state,'failed'); assert.equal(d.rounds[0].runs[0].retryable,true);
  assert.equal(f.subscriptions.length,subscriptions+1);
  await retain(f.storage, ownerKey('owner'), (state) => {
    const round = state.experiments[o.id].rounds[0];
    round.plan.groups[0].vars.slow = false;
    // Simulate an interrupted run restored with attachments from a previous attempt.
    Object.assign(round.runs[0], { dataBlocks: { kv: [{ label: 'Previous', value: 1 }] }, dataBlocksIssue: 'Previous display error' });
  });
  assert.equal((await f.http('POST',{op:'runCycle',objective:o.id})).status,200);
  d=(await until(f.read,(s)=>s.experiments[o.id].rounds[0].state==='evaluating')).experiments[o.id];
  assert.equal(d.rounds.length,1);assert.equal(d.rounds[0].runs[0].state,'done');
  assert.equal(d.rounds[0].runs[0].dataBlocks, undefined);
  assert.equal(d.rounds[0].runs[0].dataBlocksIssue, undefined);
  const status = await f.tool('status', { cycle: 1 }, 'codex', o.thread);
  assert.deepEqual(status.round.dataNodes.collect, []);
});

test('a retried run starts in an empty run directory and keeps the earlier attempt beside it', async (t) => {
  const f = await fixture(t), o = await f.create();
  // Like a training script that refuses an existing output folder, failing its first attempt.
  Object.assign(f.commands, { submit: `mkdir {run}/adapter && { test -f retried || { touch retried; exit 3; }; } && printf '{"metrics":{"score":1}}' > {run}/metrics.json` });
  await f.initialize(o, { groups: [{ id: 'control', label: 'Control', vars: {}, control: true }], seeds: [5] });
  const run = (await execute(f, o)).runs[0];
  assert.equal(run.state, 'done', JSON.stringify(run.error)); assert.equal(run.retries, 1);
  await access(join(`${run.directory}.attempt-1`, 'adapter'));
  assert.match(run.log, /attempt-1/);
});

test('a submit that runs past its limit is stopped, invokes run-scoped cancel, and retried once as an environment failure', async (t) => {
  const f = await fixture(t), o = await f.create({ repair: '0' });
  const cancelled = join(f.project, 'cancel.log');
  Object.assign(f.commands, { submit: 'sleep 30', cancel: `node -e "require('fs').appendFileSync(process.argv[1], process.argv[2] + '\\n')" "${cancelled}" {run}`, timeout: 1 });
  await f.initialize(o, { groups: [{ id: 'control', label: 'Control', vars: {}, control: true }], seeds: [5] });
  const started = Date.now(), run = (await execute(f, o)).runs[0];
  assert.equal(run.state, 'failed'); assert.equal(run.attempts.length, 2);
  assert.match(run.error.raw, /超过 1 秒没结束/);
  assert.equal((await readFile(cancelled, 'utf8')).trim().split('\n').length, 2);
  assert.ok(Date.now() - started < 20000);
});

test('the schedule resumes an interrupted cycle once; interrupted again, it waits for 跑一轮', async (t) => {
  const f = await fixture(t), o = await f.create();
  await f.initialize(o, { groups: [{ id: 'control', label: 'Slow run', vars: { slow: true }, control: true }], seeds: [1] }, { window: '每晚 20:00–08:00' });
  t.mock.timers.enable({ apis: ['Date'], now: new Date(2026, 10, 15, 22, 0).getTime() });
  const notice = async () => (await f.http('GET', undefined, { view: 'exp', project: f.project, pick: `obj:${o.id}` })).next.k;
  // The plugin stops and starts again while the run executes (a new attempt has a new process).
  let last = null;
  const interrupt = async () => {
    const running = await until(f.read, (s) => s.experiments[o.id].rounds[0]?.runs[0]?.state === 'running');
    const directory = running.experiments[o.id].rounds[0].runs[0].directory;
    last = await until(() => readFile(join(directory, 'pid'), 'utf8').then(Number, () => null), (p) => p !== null && p !== last, 'child process start');
    await f.activation().stop();
    await rm(join(f.project, 'active-run'), { recursive: true, force: true });
    f.start();
    return notice();
  };
  await f.http('POST', { op: 'runCycle', objective: o.id });
  assert.equal(await interrupt(), 'resuming');
  await f.activation().actions['rsi.tick']();
  const d = (await f.read()).experiments[o.id];
  assert.equal(d.rounds[0].state, 'running'); assert.equal(d.rounds[0].autoResumed, true);
  assert.equal(await interrupt(), 'interrupted');
  await f.activation().actions['rsi.tick']();
  assert.equal((await f.read()).experiments[o.id].rounds[0].state, 'interrupted');
});

test('a real objective whose stop target names a metric needs that metric in step 4', async (t) => {
  const f = await fixture(t), o = await f.create({ target: 'accuracy ≥ 0.45' });
  await assert.rejects(f.initialize(o), /指标「accuracy」不在量尺里/);
  const g = await fixture(t), p = await g.create({ target: 'accuracy ≥ 0.45' });
  await g.initialize(p, undefined, { window: '每晚 20:00–08:00', metrics: { version: 'E1', items: [{ id: 'accuracy', name: 'Accuracy', how: 'metrics.json 的 accuracy', dir: 'up', guard: false }] } });
  const s = await g.read(), objective = s.objectives[g.project].find((x) => x.id === p.id);
  assert.equal(objective.trigger, '20:00–08:00');
  assert.equal(s.groups[g.project].find((x) => x.forObjective === p.id).users, objective.name);
});

test('structured tool arguments passed as JSON text are read as the structures they describe', async (t) => {
  const f = await fixture(t), o = await f.create();
  const d = (await f.read()).experiments[o.id], [section, execution] = Object.entries(d.exec).find(([k, e]) => k === 'goal' && e.state === 'started');
  const task = await f.tool('task', {}, execution.by, o.thread), step = task.steps.find((s) => s.section === section);
  const items = step.items.filter((i) => !i.userOwned).map((i) => ({ id: i.id, value: 'drafted' }));
  const result = await f.tool('submit', { step: step.step, items: JSON.stringify(items), unknowns: '', next: '' }, execution.by, o.thread);
  assert.equal(result.ok, true, JSON.stringify(result));
});

test('a conclusion may name its cycle as text; a cycle that does not exist is reported as such', async (t) => {
  const f = await fixture(t), o = await f.create();
  Object.assign(f.commands, pythonExecutor);
  await f.initialize(o, { groups: [{ id: 'control', label: 'Control', vars: {}, control: true }], seeds: [11] });
  await execute(f, o);
  const task = await f.tool('task', {}, 'cat-b5ddoo9l', o.thread);
  const missing = await f.tool('conclude', { cycle: '9', verdict: 'tune', findings: 'x', options: [{ k: 'a', title: 'A', why: 'w' }] }, 'cat-b5ddoo9l', o.thread);
  assert.equal(missing.status, 404); assert.match(missing.error, /not found/);
  const result = await f.tool('conclude', { cycle: String(task.evaluate.cycle), verdict: 'tune', findings: 'Measured',
    options: [{ k: 'next', title: 'Next', why: 'w', cites: task.evaluate.library.map((d) => d.id) }] }, 'cat-b5ddoo9l', o.thread);
  assert.equal(result.ok, true, JSON.stringify(result));
});

test('deleting an objective kills its run and removes its runs folder, data, pending messages and cycle notes; other objectives keep running', async (t) => {
  const f = await fixture(t), o = await f.create();
  await f.initialize(o, { groups: [{ id: 'control', label: 'Slow run', vars: { slow: true }, control: true }], seeds: [1] });
  await f.http('POST', { op: 'runCycle', objective: o.id });
  const running = await until(f.read, (s) => s.experiments[o.id].rounds[0]?.runs[0]?.state === 'running');
  const pid = await until(() => readFile(join(running.experiments[o.id].rounds[0].runs[0].directory, 'pid'), 'utf8').then(Number, () => null), (p) => p !== null, 'child process start');
  await retain(f.storage, ownerKey('owner'), (state) => {
    state.library[f.project].push({ id: `${o.id}-cycle-1`, kind: 'feedback', title: 'c1', objectives: [o.id], cycle: 1 }, { id: 'shared', kind: 'provided', title: 's', objectives: [o.id, 'other'] });
  });
  assert.equal((await f.http('POST', { op: 'delete', objective: o.id }, { project: f.project })).status, 200);
  await until(async () => { try { process.kill(pid, 0); return false; } catch { return true; } }, Boolean, 'run killed');
  const s = await f.read();
  assert.equal(s.experiments[o.id], undefined);
  assert.ok(!Object.values(s.objectives).flat().some((x) => x.id === o.id));
  assert.ok(!s.outbox.some((e) => e.objective === o.id));
  assert.ok(!(s.groups[f.project] || []).some((g) => g.forObjective === o.id));
  assert.deepEqual(s.library[f.project].filter((d) => [`${o.id}-cycle-1`, 'shared'].includes(d.id)).map((d) => [d.id, d.objectives]), [['shared', ['other']]]);
  await assert.rejects(access(join(f.project, 'runs', o.id)));
  assert.equal((await f.http('POST', { op: 'delete', objective: o.id }, { project: f.project })).status, 404);
  await rm(join(f.project, 'active-run'), { recursive: true, force: true });   // the killed run could not release the simulator's lock
  const next = await f.create();
  await f.initialize(next, { groups: [{ id: 'control', label: 'Control', vars: { delta: 0 }, control: true }], seeds: [1] });
  await f.http('POST', { op: 'runCycle', objective: next.id });
  await until(f.read, (s) => s.experiments[next.id].rounds[0]?.state === 'evaluating', 'the next objective runs');
});


test('preflight failure cannot complete step 3; retry probes again before accepting its submission', async (t) => {
  const f=await fixture(t),o=await f.create();
  let task=await f.tool('task',{},'codex',o.thread);
  const items=(step)=>(step.examples?step.examples.map((x)=>({id:`own-${x.id}`,title:`Own ${x.title}`})):step.items.filter((i)=>!i.userOwned)).map((i)=>({id:i.id,title:i.title,value:'Observed execution environment'}));
  assert.equal((await f.tool('submit',{step:2,items:items(task.steps[0])},'codex',o.thread)).ok,true);
  task=await f.tool('task',{},'codex',o.thread);
  assert.equal(task.steps[0].step,3);
  assert.equal((await f.tool('executor',{...f.commands,preflight:'exit 8'},'codex',o.thread)).state,'probing');
  await until(f.read,(s)=>s.experiments[o.id].exec.run.state==='failed');
  let d=(await f.read()).experiments[o.id];
  assert.equal(d.executor.state,'failed');assert.equal(d.steps.run,undefined);
  assert.equal((await f.http('POST',{op:'initRetry',objective:o.id,k:'run'},{project:f.project})).status,200);
  task=await f.tool('task',{},'codex',o.thread);
  assert.equal((await f.tool('executor',f.commands,'codex',o.thread)).state,'probing');
  await until(f.read,(s)=>s.experiments[o.id].executor.state==='passed');
  assert.equal((await f.read()).experiments[o.id].steps.run,undefined);
  assert.equal((await f.tool('submit',{step:3,items:items(task.steps[0])},'codex',o.thread)).ok,true);
  assert.ok((await f.read()).experiments[o.id].steps.run);
});

test('collect commands and explicit nested result mappings read actual metrics', async (t) => {
  const f=await fixture(t),o=await f.create();
  f.commands.collect='cat {run}/metrics.json';
  f.commands.resultMap=[{metric:'score',field:'metrics.score'}];
  await f.initialize(o,{groups:[{id:'mapped',label:'Mapped output',vars:{delta:3}}],seeds:[7]});
  await f.http('POST',{op:'runCycle',objective:o.id});
  const d=(await until(f.read,(s)=>s.experiments[o.id].rounds[0]?.state==='evaluating')).experiments[o.id];
  assert.equal(d.rounds[0].runs.find((r)=>r.group==='mapped').metrics.score,10);assert.ok(d.rounds[0].runs.every((r)=>r.state==='done'));
});

// A change that loses leaves no winner to confirm, so the analysts are asked for directions.
const losing = { groups: [{ id: 'control', label: 'Control', vars: { delta: 0 }, control: true }, { id: 'change', label: 'Change', vars: { delta: -1 } }], seeds: [11, 23] };
const plan = (vars = {}) => ({ groups: [{ id: 'change', label: 'Measured change', vars }], seeds: [11, 23] });
const pythonExecutor = { preflight: `printf '%s\\n' '{"python":"fixture-python","driver":"fixture-driver"}'`, submit: 'python3 experiment.py {config} {run} {seed}', collect: '{run}/metrics.json' };
const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
async function execute(f, o) {
  const result = await f.http('POST', { op: 'runCycle', objective: o.id });
  assert.equal(result.status, 200, JSON.stringify(result));
  return (await until(f.read, (s) => s.experiments[o.id].rounds.at(-1)?.state === 'evaluating')).experiments[o.id].rounds.at(-1);
}
async function report(f, o, verdict = 'tune') {
  const task = await f.tool('task', {}, 'cat-b5ddoo9l', o.thread);
  assert.ok(task.evaluate, JSON.stringify(task));
  const result = await f.tool('conclude', { cycle: task.evaluate.cycle, verdict, findings: 'Measured against this cycle’s control',
    options: [{ k: 'next', title: 'Next measurement', why: 'Check the evidence', cites: task.evaluate.library.map((d) => d.id) }] }, 'cat-b5ddoo9l', o.thread);
  assert.equal(result.ok, true, JSON.stringify(result));
  return result;
}
async function decide(f, o, pick = 'same') {
  const d = (await f.read()).experiments[o.id];
  const result = await f.http('POST', { op: 'expDecide', objective: o.id, n: d.rounds.at(-1).n, pick, directionId: 'next' }, { project: f.project });
  assert.equal(result.status, 200, JSON.stringify(result));
}

test('a real objective has only the members chosen for it, with their names and models; a step rewritten after the start holds the next cycle until it is submitted again and confirmed', async (t) => {
  const f = await fixture(t), o = await f.create(); await f.initialize(o);
  // Governance execution was not chosen separately, so the preparer does it.
  assert.deepEqual((await f.read()).experiments[o.id].members, [{ role: 'prepare', name: '砚砚', model: 'gpt-5.6-sol', catId: 'codex', handle: '@codex' }, { role: 'evaluate', name: '小狸', model: 'k3.1', catId: 'cat-b5ddoo9l', handle: '@kimi' }, { role: 'iterate', name: '砚砚', model: 'gpt-5.6-sol', catId: 'codex', handle: '@codex' }]);
  await execute(f, o); await report(f, o); await decide(f, o);
  const item = (await f.read()).experiments[o.id].prep.find((p) => p.section === 'rules');
  assert.equal((await f.http('POST', { op: 'prep', objective: o.id, id: item.id, action: 'agent', note: 'Recalibrate the guard' }, { project: f.project })).status, 200);
  const blockedRun = await f.http('POST', { op: 'runCycle', objective: o.id });
  assert.ok(blockedRun.error);
  assert.equal(blockedRun.blockers.find((b) => b.code === 'prepStale').action, 'initRedo');
  await f.prepare(o, undefined, { metrics: { version: 'E2', items: [{ id: 'score', name: 'Score', how: 'metrics.score', dir: 'up' }] } });
  assert.equal((await f.read()).experiments[o.id].metrics.version, 'E2');
  assert.equal((await execute(f, o)).n, 2);
});

test('the page wakes the evaluator again for a cycle that waits for its conclusion', async (t) => {
  const f = await fixture(t), o = await f.create(); await f.initialize(o);
  assert.equal((await f.http('POST', { op: 'evalAgain', objective: o.id })).status, 404);
  await execute(f, o);
  const asked = async () => f.sends.filter((s) => s.wake?.catId === 'cat-b5ddoo9l' && s.payload.elements[0].payload.text.includes('第 1 周期跑完')).length;
  await until(asked, (n) => n === 1, 'evaluation request');
  // Its turn ended without a conclusion: the notice offers 重新叫醒, which sends the same request again.
  assert.equal((await f.http('GET', undefined, { view: 'exp', project: f.project, pick: `obj:${o.id}` })).next.k, 'evaluating');
  assert.equal((await f.http('POST', { op: 'evalAgain', objective: o.id })).status, 200);
  await until(asked, (n) => n === 2, 'second evaluation request');
  await report(f, o);
});

test('analysts propose after the evaluator concludes; the conclusion card waits for them and says whether they agree', async (t) => {
  const f = await fixture(t), o = await f.create(); await f.initialize(o, losing);
  // An objective created before alpha.24 still holds demo placeholders (analysts without a member id); they never act.
  await retain(f.storage, ownerKey('owner'), (state) => {
    state.experiments[o.id].members.push({ role: 'analyze', name: '分析甲', model: 'claude-opus-5-5' });
  });
  const cats = [{ id: 'ana-1', name: '甲', model: 'm1' }, { id: 'ana-2', name: '乙', model: 'm2' }];
  for (const c of cats) assert.equal((await f.http('POST', { op: 'analystAdd', objective: o.id, catId: c.id, cats })).status, 200);
  assert.deepEqual((await f.read()).experiments[o.id].members.filter((m) => m.role === 'analyze' && m.catId).map((m) => [m.catId, m.name, m.model]), [['ana-1', '甲', 'm1'], ['ana-2', '乙', 'm2']]);
  const round = await execute(f, o);
  await f.tool('task', {}, 'cat-b5ddoo9l', o.thread);
  // The evaluator judges the cycle; with analysts it may leave the directions to them.
  const concluded = await f.tool('conclude', { cycle: round.n, verdict: 'tune', findings: ['Measured against the control'] }, 'cat-b5ddoo9l', o.thread);
  assert.equal(concluded.ok, true, JSON.stringify(concluded)); assert.deepEqual(concluded.analysts, ['ana-1', 'ana-2']);
  const cards = () => f.sends.filter((s) => s.payload.elements.some((e) => e.kind === 'rich_block' && e.payload.title?.startsWith(`第 ${round.n} 周期结论`)));
  await until(async () => f.sends.filter((s) => ['ana-1', 'ana-2'].includes(s.wake?.catId)).length, (n) => n === 2, 'analyst wakes');
  assert.equal(cards().length, 0);
  const page = await f.http('GET', undefined, { view: 'exp', project: f.project, pick: `obj:${o.id}` });
  assert.equal(page.next.k, 'analyzing'); assert.equal(page.next.by, '甲、乙');
  assert.ok(page.members.every((m) => m.catId));
  // An analyst proposes on the turn it claimed with rsi.task.
  assert.equal((await f.tool('propose', { cycle: round.n, options: [{ k: 'x', title: 'X', why: 'y' }] }, 'ana-1', o.thread)).status, 403);
  const task = await f.tool('task', {}, 'ana-1', o.thread);
  assert.equal(task.analyze.cycle, round.n); assert.equal(task.analyze.report.verdict, 'tune'); assert.ok(task.analyze.comparison);
  assert.equal((await f.tool('propose', { cycle: round.n, options: [{ k: 'lr', title: 'Lower rate', why: 'Smaller steps', kind: 'variable', target: 'lr' }] }, 'ana-1', o.thread)).ok, true);
  assert.equal(cards().length, 0);
  await f.tool('task', {}, 'ana-2', o.thread);
  assert.equal((await f.tool('propose', { cycle: round.n, options: [{ k: 'lr', title: 'Lr 1e-5', why: 'Collapse risk', kind: 'variable', target: 'lr' }] }, 'ana-2', o.thread)).ok, true);
  // All proposed: one card with both signed directions, marked as agreeing.
  await until(async () => cards().length, (n) => n === 1, 'conclusion card');
  assert.match(JSON.stringify(cards()[0].payload), /意见一致/);
  const report = (await f.read()).experiments[o.id].rounds.at(-1).report;
  assert.deepEqual(report.directions.map((x) => [x.id, x.by, x.model]), [['lr', 'ana-1', 'm1'], ['lr-ana-2', 'ana-2', 'm2']]);
  assert.equal(report.agree, true);
  assert.equal((await f.http('GET', undefined, { view: 'exp', project: f.project, pick: `obj:${o.id}` })).next.k, 'decide');
  assert.equal((await f.http('POST', { op: 'expDecide', objective: o.id, n: round.n, pick: 'direction', directionId: 'lr-ana-2' }, { project: f.project })).status, 200);
});

test('analysts that change different things are marked for your judgment; one that does not propose in time is left out', async (t) => {
  const f = await fixture(t), o = await f.create(); await f.initialize(o, losing);
  const cats = [{ id: 'ana-1', name: '甲', model: 'm1' }, { id: 'ana-2', name: '乙', model: 'm2' }, { id: 'ana-3', name: '丙', model: 'm3' }];
  for (const c of cats) await f.http('POST', { op: 'analystAdd', objective: o.id, catId: c.id, cats });
  const round = await execute(f, o);
  await f.tool('task', {}, 'cat-b5ddoo9l', o.thread);
  assert.equal((await f.tool('conclude', { cycle: round.n, verdict: 'tune', findings: 'Measured' }, 'cat-b5ddoo9l', o.thread)).ok, true);
  for (const [id, target] of [['ana-1', 'lr'], ['ana-2', 'steps']]) {
    await f.tool('task', {}, id, o.thread);
    assert.equal((await f.tool('propose', { cycle: round.n, options: [{ k: target, title: target, why: 'w', kind: 'variable', target }] }, id, o.thread)).ok, true);
  }
  // 丙 never proposes: after the time limit the schedule sends the conclusion without it.
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 21 * 60_000 });
  await f.activation().actions['rsi.tick']();
  const r = (await f.read()).experiments[o.id].rounds.at(-1);
  assert.deepEqual(r.analysis.missing, ['ana-3']); assert.equal(r.report.agree, false);
  const card = f.sends.find((s) => s.payload.elements.some((e) => e.kind === 'rich_block' && e.payload.title?.startsWith(`第 ${round.n} 周期结论`)));
  assert.match(JSON.stringify(card.payload), /意见不一致/); assert.match(JSON.stringify(card.payload), /丙 没在时限内给方向/);
});

test('a variable direction goes through preparation on the same version and checks its prediction', async (t) => {
  const f = await fixture(t), o = await f.create();
  await f.initialize(o, { groups: [{ id: 'control', label: 'Control', vars: { delta: 0 }, control: true }], seeds: [11, 23] });
  const first = await execute(f, o);
  await f.tool('task', {}, 'cat-b5ddoo9l', o.thread);
  // A prediction names a metric of the scale.
  assert.ok((await f.tool('conclude', { cycle: first.n, verdict: 'tune', findings: 'Baseline measured',
    options: [{ k: 'more', title: 'Raise delta', why: 'w', expect: { lo: 5, hi: 15, metric: 'nope' } }] }, 'cat-b5ddoo9l', o.thread)).error);
  // The evaluator predicts that raising delta adds 5 to 15 to the score.
  assert.equal((await f.tool('conclude', { cycle: first.n, verdict: 'tune', findings: 'Baseline measured',
    options: [{ k: 'more', title: 'Raise delta', why: 'The score follows delta', kind: 'variable', target: 'delta', expect: { lo: 5, hi: 15 } }] }, 'cat-b5ddoo9l', o.thread)).ok, true);
  let d = (await f.read()).experiments[o.id];
  assert.equal(d.rounds[0].report.directions[0].expect, 'score +5 ~ +15');
  assert.equal((await f.http('POST', { op: 'life', action: 'pause', objective: o.id })).status, 200);
  assert.equal((await f.http('POST', { op: 'expDecide', objective: o.id, n: first.n, pick: 'direction', directionId: 'more' }, { project: f.project })).status, 200);
  assert.equal((await f.http('POST', { op: 'life', action: 'resume', objective: o.id })).status, 200);
  const afterDecision = (await f.read()).experiments[o.id];
  assert.equal(afterDecision.executor.off, false);
  assert.equal(afterDecision.rounds[0].decision.deferred, undefined);
  assert.equal(afterDecision.versions.length, 1);
  assert.equal(afterDecision.versionRequest, undefined);
  assert.equal(afterDecision.rounds[0].govSkipped.reason, 'variable');
  assert.ok(afterDecision.exec.design);
  assert.equal((await f.http('POST', { op: 'runCycle', objective: o.id })).status, 400);
  const governance = await f.http('GET', undefined, { view: 'exp', pick: `obj:${o.id}`, selO: `${o.id}/v1>c1.gov` });
  assert.equal(governance.cycle.governanceSkipped.reason, 'variable');
  assert.equal(governance.versions[0].steps.find(step => step.k === 'gov').result, 'skipped');
  await f.prepare(o, { groups: [
    { id: 'control', label: 'Control', vars: { delta: 0 }, control: true },
    { id: 'change', label: 'Change', version: 'v1', vars: { delta: 10 } },
    { id: 'alternate', label: 'Alternate', version: 'v1', vars: { delta: 20 } },
  ], seeds: [24, 25] });
  const second = await execute(f, o);
  await f.tool('task', {}, 'cat-b5ddoo9l', o.thread);
  assert.equal((await f.tool('conclude', { cycle: second.n, verdict: 'keep', findings: 'Delta helps',
    options: [{ k: 'confirm', title: 'Confirm', why: 'Won', cites: [`${o.id}-cycle-1`] }] }, 'cat-b5ddoo9l', o.thread)).ok, true);
  d = (await f.read()).experiments[o.id];
  assert.deepEqual(d.rounds[1].report.predictions.map((p) => [p.result, p.actual, p.expect]), [['hit', 'score +10', 'score +5 ~ +15']]);
  assert.match(d.rounds[1].report.predictions[0].text, /Change$/);
  assert.equal(d.versions.length, 1);
  assert.deepEqual(d.rounds[1].plan.groups.map(g => g.version), ['v1', 'v1', 'v1']);
  const page = await f.http('GET', undefined, { view: 'exp', project: f.project, pick: `obj:${o.id}` });
  assert.deepEqual(page.hitRate, { hit: 1, all: 1 });
  assert.ok(page.trend.every((x) => String(x.value).length <= 7));
  assert.ok(f.sends.some((s) => JSON.stringify(s.payload).includes('预测核对')));
});

test('when only one analyst proposes in time, the card names the missing one and claims no agreement', async (t) => {
  const f = await fixture(t), o = await f.create(); await f.initialize(o, losing);
  const cats = [{ id: 'ana-1', name: '甲', model: 'm1' }, { id: 'ana-2', name: '乙', model: 'm2' }];
  for (const c of cats) await f.http('POST', { op: 'analystAdd', objective: o.id, catId: c.id, cats });
  const round = await execute(f, o);
  await f.tool('task', {}, 'cat-b5ddoo9l', o.thread);
  await f.tool('conclude', { cycle: round.n, verdict: 'tune', findings: 'Measured' }, 'cat-b5ddoo9l', o.thread);
  await f.tool('task', {}, 'ana-1', o.thread);
  await f.tool('propose', { cycle: round.n, options: [{ k: 'lr', title: 'Lower rate', why: 'w', kind: 'variable', target: 'lr' }] }, 'ana-1', o.thread);
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 21 * 60_000 });
  await f.activation().actions['rsi.tick']();
  const card = JSON.stringify(f.sends.find((s) => s.payload.elements.some((e) => e.kind === 'rich_block' && e.payload.title?.startsWith(`第 ${round.n} 周期结论`))).payload);
  assert.match(card, /乙 没在时限内给方向/); assert.doesNotMatch(card, /意见一致|意见不一致/);
});

test('a gain smaller than the main metric’s minimum valid improvement does not beat the control', async (t) => {
  for (const [dir, minDelta, wins] of [['up', 5, false], ['up', 0.5, true], ['down', 5, false], ['down', 1, true]]) {
    const f = await fixture(t), o = await f.create();
    // The change group scores one more (up) or one less (down) than the control (score = seed + delta).
    await f.initialize(o, { groups: [{ id: 'control', label: 'Control', vars: { delta: 0 }, control: true }, { id: 'change', label: 'Change', vars: { delta: dir === 'up' ? 1 : -1 } }], seeds: [11, 23] },
      { metrics: { version: 'E1', items: [{ id: 'score', name: 'Score', how: 'metrics.score', dir, minDelta }] } });
    const round = await execute(f, o);
    await f.tool('task', {}, 'cat-b5ddoo9l', o.thread);
    const result = await f.tool('conclude', { cycle: round.n, verdict: 'tune', findings: 'Measured', options: [{ k: 'next', title: 'Next', why: 'w' }] }, 'cat-b5ddoo9l', o.thread);
    assert.equal(result.comparison.groups.find((g) => g.group === 'change').beatsControl, wins, `${dir} minDelta ${minDelta}`);
    assert.equal(!!(await f.read()).experiments[o.id].candidate, wins);
  }
});

test('a main metric’s non-inferiority margin accepts only changes within the allowed loss', async (t) => {
  for (const [dir, delta, margin, passes] of [['up', -1, 1, true], ['up', -2, 1, false], ['down', 1, 1, true], ['down', 2, 1, false]]) {
    const f = await fixture(t), o = await f.create();
    await f.initialize(o, { groups: [{ id: 'control', label: 'Control', vars: { delta: 0 }, control: true }, { id: 'change', label: 'Change', vars: { delta } }], seeds: [11, 23] },
      { metrics: { version: 'E1', items: [{ id: 'score', name: 'Score', how: 'metrics.score', dir, margin }] } });
    const round = await execute(f, o);
    await f.tool('task', {}, 'cat-b5ddoo9l', o.thread);
    const result = await f.tool('conclude', { cycle: round.n, verdict: 'tune', findings: 'Measured', options: [{ k: 'next', title: 'Next', why: 'w' }] }, 'cat-b5ddoo9l', o.thread);
    assert.equal(result.comparison.groups.find((g) => g.group === 'change').beatsControl, passes, `${dir} delta ${delta} margin ${margin}`);
    assert.equal(!!(await f.read()).experiments[o.id].candidate, passes);
  }
});

test('an execution fix revises the checkout without competing or changing the scientific version', async (t) => {
  const f = await fixture(t);
  await writeFile(join(f.project, '.gitignore'), 'runs/\nplugin-data/\nstarts\nactive-run/\n');
  git(f.project, 'init', '-b', 'main');
  git(f.project, 'config', 'user.name', 'Fixture');
  git(f.project, 'config', 'user.email', 'fixture@example.invalid');
  git(f.project, 'add', '.'); git(f.project, 'commit', '-m', 'Baseline fixture');
  const base = git(f.project, 'rev-parse', 'HEAD');
  const o = await f.create();
  await f.initialize(o, { groups: [{ id: 'control', label: 'Control', vars: {}, control: true }], seeds: [11, 23] });
  // The default's configuration sets delta 2 (score = seed + delta).
  await retain(f.storage, ownerKey('owner'), (state) => { state.experiments[o.id].versions[0].config = { delta: 2 }; });
  const first = await execute(f, o);
  await f.tool('task', {}, 'cat-b5ddoo9l', o.thread);
  await f.tool('conclude', { cycle: first.n, verdict: 'insufficient', findings: 'A retry failed',
    options: [{ k: 'retry-dir', title: 'Fix the retry directory', why: 'Retries reuse it', kind: 'execution' }] }, 'cat-b5ddoo9l', o.thread);
  assert.equal((await f.http('POST', { op: 'expDecide', objective: o.id, n: first.n, pick: 'direction', directionId: 'retry-dir' }, { project: f.project })).status, 200);
  await f.tool('task', {}, 'codex', o.thread);
  await writeFile(join(f.project, 'fix-notes.txt'), 'Fixture harness revision');
  git(f.project, 'add', 'fix-notes.txt'); git(f.project, 'commit', '-m', 'Fix fixture harness');
  const revisedCommit = git(f.project, 'rev-parse', 'HEAD');
  assert.deepEqual(await f.tool('version', { change: 'Fix retries', commit: revisedCommit, config: {} }, 'codex', o.thread),
    { ok: true, version: 'v1', revision: 1 });
  const d = (await f.read()).experiments[o.id];
  assert.equal(d.objective.currentVersion, 'v1');
  assert.equal(d.versions.length, 1);
  assert.equal(d.versions[0].commit, base);
  assert.equal(d.versions[0].revisions[0].commit, revisedCommit);
  assert.equal(d.versions[0].revisions[0].kind, 'execution');
  assert.ok(first.runs.every(run => run.env.commit === base));
  const fixed = await f.http('GET', undefined, { view: 'exp', pick: `obj:${o.id}`, selO: `${o.id}/v1>c1.gov` });
  assert.equal(fixed.cycle.revision.label, 'v1 r1');
  assert.equal(fixed.executorRevisions[0].change, 'Fix retries');
  // The fix was submitted with an empty config; it keeps the default's.
  assert.deepEqual(d.versions[0].config, { delta: 2 });
  assert.deepEqual(d.upcoming.groups.map((g) => [g.id, g.version, g.control]), [['control', 'v1', true]]);
  // The next cycle runs the fix as the control.
  const second = await execute(f, o);
  assert.deepEqual(second.executionRevisions, { v1: 1 });
  assert.ok(second.runs.every(run => run.env.commit === revisedCommit && run.env.executionRev === 1));
  assert.ok(second.runs.every((r) => r.metrics.score === r.seed + 2), JSON.stringify(second.runs.map((r) => [r.seed, r.metrics])));
  await f.tool('task', {}, 'cat-b5ddoo9l', o.thread);
  const result = await f.tool('conclude', { cycle: second.n, verdict: 'keep', findings: 'Still runs',
    options: [{ k: 'next', title: 'Next', why: 'w', cites: [`${o.id}-cycle-1`] }] }, 'cat-b5ddoo9l', o.thread);
  assert.equal(result.stop, null, JSON.stringify(result.stop));
  assert.equal((await f.read()).experiments[o.id].objective.state, 'pending');
});

test('an analyst timeout sends the conclusion even while another objective is running', async (t) => {
  const f = await fixture(t), a = await f.create(); await f.initialize(a, losing);
  await f.http('POST', { op: 'analystAdd', objective: a.id, catId: 'ana-1', cats: [{ id: 'ana-1', name: '甲', model: 'm1' }] });
  const round = await execute(f, a);
  await f.tool('task', {}, 'cat-b5ddoo9l', a.thread);
  await f.tool('conclude', { cycle: round.n, verdict: 'tune', findings: 'Measured' }, 'cat-b5ddoo9l', a.thread);
  // A second objective in the project starts a slow run.
  const created = await f.http('POST', { op: 'new', project: '', thread: 'source', statement: 'Another', prepare: 'codex', evaluate: 'cat-b5ddoo9l', cats: [] });
  const b = { id: Object.values((await f.read()).experiments).find((d) => d.objective.projectPath === f.project && d.objective.id !== a.id).objective.id, thread: created.acts[0].args.id };
  await f.initialize(b, { groups: [{ id: 'control', label: 'Slow run', vars: { slow: true }, control: true }], seeds: [1] });
  await f.http('POST', { op: 'runCycle', objective: b.id });
  await until(f.read, (s) => s.experiments[b.id].rounds[0]?.runs[0]?.state === 'running');
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 21 * 60_000 });
  await f.activation().actions['rsi.tick']();
  assert.deepEqual((await f.read()).experiments[a.id].rounds.at(-1).analysis.missing, ['ana-1']);
});

test('a prediction whose metric left the scale is recorded as unresolved and stays out of the hit rate', async (t) => {
  const f = await fixture(t), o = await f.create();
  await f.initialize(o, { groups: [{ id: 'control', label: 'Control', vars: { delta: 0 }, control: true }], seeds: [11, 23] });
  const first = await execute(f, o);
  await f.tool('task', {}, 'cat-b5ddoo9l', o.thread);
  await f.tool('conclude', { cycle: first.n, verdict: 'tune', findings: 'Baseline measured',
    options: [{ k: 'more', title: 'Raise delta', why: 'w', kind: 'code', target: 'delta', expect: { lo: 5, hi: 15 } }] }, 'cat-b5ddoo9l', o.thread);
  await f.http('POST', { op: 'expDecide', objective: o.id, n: first.n, pick: 'direction', directionId: 'more' }, { project: f.project });
  await f.tool('task', {}, 'codex', o.thread);
  await f.tool('version', { change: 'Delta 10', config: { delta: 10 } }, 'codex', o.thread);
  // The scale changes before the version runs: the predicted metric is no longer on it.
  await retain(f.storage, ownerKey('owner'), (state) => { state.experiments[o.id].versions[1].prediction.metric = 'retired'; });
  const second = await execute(f, o);
  await f.tool('task', {}, 'cat-b5ddoo9l', o.thread);
  await f.tool('conclude', { cycle: second.n, verdict: 'keep', findings: 'Delta helps', options: [{ k: 'confirm', title: 'Confirm', why: 'Won', cites: [`${o.id}-cycle-1`] }] }, 'cat-b5ddoo9l', o.thread);
  const d = (await f.read()).experiments[o.id];
  assert.deepEqual(d.rounds[1].report.predictions.map((p) => [p.result, p.actual]), [['unresolved', '量尺里没有 retired']]);
  assert.equal(d.versions[1].prediction.checked.result, 'unresolved');
  assert.deepEqual((await f.http('GET', undefined, { view: 'exp', project: f.project, pick: `obj:${o.id}` })).hitRate, { hit: 0, all: 0 });
  assert.ok(f.sends.some((s) => JSON.stringify(s.payload).includes('无法核对')));
});

test('a run keeps the tail of its log in the state and the whole log in its directory', async (t) => {
  const f = await fixture(t), o = await f.create();
  Object.assign(f.commands, { submit: `head -c 20000 /dev/zero | tr '\\0' x; printf '{"metrics":{"score":1}}' > {run}/metrics.json` });
  await f.initialize(o, { groups: [{ id: 'control', label: 'Control', vars: {}, control: true }], seeds: [5] });
  const run = (await execute(f, o)).runs[0];
  assert.equal(run.state, 'done', JSON.stringify(run.error));
  assert.ok(run.log.length <= 2000, String(run.log.length));
  // The runner keeps the last 16,000 characters of each command; all of them are in the file.
  assert.ok((await readFile(join(run.directory, 'rsi.log'), 'utf8')).length >= 15000);
});

test('a state grown past the storage limit by earlier versions is compacted when the plugin starts', async (t) => {
  const f = await fixture(t), o = await f.create();
  await f.initialize(o, { groups: [{ id: 'control', label: 'Control', vars: {}, control: true }], seeds: [5] });
  await execute(f, o);
  const root = await f.storage.get(ownerKey('owner')), legacy = await f.read();
  const run = legacy.experiments[o.id].rounds[0].runs[0];
  Object.assign(run, { log: 'x'.repeat(50000), error: { kind: 'env', step: 'submit', raw: 'y'.repeat(50000) } });
  legacy.outbox.push({ id: 'old-message', kind: 'message', objective: o.id, sent: 1, message: { title: 't', body: 'z'.repeat(50000) } });
  await f.storage.compareAndSet(ownerKey('owner'), root.revision, legacy);
  await f.activation().stop();
  f.start();
  await f.http('GET', undefined, { view: 'exp', project: f.project, pick: `obj:${o.id}` });
  const after = await f.read(), compacted = after.experiments[o.id].rounds[0].runs[0];
  assert.ok(compacted.log.length <= 2000); assert.ok(compacted.error.raw.length < 2100);
  assert.ok(!after.outbox.some((e) => e.id === 'old-message'));
  // The demo data alone is about 240 KB; what remains of this objective is small again.
  assert.ok(JSON.stringify(after).length < 400000);
});

test('a conclusion stores its comparison once and its library note only the outcome; the page, the tools and the next cycle still read them', async (t) => {
  const f = await fixture(t), o = await f.create();
  // Each run writes more log than a closed cycle keeps.
  Object.assign(f.commands, { submit: `head -c 3000 /dev/zero | tr '\\0' x; ${f.commands.submit}` });
  await f.initialize(o);
  const ran = await execute(f, o);
  assert.ok(ran.runs.every((r) => r.log.length === 2000 && r.attempts[0].env.seed === r.seed));
  // The member's reply still has the cells.
  assert.equal((await report(f, o)).comparison.matrix.length, 2);
  const round = (await f.read()).experiments[o.id].rounds[0];
  assert.equal(round.report.compare.matrix, undefined); assert.equal(round.report.matrix.length, 2);
  assert.ok(round.runs.every((r) => r.log.length === 400 && r.attempts.every((a) => !a.env && !a.metrics && a.end >= a.start)));
  const page = await f.http('GET', undefined, { view: 'exp', project: f.project, pick: `obj:${o.id}` });
  assert.deepEqual([page.cycle.report.compare.comparable, page.cycle.report.compare.against], [true, 'control']);
  assert.deepEqual(page.cycle.compare.metrics[0].items.map((g) => [g.id, g.mean, g.delta]), [['control', '17', null], ['change', '18', '+1']]);
  assert.deepEqual(page.trend, [{ n: 1, version: 'v1', label: 'v1-1', value: 18 }]);
  // The next cycle's evaluator reads the note's outcome and cites it.
  await decide(f, o);
  await execute(f, o);
  const task = await f.tool('task', {}, 'cat-b5ddoo9l', o.thread);
  assert.deepEqual(task.evaluate.library.map((doc) => doc.result), [{ verdict: 'tune', metric: 'score', means: { control: 17, change: 18 }, confirmation: { status: 'candidate', version: 'v1' } }]);
  assert.equal((await report(f, o, 'keep')).confirmation.status, 'confirmed');
});

test('a write still past the Host’s 1 MiB value after compaction is refused with its size: the page and the member are told and nothing is stored', async (t) => {
  const f = await fixture(t), o = await f.create();
  await f.initialize(o, { groups: [{ id: 'control', label: 'Control', vars: {}, control: true }], seeds: [5] });
  const round = await execute(f, o);
  const stored = async () => { const s = await f.storage.get(ownerKey('owner')); return { revision: s.revision, bytes: Buffer.byteLength(JSON.stringify(s.value)) }; };
  let before = await stored();
  const added = await f.http('POST', { op: 'docAdd', title: 'Too large', body: 'x'.repeat(1024 * 1024) }, { project: f.project });
  assert.equal(added.status, 507); assert.match(added.error, /^RSI 状态超过宿主 1 MiB 上限（\d+ 字节，上限 1048576 字节）/);
  assert.deepEqual(await stored(), before);
  // A single shard that still exceeds 1 MiB (e.g. a 1 MiB conclusion payload) is refused with 507, and the cycle stays evaluating.
  await f.tool('task', {}, 'cat-b5ddoo9l', o.thread);
  before = await stored();
  const concluded = await f.tool('conclude', { cycle: round.n, verdict: 'baseline', findings: 'x'.repeat(1024 * 1024), options: [{ k: 'next', title: 'Next', why: 'w' }] }, 'cat-b5ddoo9l', o.thread);
  assert.equal(concluded.status, 507); assert.match(concluded.error, /^RSI 状态超过宿主 1 MiB 上限（\d+ 字节/);
  assert.deepEqual(await stored(), before); assert.equal((await f.read()).experiments[o.id].rounds[0].state, 'evaluating');
});

test('every plan includes the default control, exposes paired seeds, confirms once, and cites the cycle library', async (t) => {
  const f = await fixture(t), o = await f.create();
  Object.assign(f.commands, pythonExecutor);
  await f.initialize(o, plan({ delta: 2 }));
  const first = await execute(f, o);
  assert.equal(first.plan.groups[0].id, 'control');
  assert.equal(first.plan.groups[0].version, 'v1');
  assert.deepEqual(first.runs.filter((r) => r.group === 'control').map((r) => r.seed), [11, 23]);
  const task = await f.tool('task', {}, 'cat-b5ddoo9l', o.thread);
  const measured = task.evaluate.comparison;
  assert.equal(measured.against, 'control'); assert.equal(measured.cycle, 1);
  assert.equal(measured.groups.find((g) => g.group === 'change').delta, 2);
  const cell = measured.matrix.find((m) => m.group === 'change');
  assert.equal(cell.mean, 19); assert.deepEqual(cell.seeds.map((s) => s.value), [13, 25]);
  assert.equal(cell.lo, cell.mean - cell.sd); assert.equal(cell.hi, cell.mean + cell.sd);
  let result = await report(f, o);
  assert.equal(result.confirmation.status, 'candidate');
  let d = (await f.read()).experiments[o.id];
  assert.equal(d.objective.currentVersion, 'v1');
  assert.ok(d.upcoming.groups.find((g) => g.confirm));
  assert.ok((await f.http('POST', { op: 'runCycle', objective: o.id })).error);
  await decide(f, o);
  const second = await execute(f, o);
  assert.ok(second.plan.seeds.every((s) => !first.plan.seeds.includes(s)));
  const secondTask = await f.tool('task', {}, 'cat-b5ddoo9l', o.thread);
  assert.equal(secondTask.evaluate.library.length, 1);
  assert.equal(secondTask.evaluate.library[0].sources[0].cycle, 1);
  assert.ok((await f.tool('conclude', { cycle: 2, verdict: 'keep', findings: 'Measured', options: [{ k: 'next', title: 'Next', why: 'Needs citations' }] }, 'cat-b5ddoo9l', o.thread)).error);
  result = await report(f, o, 'keep');
  assert.equal(result.comparison.groups.find((g) => g.group === 'change').delta, 2);
  assert.equal(result.confirmation.status, 'confirmed');
  d = (await f.read()).experiments[o.id];
  assert.equal(d.objective.currentVersion, 'v2');
  assert.equal(d.versions.find((v) => v.current).interval.mean, 26.5);
  assert.ok(d.versions.find((v) => v.current).interval.spread > 0);
  assert.equal((await f.read()).library[f.project].length, 2);
  await decide(f, o);
  const third = await execute(f, o);
  assert.equal(third.plan.groups.length, 1);
  assert.equal(third.plan.groups[0].version, 'v2');
  assert.equal(third.runs[0].metrics.score, third.runs[0].seed + 2);
});

test('commit versions use reusable project worktrees and retire them after the last allowed cycle', async (t) => {
  const f = await fixture(t);
  await writeFile(join(f.project, '.gitignore'), 'runs/\nplugin-data/\nstarts\nactive-run/\n');
  git(f.project, 'init', '-b', 'main'); git(f.project, 'config', 'user.name', 'Fixture'); git(f.project, 'config', 'user.email', 'fixture@example.invalid');
  git(f.project, 'add', '.'); git(f.project, 'commit', '-m', 'Baseline fixture');
  const initial = git(f.project, 'rev-parse', 'HEAD'), o = await f.create({ rounds: '3' });
  await f.initialize(o, { groups: [{ id: 'control', label: 'Baseline', vars: {}, control: true }], seeds: [11, 23] });
  const first = await execute(f, o);
  assert.equal(first.runs[0].env.commit, initial);
  const controlCwd = first.runs[0].cwd;
  assert.ok(controlCwd.startsWith(f.host.dataPath));
  await report(f, o, 'baseline'); await decide(f, o, 'direction');
  await writeFile(join(f.project, 'simulate.mjs'), script.replace('(config.delta||0)', '(config.delta||0)+50'));
  await writeFile(join(f.project, 'version-config.json'), '{"delta":3}');
  git(f.project, 'add', '.'); git(f.project, 'commit', '-m', 'Changed fixture');
  const changed = git(f.project, 'rev-parse', 'HEAD');
  await f.tool('task', {}, 'codex', o.thread);
  assert.equal((await f.tool('version', { change: 'Code and config change', commit: changed, config: 'version-config.json' }, 'codex', o.thread)).version, 'v2');
  assert.equal((await f.read()).experiments[o.id].objective.currentVersion, 'v1');
  const second = await execute(f, o), control = second.runs.find((r) => r.group === 'control'), change = second.runs.find((r) => r.group === 'change');
  assert.equal(control.cwd, controlCwd); assert.notEqual(change.cwd, control.cwd);
  assert.equal(control.metrics.score, control.seed); assert.equal(change.metrics.score, change.seed + 53);
  assert.equal(control.env.commit, initial); assert.equal(change.env.commit, changed);
  assert.equal(git(change.cwd, 'rev-parse', 'HEAD'), changed); assert.equal(git(control.cwd, 'rev-parse', 'HEAD'), initial);
  assert.equal(git(f.project, 'rev-parse', 'HEAD'), changed);
  assert.match(change.env.configHash, /^[a-f0-9]{64}$/); assert.notEqual(change.env.configHash, control.env.configHash);
  assert.equal(change.env.seed, change.seed); assert.ok(change.env.hardware.os && change.env.hardware.arch && change.env.hardware.chip);
  await report(f, o); await decide(f, o);
  const third = await execute(f, o);
  assert.equal(third.runs.find((r) => r.group === 'change').cwd, change.cwd);
  const result = await report(f, o, 'keep');
  assert.equal(result.confirmation.status, 'confirmed'); assert.equal(result.stop.kind, 'maxCycles');
  await until(f.read, (s) => s.experiments[o.id].versions.every((v) => !v.worktree), 'retired worktrees');
  assert.equal(await access(controlCwd).then(() => true, () => false), false);
  assert.equal(await access(change.cwd).then(() => true, () => false), false);
  assert.ok(!git(f.project, 'worktree', 'list').includes('plugin-data'));
  assert.ok((await f.http('POST', { op: 'runCycle', objective: o.id })).error);
});

test('a selection that loses on fresh seeds stays rejected and never replaces the default', async (t) => {
  const f = await fixture(t), o = await f.create(); Object.assign(f.commands, pythonExecutor);
  await f.initialize(o, plan({ delta: 10, only_selection: true }));
  await retain(f.storage, ownerKey('owner'), (state) => {
    const proposed = state.experiments[o.id];
    proposed.versions.push({id:'v2',parent:'v1',change:'Proposed config',config:{},commit:null,current:false,status:'proposed',at:Date.now()});
    proposed.upcoming.groups[0].version = 'v2';
  });
  await f.http('POST', { op: 'analystAdd', objective: o.id, catId: 'ana-1', cats: [{ id: 'ana-1', name: '甲', model: 'm1' }] });
  await execute(f, o); assert.equal((await report(f, o)).confirmation.status, 'candidate'); await decide(f, o);
  const round = await execute(f, o); assert.ok(round.plan.seeds.every((s) => s > 23));
  // The confirmation is over, so the analysts are asked again.
  const rejected = await report(f, o); assert.equal(rejected.confirmation.status, 'rejected'); assert.deepEqual(rejected.analysts, ['ana-1']);
  const d = (await f.read()).experiments[o.id]; assert.equal(d.objective.currentVersion, 'v1'); assert.equal(d.candidate, undefined);
  assert.equal(d.versions.find((v)=>v.id==='v2').status,'rejected');
});

test('placeholders are quoted for the shell that runs the command: sh, or cmd on Windows', () => {
  assert.equal(quote("it's here", false), `'it'"'"'s here'`);
  assert.equal(quote('C:\\runs\\a b', true), '"C:\\runs\\a b"');
  assert.equal(quote('say "hi"', true), '"say ""hi"""');
});

test('a run whose full log cannot be written still records its result', async (t) => {
  const f = await fixture(t), o = await f.create();
  // The project's command leaves a directory where the plugin writes the full log.
  await f.initialize(o, { groups: [{ id: 'control', label: 'Control', vars: { delta: 0, logDir: true }, control: true }], seeds: [11] });
  const logs = []; f.host.log = (level, message, fields) => logs.push([level, message, fields?.error]);
  const round = await execute(f, o);
  assert.deepEqual(round.runs.map((r) => [r.state, r.metrics.score]), [['done', 11]]);
  // The failure is reported, not swallowed.
  assert.deepEqual(logs.map(([level, message]) => [level, message]), [['error', 'RSI could not write the full run log']]); assert.match(logs[0][2], /EISDIR/);
});

test('governance execution is its own member: the version a decision asks for goes to them, not to the preparer', async (t) => {
  const f = await fixture(t), o = await f.create({ iterate: 'cat-iter', cats: [{ id: 'codex', name: '砚砚', model: 'gpt-5.6-sol' }, { id: 'cat-b5ddoo9l', name: '小狸', model: 'k3.1' }, { id: 'cat-iter', name: '金渐层', model: 'deepseek-v4-pro', handle: '@deepseek', on: true }] });
  await f.initialize(o, losing);
  const round = await execute(f, o); await report(f, o);
  assert.equal((await f.http('POST', { op: 'expDecide', objective: o.id, n: round.n, pick: 'direction', directionId: 'next' }, { project: f.project })).status, 200);
  await until(async () => f.sends.filter((s) => s.wake?.catId === 'cat-iter').length, (n) => n === 1, 'version wake');
  // The version is asked of the member by handle, to be made beside the user's working tree.
  const asked = textOf(f.sends.find((s) => s.wake?.catId === 'cat-iter')).split('\n').at(-1);
  assert.ok(asked.startsWith('@deepseek 按「') && asked.includes('在单独的 git worktree 里'), asked);
  assert.equal((await f.tool('task', {}, 'codex', o.thread)).status, 403);
  assert.ok((await f.tool('task', {}, 'cat-iter', o.thread)).version);
  assert.equal((await f.tool('version', { change: 'Next', config: {} }, 'cat-iter', o.thread)).version, 'v2');
  assert.deepEqual((await f.read()).experiments[o.id].members.filter((m) => m.role === 'iterate').map((m) => [m.catId, m.name]), [['cat-iter', '金渐层']]);
});

test('an objective from before governance execution had its own member keeps the preparer doing it', async (t) => {
  const f = await fixture(t), o = await f.create();
  // Like the objectives created before alpha.24, it still holds the template's placeholder members, an iterator without a cat among them.
  await retain(f.storage, ownerKey('owner'), (state) => {
    state.experiments[o.id].members = state.experiments[o.id].members.filter((m) => m.role !== 'iterate').concat({ role: 'iterate', name: '迭代成员', model: 'claude-opus-5-5' }, { role: 'metrics', name: '指标成员', model: 'gpt-5.6' });
    // A dialog draft from alpha.45–46 held bare ids.
    state.draft = { analysts: ['cat-old'] };
  });
  await f.activation().stop(); f.start();
  await until(f.read, (s) => s.experiments[o.id].members.every((m) => m.catId), 'placeholders removed');
  assert.deepEqual((await f.read()).experiments[o.id].members.map((m) => [m.role, m.catId]), [['prepare', 'codex'], ['evaluate', 'cat-b5ddoo9l'], ['iterate', 'codex']]);
  assert.equal((await f.read()).draft, undefined);
});

test('discussion members picked in the new-objective dialog are a draft until the objective exists: one per pick, × takes one out', async (t) => {
  const f = await fixture(t);
  const cats = [{ id: 'codex', name: '砚砚', model: 'gpt-5.6-sol' }, { id: 'cat-b5ddoo9l', name: '小狸', model: 'k3.1' }, { id: 'ana-1', name: '甲', model: 'm1' }, { id: 'ana-2', name: '乙', model: 'm2' }];
  for (const id of ['ana-1', 'ana-2']) assert.equal((await f.http('POST', { op: 'draftAnalyst', catId: id, cats })).status, 200);
  assert.equal((await f.http('POST', { op: 'draftAnalyst', catId: 'ana-2', on: false })).status, 200);
  assert.deepEqual((await f.read()).draft.analysts, [{ catId: 'ana-1', name: '甲', model: 'm1' }]);
  // The rows passed on creation fill in what the draft did not know yet.
  const o = await f.create({ cats: cats.map((c) => ({ ...c, handle: `@${c.id}`, on: true })) }), created = await f.read();
  assert.deepEqual(created.experiments[o.id].members.filter((m) => m.role === 'analyze').map((m) => [m.catId, m.name, m.model, m.handle]), [['ana-1', '甲', 'm1', '@ana-1']]);
  assert.equal(created.draft, undefined);
});

test('a winner waiting for confirmation asks the analysts for nothing: the next cycle is the confirmation', async (t) => {
  const f = await fixture(t), o = await f.create(); Object.assign(f.commands, pythonExecutor);
  await f.initialize(o, plan({ delta: 10, only_selection: true }));
  await retain(f.storage, ownerKey('owner'), (state) => {
    const proposed = state.experiments[o.id];
    proposed.versions.push({id:'v2',parent:'v1',change:'Proposed config',config:{},commit:null,current:false,status:'proposed',at:Date.now()});
    proposed.upcoming.groups[0].version = 'v2';
  });
  assert.equal((await f.http('POST', { op: 'analystAdd', objective: o.id, catId: 'ana-1', cats: [{ id: 'ana-1', name: '甲', model: 'm1' }] })).status, 200);
  const round = await execute(f, o), result = await report(f, o);
  assert.equal(result.confirmation.status, 'candidate'); assert.equal(result.analysts, undefined);
  const cards = () => f.sends.filter((s) => s.payload.elements.some((e) => e.kind === 'rich_block' && e.payload.title?.startsWith(`第 ${round.n} 周期结论`)));
  await until(async () => cards().length, (n) => n === 1, 'conclusion card');
  assert.equal(f.sends.filter((s) => s.wake?.catId === 'ana-1').length, 0);
  assert.match(JSON.stringify(cards()[0].payload), /今晚照旧/);
  const page = await f.http('GET', undefined, { view: 'exp', project: f.project, pick: `obj:${o.id}` });
  assert.equal(page.next.k, 'decide'); assert.equal(page.candidate, 'v2');
});

test('threshold guardrails veto faster groups and conclusion inputs show each crossed seed', async (t) => {
  const f = await fixture(t), o = await f.create(); Object.assign(f.commands, pythonExecutor);
  await f.initialize(o, { groups: [{ id: 'unsafe', label: 'Higher score with violations', vars: { delta: 100, cost: 3, quality: 0 } },
    { id: 'safe', label: 'Small safe gain', vars: { delta: 1 } }], seeds: [11, 23] }, { metrics: { version: 'E1', items: [
    { id: 'score', name: 'Score', how: 'metrics.score', dir: 'up' },
    { id: 'cost', name: 'Cost', how: 'metrics.cost', dir: 'down', guard: true, threshold: 2 },
    { id: 'quality', name: 'Quality', how: 'metrics.quality', dir: 'up', guard: true, threshold: 1 },
  ] } });
  await execute(f, o);
  const task = await f.tool('task', {}, 'cat-b5ddoo9l', o.thread);
  const unsafe = task.evaluate.comparison.groups.find((g) => g.group === 'unsafe');
  assert.equal(unsafe.mean, 117); assert.equal(unsafe.beatsControl, false); assert.equal(unsafe.eligible, false);
  assert.equal(unsafe.guardrails.filter((g) => !g.pass).length, 4);
  const result = await report(f, o); assert.equal(result.confirmation.group, 'safe');
});

test('non-zero and killed processes retry once without evidence; NaN and declared failures remain results', async (t) => {
  const f = await fixture(t), o = await f.create({ repair: '0' }); Object.assign(f.commands, pythonExecutor, { failureField: 'failed' });
  await f.initialize(o, { groups: [
    { id: 'exit', label: 'Non-zero', vars: { exit: true } }, { id: 'kill', label: 'Killed', vars: { kill: true } },
    { id: 'nan', label: 'NaN', vars: { nan: true } }, { id: 'real', label: 'Declared failure', vars: { failed: true, delta: 1000 } },
    { id: 'good', label: 'Still runs', vars: { delta: 1 } },
  ], seeds: [7] });
  const round = await execute(f, o);
  for (const group of ['exit', 'kill']) {
    const run = round.runs.find((r) => r.group === group);
    assert.equal(run.retries, 1); assert.equal(run.state, 'failed'); assert.equal(run.error.kind, 'env'); assert.equal(run.evidence, false);
    assert.equal(run.attempts.length, 2); assert.ok(run.attempts.every((a) => a.error.kind === 'env'));
  }
  for (const group of ['nan', 'real']) {
    const run = round.runs.find((r) => r.group === group);
    assert.equal(run.retries, 0); assert.equal(run.state, 'done'); assert.equal(run.error.kind, 'real'); assert.equal(run.evidence, true);
  }
  assert.equal(round.runs.find((r) => r.group === 'nan').metrics.score, 'NaN');
  const good = round.runs.find((r) => r.group === 'good'); assert.equal(good.state, 'done');
  assert.equal(good.env.python, 'fixture-python'); assert.equal(good.env.driver, 'fixture-driver'); assert.equal(good.env.data, 'sample-data-v1');
  const result = await report(f, o);
  assert.equal(result.comparison.matrix.find((m) => m.group === 'exit').n, 0);
  assert.equal(result.confirmation.group, 'good');
});

test('target adoption and the cycle budget stop new cycles after conclusions and deliver reasons', async (t) => {
  for (const condition of ['target', 'budget']) await t.test(condition, async (t) => {
    const f = await fixture(t), o = await f.create(condition === 'target' ? { target: 'Score ≥ 25' } : { rounds: '1' });
    Object.assign(f.commands, pythonExecutor);
    await f.initialize(o, condition === 'target' ? plan({ delta: 10 }) : { groups: [{ id: 'control', label: 'Control', vars: {}, control: true }], seeds: [11, 23] });
    const cycles = condition === 'target' ? 2 : 1;
    for (let n = 1; n <= cycles; n++) {
      await execute(f, o); const result = await report(f, o);
      if (n < cycles) { assert.equal(result.stop, null); await decide(f, o); }
    }
    const d = (await f.read()).experiments[o.id];
    assert.equal(d.objective.state, 'done');
    assert.equal(d.objective.stopReason.kind, condition === 'budget' ? 'maxCycles' : condition);
    assert.ok(f.sends.some((s) => s.payload.elements.some((e) => e.kind === 'rich_block' && e.payload.title === d.objective.stopReason.text)));
    // The last conclusion asks for no direction; its stop card comes after it.
    const titles = d.messages.map((m) => m.title), last = d.messages.find((m) => m.title.startsWith(`第 ${cycles} 周期结论`));
    assert.ok(!last.body.includes('在 RSI 页面选择方向'));
    assert.ok(titles.indexOf(last.title) < titles.indexOf(d.objective.stopReason.text));
    assert.ok((await f.http('POST', { op: 'runCycle', objective: o.id })).error);
    await f.activation().actions['rsi.tick']();
    assert.equal((await f.read()).experiments[o.id].rounds.length, cycles);
    if (condition !== 'target') return;
    // A finished objective continues when its stop conditions change: the notice opens them, and the next cycle can run.
    const page = await f.http('GET', undefined, { view: 'exp', project: f.project, pick: `obj:${o.id}` });
    assert.equal(page.next.k, 'done'); assert.ok(page.next.stop.endsWith('-stop'));
    assert.equal((await f.http('POST', { op: 'prep', objective: o.id, id: page.next.stop, action: 'edit' })).act, 'dialog');
    assert.equal((await f.http('POST', { op: 'stop', objective: o.id, target: 'Score ≥ 1000', rounds: '' })).status, 200);
    assert.equal((await f.read()).experiments[o.id].objective.state, 'running');
    assert.equal((await execute(f, o)).n, cycles + 1);
  });
});

test('schedule handler uses the confirmed local window, readiness, idle state and previous decisions with a fake clock', async (t) => {
  const f = await fixture(t), o = await f.create(); await f.initialize(o, plan({ delta: 1 }), { window: '每晚 20:00–08:00' });
  t.mock.timers.enable({ apis: ['Date'], now: new Date(2026, 10, 15, 19, 59).getTime() });
  const tick = () => f.activation().actions['rsi.tick']();
  const at = (day, hour, minute = 0) => t.mock.timers.setTime(new Date(2026, 10, day, hour, minute).getTime());
  await tick(); assert.equal((await f.read()).experiments[o.id].rounds.length, 0);
  assert.equal((await f.http('POST', { op: 'life', action: 'start', objective: o.id })).status, 200);
  await tick(); assert.equal((await f.read()).experiments[o.id].rounds.length, 0);
  at(15, 20);
  await Promise.all([tick(), tick()]);
  assert.equal((await f.read()).experiments[o.id].rounds.length, 1);
  await until(f.read, (s) => s.experiments[o.id].rounds[0].state === 'evaluating');
  await tick(); assert.equal((await f.read()).experiments[o.id].rounds.length, 1);
  await report(f, o); await tick(); assert.equal((await f.read()).experiments[o.id].rounds.length, 1);
  await decide(f, o);
  await f.http('POST', { op: 'life', action: 'pause', objective: o.id });
  await tick(); assert.equal((await f.read()).experiments[o.id].rounds.length, 1);
  await f.http('POST', { op: 'life', action: 'resume', objective: o.id });
  at(16, 8); await tick(); assert.equal((await f.read()).experiments[o.id].rounds.length, 1);
  at(16, 0); await tick(); assert.equal((await f.read()).experiments[o.id].rounds.length, 2);
  await until(f.read, (s) => s.experiments[o.id].rounds[1].state === 'evaluating');
  await report(f, o); await decide(f, o); at(16, 19); await tick();
  assert.equal((await f.read()).experiments[o.id].rounds.length, 2);
});

test('objectives sharing a run window take turns: the one whose last cycle started longest ago starts next', async (t) => {
  const f = await fixture(t), a = await f.create(), b = await f.create();
  for (const o of [a, b]) await f.initialize(o, plan({ delta: 1 }), { window: '每晚 20:00–08:00' });
  t.mock.timers.enable({ apis: ['Date'], now: new Date(2026, 10, 15, 19, 59).getTime() });
  for (const o of [a, b]) assert.equal((await f.http('POST', { op: 'life', action: 'start', objective: o.id })).status, 200);
  const order = [];
  for (const minute of [1, 2, 3]) {
    const at = new Date(2026, 10, 15, 20, minute).getTime();
    t.mock.timers.setTime(at);
    await f.activation().actions['rsi.tick']();
    const s = await f.read(), started = [a, b].find((o) => s.experiments[o.id].rounds.some((r) => r.start === at));
    assert.ok(started, `a cycle starts at 20:0${minute}`);
    order.push(started === a ? 'a' : 'b');
    await until(f.read, (s) => s.experiments[started.id].rounds.find((r) => r.start === at).state === 'evaluating');
    await report(f, started); await decide(f, started);
  }
  assert.deepEqual(order, ['a', 'b', 'a']);
});

test('the runs of a cycle started later wait for those of one started earlier, whichever objective it belongs to', async (t) => {
  const f = await fixture(t), a = await f.create(), b = await f.create();
  for (const o of [a, b]) await f.initialize(o, plan({ delta: 1 }));
  t.mock.timers.enable({ apis: ['Date'], now: new Date(2026, 10, 15, 12, 0).getTime() });
  assert.equal((await f.http('POST', { op: 'runCycle', objective: b.id })).status, 200);
  t.mock.timers.setTime(new Date(2026, 10, 15, 12, 1).getTime());
  assert.equal((await f.http('POST', { op: 'runCycle', objective: a.id })).status, 200);
  await until(f.read, (s) => [a, b].every((o) => s.experiments[o.id].rounds[0].state === 'evaluating'), 'both cycles ran');
  const starts = (await readFile(join(f.project, 'starts'), 'utf8')).trim().split('\n').map((run) => run.includes(b.id) ? 'b' : 'a');
  assert.deepEqual(starts, ['b', 'b', 'b', 'b', 'a', 'a', 'a', 'a']);
});

test('a conclusion nobody decides within 30 minutes of the run window goes on with its plan', async (t) => {
  const f = await fixture(t), o = await f.create(); await f.initialize(o, losing, { window: '每晚 20:00–08:00' });
  t.mock.timers.enable({ apis: ['Date'], now: new Date(2026, 10, 15, 19, 59).getTime() });
  const tick = () => f.activation().actions['rsi.tick']();
  const at = (day, hour, minute = 0) => t.mock.timers.setTime(new Date(2026, 10, day, hour, minute).getTime());
  assert.equal((await f.http('POST', { op: 'life', action: 'start', objective: o.id })).status, 200);
  at(15, 20); await tick();
  await until(f.read, (s) => s.experiments[o.id].rounds[0]?.state === 'evaluating');
  await report(f, o);
  // Still within the wait: the conclusion waits for you.
  at(15, 20, 29); await tick();
  let d = (await f.read()).experiments[o.id];
  assert.equal(d.rounds[0].decision, null); assert.equal(d.objective.state, 'pending');
  // Past it: RSI decides to go on with the plan the conclusion set, and the next cycle starts.
  at(15, 20, 31); await tick();
  d = (await f.read()).experiments[o.id];
  assert.deepEqual([d.rounds[0].decision.pick, d.rounds[0].decision.by], ['same', 'RSI']);
  assert.equal(d.rounds.length, 2);
  assert.deepEqual(d.rounds[1].plan.groups.map((g) => g.id), d.rounds[0].plan.groups.map((g) => g.id));
  assert.ok(d.rounds[1].plan.seeds.every((s) => !d.rounds[0].plan.seeds.includes(s)));
  assert.ok(f.sends.some((s) => s.payload.elements.some((e) => e.kind === 'rich_block' && e.payload.title === '第 1 周期：没人回应，按当前计划继续')));
});

const night = new Date(2026, 10, 15, 22).getTime(), day = new Date(2026, 10, 15, 12).getTime();
// Concludes the latest cycle at the given time with these directions, each citing the earlier cycles.
async function concludeAt(t, f, o, time, options) {
  t.mock.timers.setTime(time);
  const task = await f.tool('task', {}, 'cat-b5ddoo9l', o.thread);
  const result = await f.tool('conclude', { cycle: task.evaluate.cycle, verdict: 'tune', findings: 'Measured',
    options: options.map((x) => ({ why: 'w', ...x, cites: task.evaluate.library.map((d) => d.id) })) }, 'cat-b5ddoo9l', o.thread);
  assert.equal(result.ok, true, JSON.stringify(result));
  return (await f.read()).experiments[o.id];
}

test('inside the run window the first direction of a kind the objective allows is adopted without a person; other kinds, and conclusions outside the window, wait', async (t) => {
  const f = await fixture(t), o = await f.create({ auto: 'default' }); await f.initialize(o, losing);
  t.mock.timers.enable({ apis: ['Date'], now: day });
  for (const [time, kind] of [[day, 'variable'], [night, 'code']]) {
    await execute(f, o);
    const d = await concludeAt(t, f, o, time, [{ k: 'lr', title: 'Lower rate', kind }]);
    assert.equal(d.rounds.at(-1).decision, null); assert.equal(d.versionRequest, undefined); assert.equal(d.objective.state, 'pending');
    await decide(f, o);
  }
  await execute(f, o);
  const d = await concludeAt(t, f, o, night, [{ k: 'lr', title: 'Lower rate', kind: 'variable', expect: { lo: 0, hi: 1 } }, { k: 'rewrite', title: 'Rewrite', kind: 'code' }]);
  assert.deepEqual([d.rounds[2].decision.pick, d.rounds[2].decision.directionId, d.rounds[2].decision.by], ['direction', 'lr', 'RSI']);
  assert.equal(d.versionRequest, undefined);
  assert.equal(d.rounds[2].govSkipped.reason, 'variable');
  assert.equal(d.rounds[2].variablePrediction.direction, 'lr');
  assert.ok(d.exec.design);
  await until(async () => f.sends.some(s => s.wake?.catId === 'codex' && textOf(s).includes('按第 3 周期采纳的「Lower rate」提交下一周期')), Boolean, 'preparation wake');
  assert.ok(f.sends.some((s) => s.payload.elements.some((e) => e.kind === 'rich_block' && e.payload.title === '第 3 周期：夜里按规则采纳「Lower rate」')));
});

test('at night the analysts’ first direction is adopted only when they agree, the first analyst’s for them', async (t) => {
  const f = await fixture(t), o = await f.create(); await f.initialize(o, losing);
  // An objective created before the setting has none: the default applies.
  await retain(f.storage, ownerKey('owner'), (state) => { delete state.experiments[o.id].policy.auto; });
  const cats = [{ id: 'ana-1', name: '甲', model: 'm1' }, { id: 'ana-2', name: '乙', model: 'm2' }];
  for (const c of cats) await f.http('POST', { op: 'analystAdd', objective: o.id, catId: c.id, cats });
  t.mock.timers.enable({ apis: ['Date'], now: night });
  for (const [target, agree] of [['steps', false], ['lr', true]]) {
    const round = await execute(f, o);
    await f.tool('task', {}, 'cat-b5ddoo9l', o.thread);
    assert.equal((await f.tool('conclude', { cycle: round.n, verdict: 'tune', findings: 'Measured' }, 'cat-b5ddoo9l', o.thread)).ok, true);
    // 乙 proposes first; 甲, the first analyst, still speaks for them.
    for (const [id, x] of [['ana-2', target], ['ana-1', 'lr']]) {
      const task = await f.tool('task', {}, id, o.thread);
      assert.equal((await f.tool('propose', { cycle: round.n, options: [{ k: x, title: x, why: 'w', kind: 'variable', target: x, cites: task.analyze.library.map((d) => d.id) }] }, id, o.thread)).ok, true);
    }
    const r = (await f.read()).experiments[o.id].rounds.at(-1);
    assert.equal(r.report.agree, agree);
    if (agree) assert.deepEqual([r.decision.directionId, r.decision.by], ['lr-ana-1', 'RSI']);
    else { assert.equal(r.decision, null); await decide(f, o); }
  }
});

test('inside the run window a candidate is confirmed at once', async (t) => {
  const f = await fixture(t), o = await f.create({ auto: 'execution' }); await f.initialize(o);
  t.mock.timers.enable({ apis: ['Date'], now: night });
  await execute(f, o);
  const d = await concludeAt(t, f, o, night, [{ k: 'lr', title: 'Lower rate', kind: 'code' }]);
  assert.equal(d.candidate.cycle, 1);
  assert.deepEqual([d.rounds[0].decision.pick, d.rounds[0].decision.by, d.rounds[0].decision.note], ['same', 'RSI', '有候选：直接换新种子复验']);
  await f.activation().actions['rsi.tick']();
  const rounds = (await f.read()).experiments[o.id].rounds;
  assert.equal(rounds.length, 2); assert.ok(rounds[1].plan.groups.some((g) => g.confirm));
});

test('what the night may decide by itself is chosen at creation and changed later; 都等我定 adopts nothing', async (t) => {
  const f = await fixture(t);
  assert.match((await f.http('POST', { op: 'new', project: '', thread: 'source', statement: 'X', prepare: 'codex', evaluate: 'cat-b5ddoo9l', auto: 'code', cats: [] })).error, /夜里可以自己定的方向/);
  // Left empty, it is the default.
  const o = await f.create({ auto: '' });
  let d = (await f.read()).experiments[o.id], item = d.prep.find((p) => p.id.endsWith('-auto'));
  assert.deepEqual(d.policy.auto, ['execution', 'variable']); assert.equal(item.title, '夜里可以自己定的方向'); assert.match(item.value, /^执行修复和调变量/);
  assert.deepEqual((await f.http('POST', { op: 'prep', objective: o.id, id: item.id, action: 'edit' })).args, { kind: 'rsiAuto', objective: o.id, auto: 'default' });
  assert.equal((await f.http('POST', { op: 'auto', objective: o.id, auto: 'all' })).status, 400);
  assert.equal((await f.http('POST', { op: 'auto', objective: o.id, auto: 'none' })).status, 200);
  d = (await f.read()).experiments[o.id];
  assert.deepEqual(d.policy.auto, []); assert.match(d.prep.find((p) => p.id === item.id).value, /^都等你定/);
  assert.ok(d.messages.some((m) => m.title === '你改了夜里可以自己定的方向'));
  await f.initialize(o, losing);
  t.mock.timers.enable({ apis: ['Date'], now: night });
  await execute(f, o);
  assert.equal((await concludeAt(t, f, o, night, [{ k: 'lr', title: 'Lower rate', kind: 'variable' }])).rounds[0].decision, null);
});

// The project is broken until the marker file goes: a stand-in for the code a governance member fixes.
const breakable = (f) => Object.assign(f.commands, { submit: `test ! -f broken && ${f.commands.submit}`, analyze: 'echo "missing build: broken marker"' });
const failing = (f, o) => f.http('POST', { op: 'runCycle', objective: o.id }).then(() => until(f.read, (s) => ['repairing', 'evaluating'].includes(s.experiments[o.id].rounds.at(-1)?.state)));
const one = { groups: [{ id: 'control', label: 'Control', vars: {}, control: true }], seeds: [11] };

test('a cycle whose runs fail goes to the governance member, who fixes it, and the plan runs again on the fixed version', async (t) => {
  const f = await fixture(t), o = await f.create(); breakable(f);
  await f.initialize(o, losing);
  await writeFile(join(f.project, 'broken'), '');
  let d = (await failing(f, o)).experiments[o.id];
  assert.equal(d.rounds[0].state, 'repairing');
  const repair = textOf(await until(async () => f.sends.find((s) => s.wake?.catId === 'codex' && textOf(s).startsWith('第 1 周期运行失败，请修')), Boolean, 'repair wake'));
  assert.ok(repair.split('\n').at(-1).startsWith('@codex ') && repair.includes('在单独的 git worktree 里'), repair);
  const task = await f.tool('task', {}, 'codex', o.thread);
  assert.equal(task.version.repair.signature, 'missing build: broken marker');
  assert.equal(task.version.repair.failures[0].step, 'submit');
  await rm(join(f.project, 'broken'));
  assert.deepEqual(await f.tool('version', { change: 'Fix the build', config: {} }, 'codex', o.thread), { ok: true, version: 'v1', revision: 1 });
  d = (await f.read()).experiments[o.id];
  assert.equal(d.rounds[0].state, 'repaired'); assert.equal(d.objective.currentVersion, 'v1'); assert.equal(d.repairs.length, 1);
  assert.equal(d.versions.length, 1); assert.equal(d.versions[0].revisions[0].kind, 'repair');
  assert.deepEqual(d.upcoming.groups.map((g) => [g.id, g.version]), [['control', 'v1'], ['change', 'v1']]);
  const again = await execute(f, o);
  assert.ok(again.runs.every((r) => r.state === 'done' && !r.error));
  assert.ok(f.sends.some((s) => s.payload.elements.some((e) => e.kind === 'rich_block' && e.payload.title === '第 1 周期运行失败，交给 砚砚 修')));
});

test('the same failure three times in a row goes to the evaluator', async (t) => {
  const f = await fixture(t), o = await f.create(); breakable(f);
  await f.initialize(o, one);
  await writeFile(join(f.project, 'broken'), '');
  for (const n of [1, 2]) {
    assert.equal((await failing(f, o)).experiments[o.id].rounds.at(-1).state, 'repairing');
    await f.tool('task', {}, 'codex', o.thread);
    assert.deepEqual(await f.tool('version', { change: `Attempt ${n}`, config: {} }, 'codex', o.thread), { ok: true, version: 'v1', revision: n });
  }
  assert.equal((await failing(f, o)).experiments[o.id].rounds.at(-1).state, 'evaluating');
});

test('a repair the member cannot make, or does not make in time, goes to the evaluator', async (t) => {
  const f = await fixture(t), o = await f.create(); breakable(f);
  await f.initialize(o, one);
  await writeFile(join(f.project, 'broken'), '');
  await failing(f, o);
  await f.tool('task', {}, 'codex', o.thread);
  assert.equal((await f.tool('version', { cannot: 'Needs a driver upgrade' }, 'codex', o.thread)).evaluating, true);
  let d = (await f.read()).experiments[o.id];
  assert.equal(d.rounds[0].state, 'evaluating'); assert.equal(d.versionRequest, undefined);
  assert.ok(d.messages.some((m) => m.title === '第 1 周期的运行失败没有修好' && m.body.includes('Needs a driver upgrade')));
  await report(f, o, 'insufficient'); await decide(f, o);
  // The next failure waits for its repair; an hour later the schedule gives it to the evaluator.
  assert.equal((await failing(f, o)).experiments[o.id].rounds.at(-1).state, 'repairing');
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 61 * 60_000 });
  await f.activation().actions['rsi.tick']();
  d = (await f.read()).experiments[o.id];
  // Run in the hour before 08:00, the same tick also sends the summary of the window that just closed.
  assert.equal(d.rounds.at(-1).state, 'evaluating'); assert.ok(d.messages.some((m) => m.body.includes('60 分钟内没修好')));
});

test('how many failures a night fixes by itself is set at creation and changed later; 0 leaves failures to the evaluator', async (t) => {
  const f = await fixture(t);
  assert.ok((await f.http('POST', { op: 'new', project: '', thread: 'source', statement: 'X', prepare: 'codex', evaluate: 'cat-b5ddoo9l', repair: 'many', cats: [] })).error);
  const o = await f.create({ repair: '1' }); breakable(f);
  let d = (await f.read()).experiments[o.id], item = d.prep.find((p) => p.id.endsWith('-repair'));
  assert.equal(d.policy.repair, 1); assert.match(item.value, /每晚最多 1 次/);
  assert.deepEqual((await f.http('POST', { op: 'prep', objective: o.id, id: item.id, action: 'edit' })).args, { kind: 'rsiRepair', objective: o.id, repair: '1' });
  await f.initialize(o, one);
  await writeFile(join(f.project, 'broken'), '');
  // The night's one repair is used...
  await failing(f, o); await f.tool('task', {}, 'codex', o.thread);
  await f.tool('version', { change: 'Attempt', config: {} }, 'codex', o.thread);
  // ...so the next failure goes to the evaluator.
  assert.equal((await failing(f, o)).experiments[o.id].rounds.at(-1).state, 'evaluating');
  assert.equal((await f.http('POST', { op: 'repair', objective: o.id, repair: '0' })).status, 200);
  d = (await f.read()).experiments[o.id];
  assert.equal(d.policy.repair, 0); assert.match(d.prep.find((p) => p.id.endsWith('-repair')).value, /^不自动修/);
});

test('the first tick after a run window closes sends one summary of it built from the records; a quiet night sends none', async (t) => {
  const f = await fixture(t), o = await f.create({ auto: 'default' }); breakable(f);
  await f.initialize(o, losing);
  await writeFile(join(f.project, 'broken'), '');
  t.mock.timers.enable({ apis: ['Date'], now: new Date(2026, 10, 15, 19, 59).getTime() });
  const tick = () => f.activation().actions['rsi.tick']();
  const at = (day, hour, minute = 0) => t.mock.timers.setTime(new Date(2026, 10, day, hour, minute).getTime());
  const digests = () => f.sends.flatMap((s) => s.payload.elements).filter((e) => e.kind === 'rich_block' && e.payload.title.startsWith('夜间总结'));
  assert.equal((await f.http('POST', { op: 'life', action: 'start', objective: o.id })).status, 200);
  // Cycle 1 fails and v1 receives an execution revision; cycle 2 reruns its plan and goes on by 照旧; cycle 3's variable is adopted by rule.
  at(15, 20); await tick();
  await until(f.read, (s) => s.experiments[o.id].rounds[0]?.state === 'repairing');
  await f.tool('task', {}, 'codex', o.thread); await rm(join(f.project, 'broken'));
  assert.deepEqual(await f.tool('version', { change: 'Fix the build', config: {} }, 'codex', o.thread), { ok: true, version: 'v1', revision: 1 });
  await tick();
  await until(f.read, (s) => s.experiments[o.id].rounds[1]?.state === 'evaluating');
  await report(f, o);
  at(15, 20, 31); await tick();
  await until(f.read, (s) => s.experiments[o.id].rounds[2]?.state === 'evaluating');
  await concludeAt(t, f, o, night, [{ k: 'lr', title: 'Lower rate', kind: 'variable' }]);
  at(16, 7, 59); await tick(); assert.equal(digests().length, 0);
  at(16, 8, 1); await tick();
  assert.deepEqual(digests().map((e) => [e.payload.title, e.payload.bodyMarkdown]), [['夜间总结 · 11月15日', [
    '第 1 周期（v1）：已修复，由 v1 r1 重跑\n第 2 周期（v1）：tune · Measured against this cycle’s control\n第 3 周期（v1）：tune · Measured',
    '夜里自己定的：照旧 1 次；按规则采纳「Lower rate」', 'v1 r1 修了「missing build: broken marker」', '现在：等实验准备提交下一周期计划'].join('\n\n')]]);
  at(16, 8, 4); await tick(); assert.equal(digests().length, 1);
  // The next night nothing starts, is decided or repaired.
  at(17, 8, 1); await tick(); assert.equal(digests().length, 1);
});

test('members can be changed after creation; work waiting for a role goes to its new member', async (t) => {
  const f = await fixture(t), o = await f.create(); await f.initialize(o, losing);
  const round = await execute(f, o);
  const cats = [{ id: 'codex', name: '砚砚', model: 'gpt-5.6-sol' }, { id: 'cat-b5ddoo9l', name: '小狸', model: 'k3.1' }, { id: 'cat-new', name: '新评估', model: 'm9' }];
  assert.equal((await f.http('POST', { op: 'members', objective: o.id, prepare: 'codex', evaluate: 'cat-new', iterate: 'codex', cats })).status, 200);
  assert.deepEqual((await f.read()).experiments[o.id].members.filter((m) => m.role === 'evaluate').map((m) => [m.catId, m.name, m.model]), [['cat-new', '新评估', 'm9']]);
  // The cycle waiting for its conclusion goes to the new evaluator; the old one has no turn.
  await until(async () => f.sends.filter((s) => s.wake?.catId === 'cat-new').length, (n) => n === 1, 'new evaluator wake');
  assert.equal((await f.tool('task', {}, 'cat-b5ddoo9l', o.thread)).status, 403);
  assert.equal((await f.tool('task', {}, 'cat-new', o.thread)).evaluate.cycle, round.n);
  const page = await f.http('GET', undefined, { view: 'exp', project: f.project, pick: `obj:${o.id}` });
  assert.deepEqual(page.memberIds, { prepare: 'codex', evaluate: 'cat-new', iterate: 'codex' });
  // Single-member roles are listed; discussion members are the chips of their own row; the policy row says what the night may decide.
  assert.deepEqual(page.roleMembers.map((m) => m.role), ['prepare', 'evaluate', 'iterate']); assert.deepEqual(page.discussion, []);
  assert.equal(page.policy.autoText.t, 'rsi.exp.pol.manual');
});

const asyncExecutor = { preflight: 'test -f async-executor.sh', submit: 'sh async-executor.sh submit {config} {run} {seed}',
  get: 'sh async-executor.sh get {run} {job}', cancel: 'sh async-executor.sh cancel {run} {job}', collect: '{run}/metrics.json' };

test('async submit persists literal job ids, polls get to completion, then collects results', async (t) => {
  const f = await fixture(t), o = await f.create(); Object.assign(f.commands, asyncExecutor);
  await f.initialize(o, { groups: [{ id: 'control', label: 'Async control', vars: {}, control: true }], seeds: [11, 23] });
  const round = await execute(f, o);
  assert.ok(round.runs.every((r) => r.state === 'done' && r.metrics.score === r.seed && r.attempts[0].jobId === 'job with spaces;literal'));
  for (const run of round.runs) {
    assert.equal((await readFile(join(run.directory, 'polls'), 'utf8')).trim(), '2');
    assert.equal((await readFile(join(run.directory, 'submits'), 'utf8')).trim(), '1');
  }
});

test('stopping async polling calls optional cancel and preserves retryable interruption', async (t) => {
  const f = await fixture(t), o = await f.create(); Object.assign(f.commands, asyncExecutor);
  await f.initialize(o, { groups: [{ id: 'control', label: 'Async control', vars: {}, control: true }], seeds: [7] });
  await f.http('POST', { op: 'runCycle', objective: o.id });
  const state = await until(f.read, (s) => s.experiments[o.id].rounds[0]?.runs[0]?.jobId);
  const directory = state.experiments[o.id].rounds[0].runs[0].directory;
  await f.activation().stop();
  assert.equal((await readFile(join(directory, 'cancelled'), 'utf8')).trim(), 'job with spaces;literal');
  const d = (await f.read()).experiments[o.id]; assert.equal(d.rounds[0].state, 'interrupted'); assert.equal(d.rounds[0].runs[0].retryable, true);
});

test('alpha.116: stop() during unreaped exited child window does not throw EPERM and still cancels remote job', async (t) => {
  const f = await fixture(t), o = await f.create();
  Object.assign(f.commands, asyncExecutor, {
    get: 'node -e "const fs=require(\'fs\');fs.writeFileSync(process.argv[1]+\'/get-started\',\'1\');setTimeout(()=>console.log(JSON.stringify({state:\'running\'})),400)" {run}',
  });
  await f.initialize(o, { groups: [{ id: 'control', label: 'Async control', vars: {}, control: true }], seeds: [7] });
  await f.http('POST', { op: 'runCycle', objective: o.id });
  const state = await until(f.read, (s) => s.experiments[o.id].rounds[0]?.runs[0]?.jobId);
  const directory = state.experiments[o.id].rounds[0].runs[0].directory;
  // Wait for the `get` child to spawn & write its marker, then synchronously block the event loop past its 400ms exit
  // so the child exits into an unreaped zombie state before Node processes its exit/close event (reproducing macOS EPERM).
  await until(() => readFile(join(directory, 'get-started'), 'utf8').catch(() => ''), (v) => v === '1');
  const end = Date.now() + 1000;
  while (Date.now() < end) { /* intentional sync block so child exits before reaping */ }
  await f.activation().stop();
  assert.equal((await readFile(join(directory, 'cancelled'), 'utf8')).trim(), 'job with spaces;literal');
  const d = (await f.read()).experiments[o.id];
  assert.equal(d.rounds[0].state, 'interrupted');
  assert.equal(d.rounds[0].runs[0].retryable, true);
});

test('async executors without cancel resume a persisted job after restart without resubmitting', async (t) => {
  const f = await fixture(t), o = await f.create(); Object.assign(f.commands, asyncExecutor); delete f.commands.cancel;
  await f.initialize(o, { groups: [{ id: 'control', label: 'Async control', vars: {}, control: true }], seeds: [7] });
  await f.http('POST', { op: 'runCycle', objective: o.id });
  await until(f.read, (s) => s.experiments[o.id].rounds[0]?.runs[0]?.jobId);
  await f.activation().stop(); f.start();
  await f.http('GET', undefined, { view: 'exp', project: f.project, pick: `obj:${o.id}` });
  const d = (await until(f.read, (s) => s.experiments[o.id].rounds[0].state === 'evaluating')).experiments[o.id];
  const run = d.rounds[0].runs[0]; assert.equal(run.state, 'done'); assert.equal(run.metrics.score, 7);
  assert.equal((await readFile(join(run.directory, 'submits'), 'utf8')).trim(), '1');
});

test('async jobs are polled at the registered interval; past the timeout a job is cancelled and retried once as an environment failure', async (t) => {
  const f = await fixture(t), o = await f.create({ repair: '0' });
  // The stuck group's job never leaves running.
  Object.assign(f.commands, asyncExecutor, { get: `grep -q stuck {config} && echo '{"state":"running"}' || ${asyncExecutor.get}`, cancel: 'echo {job} >> cancels', poll: 2, timeout: 2 });
  await f.initialize(o, { groups: [{ id: 'control', label: 'Control', vars: {}, control: true }, { id: 'stuck', label: 'Stuck', vars: { stuck: true } }], seeds: [11] });
  const [done, stuck] = (await execute(f, o)).runs;
  // Done at its second get, two seconds after the first.
  assert.equal(done.state, 'done'); assert.ok(done.end - done.start >= 2000, String(done.end - done.start));
  assert.equal(stuck.state, 'failed'); assert.equal(stuck.attempts.length, 2); assert.match(stuck.error.raw, /超过 2 秒没结束/);
  // Each attempt's job is cancelled once, the one that fails for good too.
  assert.deepEqual((await readFile(join(f.project, 'cancels'), 'utf8')).trim().split('\n'), ['job with spaces;literal', 'job with spaces;literal']);
});

test('a job that fails for good is cancelled once; its first failure is retried without', async (t) => {
  const f = await fixture(t), o = await f.create({ repair: '0' });
  Object.assign(f.commands, asyncExecutor, { get: `echo '{"state":"failed","reason":"node lost"}'`, cancel: 'echo {job} >> cancels' });
  await f.initialize(o, one);
  const run = (await execute(f, o)).runs[0];
  assert.equal(run.state, 'failed'); assert.equal(run.attempts.length, 2);
  assert.equal((await readFile(join(f.project, 'cancels'), 'utf8')).trim(), 'job with spaces;literal');
});

test('a cycle the schedule started stops at its window’s end and goes on the next night; one started from the page does not stop', async (t) => {
  const f = await fixture(t), o = await f.create();
  // A run counts its start, then sleeps as long as the project's nap file says.
  Object.assign(f.commands, { submit: `echo {seed} >> starts && sleep "$(cat nap)" && echo '{"score":1}' > {run}/metrics.json` });
  await writeFile(join(f.project, 'nap'), '30');
  await f.initialize(o, { groups: [{ id: 'control', label: 'Control', vars: {}, control: true }], seeds: [1, 2] }, { window: '每晚 20:00–08:00' });
  t.mock.timers.enable({ apis: ['Date'], now: new Date(2026, 10, 15, 19, 59).getTime() });
  const tick = () => f.activation().actions['rsi.tick']();
  const at = (day, hour) => t.mock.timers.setTime(new Date(2026, 10, day, hour).getTime());
  const starts = () => readFile(join(f.project, 'starts'), 'utf8').then((s) => s.split('\n').length - 1, () => 0);
  assert.equal((await f.http('POST', { op: 'life', action: 'start', objective: o.id })).status, 200);
  at(15, 20); await tick();
  await until(starts, (n) => n === 1, 'first run');
  // At the window's end the running run is stopped and waits with the queued one, counting no retry or attempt.
  at(16, 8); await tick();
  let d = (await until(f.read, (s) => s.experiments[o.id].rounds[0].runs[0].state === 'queued', 'held run')).experiments[o.id];
  assert.equal(d.rounds[0].state, 'running');
  assert.deepEqual(d.rounds[0].runs.map((r) => [r.state, r.retries, r.attempts.length]), [['queued', 0, 0], ['queued', 0, 0]]);
  // The next night both run once the window opens.
  await writeFile(join(f.project, 'nap'), '0');
  at(16, 20); await tick();
  d = (await until(f.read, (s) => s.experiments[o.id].rounds[0].state === 'evaluating')).experiments[o.id];
  assert.ok(d.rounds[0].runs.every((r) => r.state === 'done' && r.attempts.length === 1 && r.start >= new Date(2026, 10, 16, 20).getTime()));
  assert.equal(await starts(), 3);
  // Started with 跑一轮 outside the window, a cycle's run goes on through the tick.
  await report(f, o); await decide(f, o);
  await writeFile(join(f.project, 'nap'), '1');
  at(17, 12);
  assert.equal((await f.http('POST', { op: 'runCycle', objective: o.id })).status, 200);
  await until(starts, (n) => n === 4, 'page run');
  await tick();
  d = (await until(f.read, (s) => s.experiments[o.id].rounds[1]?.state === 'evaluating')).experiments[o.id];
  assert.ok(d.rounds[1].runs.every((r) => r.state === 'done')); assert.equal(await starts(), 5);
});

test('collect gets the run’s start and the end of its submit in epoch seconds, to cut its part out of logs that accumulate across runs', async (t) => {
  const f = await fixture(t), o = await f.create();
  f.commands.collect = 'echo {start} {end} > {run}/span && cat {run}/metrics.json';
  await f.initialize(o, one);
  const run = (await execute(f, o)).runs[0];
  const [start, end] = (await readFile(join(run.directory, 'span'), 'utf8')).split(' ').map(Number);
  assert.equal(start, Math.floor(run.start / 1000)); assert.ok(start <= end && end <= run.end / 1000, `${start} ${end}`);
});

test('an environment failure during confirmation retains the candidate and asks no analyst', async (t) => {
  const f = await fixture(t), o = await f.create({ repair: '0' }); Object.assign(f.commands, pythonExecutor);
  await f.initialize(o, plan({ delta: 2 }));
  await f.http('POST', { op: 'analystAdd', objective: o.id, catId: 'ana-1', cats: [{ id: 'ana-1', name: '甲', model: 'm1' }] });
  await execute(f, o); await report(f, o); await decide(f, o);
  const source = await readFile(join(f.project, 'experiment.py'), 'utf8');
  await writeFile(join(f.project, 'experiment.py'), source.replace("if config.get('kill'):", "if int(seed) > 23 and config.get('delta'):\n    sys.exit(9)\nif config.get('kill'):"));
  await execute(f, o);
  const result = await report(f, o, 'insufficient');
  assert.equal(result.confirmation.status, 'insufficient'); assert.equal(result.stop, null);
  // The candidate stays and the next cycle confirms it again: no analyst is asked.
  assert.equal(result.analysts, undefined);
  let d = (await f.read()).experiments[o.id]; assert.ok(d.candidate); assert.equal(d.objective.currentVersion, 'v1');
  await writeFile(join(f.project, 'experiment.py'), source);
  await decide(f, o); const third = await execute(f, o); assert.ok(third.plan.seeds.every((s) => s > 25));
  const confirmed = await report(f, o); assert.equal(confirmed.confirmation.status, 'confirmed'); assert.deepEqual(confirmed.analysts, ['ana-1']);
  d = (await f.read()).experiments[o.id]; assert.equal(d.objective.currentVersion, 'v2');
});

test('a step that becomes the caller’s during its turn is handed over in the reply, not by a second wake; a turn that ends with it open wakes once', async (t) => {
  const f = await fixture(t), o = await f.create();
  const own = (step, value) => step.examples ? step.examples.map((x) => ({ id: `own-${x.id}`, title: `Own ${x.title}`, value })) : step.items.filter((i) => !i.userOwned).map((i) => ({ id: i.id, value }));
  const scope = (await f.tool('task', {}, 'codex', o.thread)).steps.find((s) => s.section === 'scope');
  assert.equal((await f.tool('submit', { step: scope.step, items: own(scope, 'Scope') }, 'codex', o.thread)).ok, true);
  const goalDispatch = f.sends.filter((s) => s.wake?.catId === 'cat-b5ddoo9l').at(-1);
  const goal = (await f.tool('task', {}, 'cat-b5ddoo9l', o.thread)).steps.find((s) => s.section === 'goal');
  const woken = f.sends.filter((s) => s.wake?.catId === 'cat-b5ddoo9l').length;
  const result = await f.tool('submit', { step: goal.step, items: own(goal, 'Goal') }, 'cat-b5ddoo9l', o.thread);
  assert.equal(result.ok, true); assert.match(result.next, /第 4 步/);
  assert.equal(f.sends.filter((s) => s.wake?.catId === 'cat-b5ddoo9l').length, woken);
  assert.ok(f.sends.at(-1).payload.elements[0].payload.text.includes('第 4 步'));
  for (const event of [{ state: 'started', replyTo: goalDispatch.messageId }, { state: 'settled', outcome: 'completed', chainDone: true }])
    await f.activation().deliver({ kind: 'execution_status', deliveryId: `turn-${event.state}`, threadId: o.thread, executionId: 'kimi-turn', ...event });
  await f.activation().deliver({ kind: 'execution_status', deliveryId: 'turn-settled-again', threadId: o.thread, executionId: 'kimi-turn', state: 'settled', outcome: 'completed', chainDone: true });
  assert.equal(f.sends.filter((s) => s.wake?.catId === 'cat-b5ddoo9l').length, woken + 1);
  assert.equal((await f.read()).experiments[o.id].exec.rules.state, 'started');
});

test('a long statement creates a short clipped thread title and card title, and persisted overlong outbox titles self-heal on start', async (t) => {
  const f = await fixture(t);
  const statement = `在独立包内优化完整 200 条重排推理：\n${'守住精度与阈值硬闸门并压低开环尾延迟与提升有效吞吐量，'.repeat(12)}`;
  assert.ok(statement.length > 260);
  const o = await f.create({ statement });
  const created = f.threads.find((th) => th.id === o.thread);
  assert.ok(created && created.title.startsWith('RSI · ') && created.title.length <= 80 && !/[\r\n]/.test(created.title), created?.title);
  assert.equal((await f.read()).experiments[o.id].objective.goal.statement, statement);
  const goalCard = f.sends.flatMap((s) => s.payload.elements).find((el) => el.kind === 'rich_block' && el.payload.kind === 'card');
  assert.ok(goalCard && goalCard.payload.title.length <= 120, goalCard?.payload?.title);

  // Legacy alpha.62 outbox entry with an overlong title must self-heal on restart instead of failing flush().
  const legacyId = 'obj-legacy-overlong';
  await retain(f.storage, ownerKey('owner'), (state) => {
    state.experiments[legacyId] = clone(state.experiments[o.id]);
    state.experiments[legacyId].objective.id = legacyId;
    state.experiments[legacyId].objective.thread = null;
    const origSummary = state.objectives[f.project].find((x) => x.id === o.id);
    state.objectives[f.project].push({ ...clone(origSummary), id: legacyId });
    state.outbox.unshift({ id: 'legacy-create', kind: 'createThread', objective: legacyId, project: f.project, title: `RSI · ${statement}` });
  });
  await f.activation().stop();
  f.start();
  const healed = await until(f.read, (s) => Boolean(s.experiments[legacyId]?.objective.thread), 'legacy overlong thread creation');
  const healedThread = f.threads.find((th) => th.id === healed.experiments[legacyId].objective.thread);
  assert.ok(healedThread && healedThread.title.length <= 80, healedThread?.title);
});

test('new objective reuses the current thread by default, blocks duplicate binding on the same thread, falls back to a new thread on default/blank chats, and supports explicit new thread mode', async (t) => {
  const f = await fixture(t);
  // Default (omitted or threadMode: 'current'): reuses existing 'source' thread without calling threads.create.
  const reused = await f.create({ threadMode: 'current' });
  assert.equal(reused.thread, 'source');
  assert.equal(f.threads.length, 1);
  assert.equal((await f.read()).experiments[reused.id].objective.thread, 'source');
  assert.ok(f.subscriptions.some((s) => s.threadId === 'source' && s.method === 'rsi.delivery'));
  assert.ok(f.sends.some((s) => s.threadId === 'source' && s.wake?.catId === 'codex'));
  // Trying to bind a second objective to the same 'source' thread fails cleanly and instructs choosing new thread.
  const dup = await f.http('POST', { op: 'new', project: '', thread: 'source', threadMode: 'current', statement: 'Second objective', prepare: 'codex', evaluate: 'cat-b5ddoo9l', auto: 'none' });
  assert.equal(dup.status, 409);
  assert.match(dup.error, /已绑定其他评估项/);
  // Choosing threadMode: 'new' on the same 'source' thread creates a dedicated new thread cleanly.
  const dedicated = await f.create({ threadMode: 'new', statement: 'Dedicated thread objective' });
  assert.notEqual(dedicated.thread, 'source');
  assert.equal(f.threads.length, 2);
  // On a blank/default chat (no existing thread) with an explicit project, threadMode: 'current' falls back to creating a new thread.
  const fromBlank = await f.create({ project: f.project, thread: 'default', threadMode: 'current', statement: 'From blank chat' });
  assert.notEqual(fromBlank.thread, 'default');
  assert.notEqual(fromBlank.thread, 'source');
  assert.equal(f.threads.length, 3);
});

test('objective thread picker keeps project and binding scope, lists recent titles, and validates the chosen thread on write', async (t) => {
  const f = await fixture(t), foreign = f.project + '-foreign';
  f.threads.push(
    { id: 'foreign', projectRef: foreign, lastActiveAt: 400, title: 'Other project' },
    { id: 'older', projectRef: f.project, lastActiveAt: 200, title: 'Earlier discussion' },
    { id: 'recent', projectRef: f.project, lastActiveAt: 300, title: 'Project conversation '.repeat(15).trim() },
  );
  const query = { view: 'home', project: f.project, thread: 'foreign' };
  const initial = await f.http('GET', undefined, query);
  assert.deepEqual(initial.threadPicker.options.map(option => option.value), ['thread:recent', 'thread:older', 'thread:source']);
  assert.equal(initial.threadPicker.defaultValue, 'new');
  assert.match(initial.threadPicker.options[0].label, /^Project conversation.*…$/);
  assert.equal((await f.http('GET', undefined, { ...query, thread: 'older' })).threadPicker.defaultValue, 'thread:older');

  const args = { op: 'new', project: f.project, thread: 'foreign', statement: 'Measured objective', prepare: 'codex', evaluate: 'cat-b5ddoo9l' };
  assert.equal((await f.http('POST', { ...args, threadMode: 'thread:foreign', targetThread: { id: 'foreign', projectRef: f.project } })).status, 400);
  assert.equal((await f.http('POST', { ...args, threadMode: 'current' })).status, 400);
  const get = f.host.threads.get;
  f.host.threads.get = id => id === 'hidden' ? { id, projectRef: f.project } : get(id);
  assert.equal((await f.http('POST', { ...args, threadMode: 'thread:hidden' })).status, 400);
  assert.equal((await f.http('POST', { ...args, threadMode: 'thread:removed' })).status, 400);
  const reused = await f.create({ ...args, threadMode: 'thread:recent' });
  assert.equal(reused.thread, 'recent');
  assert.equal(f.threads.length, 4);
  assert.equal((await f.http('POST', { ...args, threadMode: 'thread:recent' })).status, 409);
  const used = await f.http('GET', undefined, { ...query, thread: 'recent' });
  assert.equal(used.threadPicker.defaultValue, 'new');
  assert.equal(used.threadPicker.options.some(option => option.value === 'thread:recent'), false);
  const fallback = await f.create({ ...args, threadMode: undefined });
  assert.notEqual(fallback.thread, 'foreign');
  assert.equal(f.threads.find(thread => thread.id === fallback.thread).projectRef, f.project);
});

test('an idle pre-cycle move keeps preparation, updates the subscription, and isolates old-thread deliveries', async (t) => {
  const f = await fixture(t);
  f.threads.push({ id: 'target', projectRef: f.project, lastActiveAt: 200, title: 'Target' },
    { id: 'used', projectRef: f.project, lastActiveAt: 210, title: 'Already bound' },
    { id: 'foreign', projectRef: f.project + '-foreign', lastActiveAt: 300, title: 'Foreign' });
  await f.create({ threadMode: 'thread:used' });
  const o = await f.create({ threadMode: 'current', background: 'Preserve this context' });
  const move = id => f.http('POST', { op: 'rebindThread', objective: o.id, threadMode: `thread:${id}` });
  const panel = () => f.http('GET', undefined, { view: 'exp', pick: `obj:${o.id}`, thread: o.thread });
  assert.equal((await panel()).threadPicker, undefined);
  assert.equal((await move('target')).status, 409);
  assert.equal((await move('foreign')).status, 400);
  assert.equal((await move('used')).status, 409);

  // Settle the actual initialization wake-ups rather than editing their execution states.
  const wakes = f.sends.filter(sent => sent.threadId === o.thread && sent.wake);
  assert.equal(wakes.length, 2);
  for (const [i, wake] of wakes.entries()) {
    const event = { kind: 'execution_status', threadId: o.thread, executionId: `init-${i}` };
    await f.activation().deliver({ ...event, deliveryId: `start-${i}`, state: 'started', replyTo: wake.messageId });
    await f.activation().deliver({ ...event, deliveryId: `end-${i}`, state: 'settled', outcome: 'cancelled' });
  }
  assert.deepEqual((await panel()).threadPicker.options.map(option => option.value), ['thread:target']);
  const before = (await f.read()).experiments[o.id];
  const moved = await move('target');
  assert.equal(moved.status, 200, JSON.stringify(moved));
  assert.equal(moved.acts[0].args.id, 'target');
  const stored = await f.read(), after = stored.experiments[o.id];
  assert.equal(after.objective.thread, 'target');
  assert.equal(stored.objectives[f.project].find(objective => objective.id === o.id).thread, 'target');
  assert.deepEqual(after.prep, before.prep);
  assert.deepEqual(after.exec, before.exec);
  assert.deepEqual(after.objective.brief, before.objective.brief);
  assert.ok(f.subscriptions.some(sub => sub.threadId === 'target' && sub.method === 'rsi.delivery'));
  assert.deepEqual(f.unsubscriptions, [{ threadId: o.thread }]);
  assert.ok(f.sends.some(sent => sent.threadId === 'target' && sent.payload.elements[0].payload.text.includes('已切换对话')));
  await f.activation().deliver({ kind: 'execution_status', deliveryId: 'late', threadId: o.thread, executionId: 'late',
    state: 'started', replyTo: wakes[0].messageId });
  assert.equal((await f.read()).experiments[o.id].lifecycle.late, undefined);
  assert.equal((await f.tool('task', {}, 'codex', o.thread)).status, 404);
  assert.equal((await f.http('POST', { op: 'initRetry', objective: o.id, k: 'scope' })).status, 200);
  assert.ok((await f.tool('task', {}, 'codex', 'target')).steps.some(step => step.section === 'scope'));
});

test('a completed first cycle locks the thread binding and hides the rebind entry', async (t) => {
  const f = await fixture(t);
  f.threads.push({ id: 'target', projectRef: f.project, lastActiveAt: 200, title: 'Target' });
  const o = await f.create();
  await f.initialize(o, { groups: [{ id: 'control', label: 'Control', vars: {}, control: true }], seeds: [10] });
  await execute(f, o);
  await report(f, o, 'baseline');
  const response = await f.http('POST', { op: 'rebindThread', objective: o.id, threadMode: 'thread:target' });
  assert.equal(response.status, 409);
  assert.equal((await f.read()).experiments[o.id].objective.thread, o.thread);
  assert.equal((await f.http('GET', undefined, { view: 'exp', pick: `obj:${o.id}` })).threadPicker, undefined);
});

test('runs.ts authoritatively injects tier and reservedSeeds into config.json on explore runs and strips stale values on confirm runs', async (t) => {
  const f = await fixture(t), o = await f.create();
  await f.initialize(o, { groups: [{ id: 'control', label: 'Control', vars: {}, control: true }], seeds: [10] });
  await execute(f, o);
  await report(f, o, 'tune');
  // Choose a direction so iterate member registers an explore version with spoofed base tier/reservedSeeds
  await decide(f, o, 'direction');
  await f.tool('task', {}, 'codex', o.thread);
  const vExplore = await f.tool('version', {
    change: 'explore with reservedSeeds',
    config: { tier: 'confirm', reservedSeeds: [999], lr: 0.1 },
    tier: 'explore',
    seeds: 1,
    reservedSeeds: [12],
    skipControl: true,
  }, 'codex', o.thread);
  assert.equal(vExplore.ok, true);
  const r2 = await execute(f, o);
  assert.equal(r2.runs.length, 1);
  const cfgExplore = JSON.parse(await readFile(join(r2.runs[0].directory, 'config.json'), 'utf8'));
  assert.equal(cfgExplore.tier, 'explore');
  assert.equal(cfgExplore.seed, 11);
  assert.deepEqual(cfgExplore.reservedSeeds, [12]);
  assert.equal(cfgExplore.lr, 0.1);

  // Next confirm round with stale base reservedSeeds/tier must have reservedSeeds stripped and tier forced to confirm
  await report(f, o, 'tune');
  await decide(f, o, 'direction');
  await f.tool('task', {}, 'codex', o.thread);
  const vConfirm = await f.tool('version', {
    change: 'confirm strips stale reservedSeeds',
    config: { tier: 'explore', reservedSeeds: [12], lr: 0.1 },
    tier: 'confirm',
  }, 'codex', o.thread);
  assert.equal(vConfirm.ok, true);
  const r3 = await execute(f, o);
  assert.deepEqual(r3.plan.seeds, [13]);
  const changeRun = r3.runs.find((u) => u.group === 'change');
  const cfgConfirm = JSON.parse(await readFile(join(changeRun.directory, 'config.json'), 'utf8'));
  assert.equal(cfgConfirm.tier, 'confirm');
  assert.equal(cfgConfirm.seed, 13);
  assert.equal('reservedSeeds' in cfgConfirm, false);
});

test('async get polling tolerates up to 3 consecutive transient non-zero exits without cancelling the remote job, and fails closed after 4 consecutive poll errors', async (t) => {
  const f = await fixture(t), o = await f.create();
  // 3 consecutive transient exits (exact MAX_POLL_FAILS boundary), then exit 0 resets counter, then 1 more transient exit still succeeds without cancelling or retrying submit.
  const transientGet = `node -e "const fs=require('fs'),p=process.argv[1]+'/get-count';const n=(fs.existsSync(p)?Number(fs.readFileSync(p,'utf8')):0)+1;fs.writeFileSync(p,String(n));if(n<=3||n===5){console.error('ssh_blip');process.exit(255);}if(n===4){console.log(JSON.stringify({state:'running'}));process.exit(0);}fs.writeFileSync(process.argv[1]+'/metrics.json',JSON.stringify({metrics:{score:42}}));console.log(JSON.stringify({state:'done',exitCode:0}));" {run}`;
  Object.assign(f.commands, {
    submit: `node -e "const fs=require('fs');fs.appendFileSync('submits',process.argv[1]+'\\n');console.log('job-transient');" {run}`,
    get: transientGet,
    cancel: 'echo {job} >> cancels',
    collect: '{run}/metrics.json',
    poll: 1,
  });
  await f.initialize(o, { groups: [{ id: 'control', label: 'Control', vars: {}, control: true }], seeds: [20] });
  const r1 = await execute(f, o);
  assert.equal(r1.runs[0].state, 'done');
  assert.equal(r1.runs[0].retries, 0);
  assert.equal(r1.runs[0].metrics.score, 42);
  assert.equal((await readFile(join(f.project, 'submits'), 'utf8')).trim().split('\n').length, 1);
  assert.equal(await access(join(f.project, 'cancels')).then(() => true, () => false), false);

  // 4 consecutive non-zero get exits with successful cancel fail closed, cancel the abandoned remote job before retry and after final failure.
  const f2 = await fixture(t), o2 = await f2.create();
  Object.assign(f2.commands, {
    submit: `node -e "const fs=require('fs');fs.appendFileSync('submits','1\\n');console.log('job-broken');"`,
    get: `node -e "console.error('permanent_ssh_down');process.exit(255);"`,
    cancel: 'echo {job} >> cancels',
    collect: '{run}/metrics.json',
    poll: 1,
  });
  await f2.initialize(o2, { groups: [{ id: 'control', label: 'Control', vars: {}, control: true }], seeds: [30] });
  await f2.http('POST', { op: 'runCycle', objective: o2.id });
  const r2 = (await until(f2.read, (s) => s.experiments[o2.id].rounds.at(-1)?.runs?.[0]?.state === 'failed', 'failed async poll run', 15000)).experiments[o2.id].rounds.at(-1);
  assert.equal(r2.runs[0].state, 'failed');
  assert.equal(r2.runs[0].retries, 1);
  assert.equal(r2.runs[0].jobId, undefined);
  assert.match(r2.runs[0].error.raw, /4 consecutive poll failures/);
  assert.equal((await readFile(join(f2.project, 'submits'), 'utf8')).trim().split('\n').length, 2);
  assert.equal((await readFile(join(f2.project, 'cancels'), 'utf8')).trim().split('\n').length, 2);

  // Negative case 1: 4 consecutive poll errors with NO cancel configured must retain jobId and never submit a second remote job.
  const f3 = await fixture(t), o3 = await f3.create();
  Object.assign(f3.commands, {
    submit: `node -e "const fs=require('fs');fs.appendFileSync('submits','1\\n');console.log('job-no-cancel');"`,
    get: `node -e "console.error('ssh_down_no_cancel');process.exit(255);"`,
    collect: '{run}/metrics.json',
    poll: 1,
  });
  delete f3.commands.cancel;
  await f3.initialize(o3, { groups: [{ id: 'control', label: 'Control', vars: {}, control: true }], seeds: [31] });
  await f3.http('POST', { op: 'runCycle', objective: o3.id });
  const r3 = (await until(f3.read, (s) => s.experiments[o3.id].rounds.at(-1)?.runs?.[0]?.state === 'failed', 'failed async poll run without cancel', 15000)).experiments[o3.id].rounds.at(-1);
  assert.equal(r3.runs[0].state, 'failed');
  assert.equal(r3.runs[0].retries, 1);
  assert.equal(r3.runs[0].jobId, 'job-no-cancel');
  assert.match(r3.runs[0].error.raw, /远端作业 job-no-cancel 未确认结束或取消/);
  assert.equal((await readFile(join(f3.project, 'submits'), 'utf8')).trim().split('\n').length, 1);

  // Negative case 2: 4 consecutive poll errors where cancel exits non-zero (e.g. SSH still down) must retain jobId and never submit a second remote job.
  const f4 = await fixture(t), o4 = await f4.create();
  Object.assign(f4.commands, {
    submit: `node -e "const fs=require('fs');fs.appendFileSync('submits','1\\n');console.log('job-cancel-fail');"`,
    get: `node -e "console.error('ssh_down_cancel_fail');process.exit(255);"`,
    cancel: `node -e "const fs=require('fs');fs.appendFileSync('cancels',process.argv[1]+'\\n');console.error('cancel_ssh_255');process.exit(255);" {job}`,
    collect: '{run}/metrics.json',
    poll: 1,
  });
  await f4.initialize(o4, { groups: [{ id: 'control', label: 'Control', vars: {}, control: true }], seeds: [32] });
  await f4.http('POST', { op: 'runCycle', objective: o4.id });
  const r4 = (await until(f4.read, (s) => s.experiments[o4.id].rounds.at(-1)?.runs?.[0]?.state === 'failed', 'failed async poll run with failing cancel', 15000)).experiments[o4.id].rounds.at(-1);
  assert.equal(r4.runs[0].state, 'failed');
  assert.equal(r4.runs[0].retries, 1);
  assert.equal(r4.runs[0].jobId, 'job-cancel-fail');
  assert.match(r4.runs[0].error.raw, /远端作业 job-cancel-fail 未确认结束或取消/);
  assert.equal((await readFile(join(f4.project, 'submits'), 'utf8')).trim().split('\n').length, 1);
  assert.equal((await readFile(join(f4.project, 'cancels'), 'utf8')).trim().split('\n').length, 2);
});

test('resuming a persisted async jobId after pollLost skips resource-gate preflight, preserves submit env, and collects results without cancelling', async (t) => {
  const f = await fixture(t), o = await f.create();
  // Resource-gate preflight fails while the remote job holds the accelerator ({run}/busy exists).
  Object.assign(f.commands, {
    preflight: `node -e "const fs=require('fs');fs.appendFileSync('preflights','1\\n');if(fs.existsSync('busy')){console.error('npu_busy');process.exit(1);}console.log(JSON.stringify({python:'3.12.13',driver:'cann-8.0'}));"`,
    submit: `node -e "const fs=require('fs');fs.appendFileSync('submits','1\\n');fs.writeFileSync('busy','1');console.log('job-busy-resume');"`,
    get: `node -e "const fs=require('fs'),p=process.argv[1]+'/get-count';const n=(fs.existsSync(p)?Number(fs.readFileSync(p,'utf8')):0)+1;fs.writeFileSync(p,String(n));if(n<=4){console.error('ssh_blip');process.exit(255);}fs.rmSync('busy',{force:true});fs.writeFileSync(process.argv[1]+'/metrics.json',JSON.stringify({metrics:{score:99}}));console.log(JSON.stringify({state:'done',exitCode:0}));" {run}`,
    collect: '{run}/metrics.json',
    poll: 1,
  });
  delete f.commands.cancel;
  await f.initialize(o, { groups: [{ id: 'control', label: 'Control', vars: {}, control: true }], seeds: [33] });
  await writeFile(join(f.project, 'preflights'), '');
  const r = await execute(f, o);
  assert.equal(r.runs[0].state, 'done');
  assert.equal(r.runs[0].retries, 1);
  assert.equal(r.runs[0].metrics.score, 99);
  assert.equal(r.runs[0].env.python, '3.12.13');
  assert.equal(r.runs[0].env.driver, 'cann-8.0');
  assert.equal(r.runs[0].jobId, undefined);
  assert.equal((await readFile(join(f.project, 'preflights'), 'utf8')).trim().split('\n').filter(Boolean).length, 1);
  assert.equal((await readFile(join(f.project, 'submits'), 'utf8')).trim().split('\n').length, 1);
  assert.equal(await access(join(f.project, 'cancels')).then(() => true, () => false), false);
});

test('explore cycles with reservedSeeds fail closed on default timeout continuation and raw runCycle, recover via explicit rsi_version or clean confirm pick:same', async (t) => {
  const f = await fixture(t), o = await f.create();
  await f.initialize(o, { groups: [{ id: 'control', label: 'Control', vars: {}, control: true }], seeds: [10] }, { window: '每晚 20:00–08:00' });
  await execute(f, o);
  await report(f, o, 'keep');
  await decide(f, o, 'direction');
  await f.tool('task', {}, 'codex', o.thread);
  const vExp = await f.tool('version', {
    change: 'explore with reservedSeeds',
    config: { lr: 0.2 },
    tier: 'explore',
    skipControl: true,
    seeds: 1,
    reservedSeeds: [12],
  }, 'codex', o.thread);
  assert.equal(vExp.ok, true);
  const r2 = await execute(f, o);
  assert.deepEqual(r2.plan.seeds, [11]);
  assert.deepEqual(r2.plan.reservedSeeds, [12]);

  t.mock.timers.enable({ apis: ['Date'], now: new Date(2026, 10, 15, 20, 0).getTime() });
  const tick = () => f.activation().actions['rsi.tick']();
  const at = (day, hour, minute = 0) => t.mock.timers.setTime(new Date(2026, 10, day, hour, minute).getTime());
  await report(f, o, 'insufficient');

  // 1) conclude strips reservedSeeds and marks upcoming.requiresExplicitPlan = true; conclusion card notes no auto-continue.
  let exp = (await f.read()).experiments[o.id];
  assert.equal(exp.upcoming.reservedSeeds, undefined);
  assert.equal(exp.upcoming.requiresExplicitPlan, true);
  const card = f.sends.at(-1).payload.elements.find((e) => e.kind === 'rich_block');
  assert.match(card.payload.bodyMarkdown, /超时不会自动照旧续跑/);

  // 2) Advancing past DECISION_WAIT (35 min) inside the run window must NOT auto-decide pick:'same' or start cycle 3.
  at(15, 20, 35); await tick();
  exp = (await f.read()).experiments[o.id];
  assert.equal(exp.rounds.length, 2);
  assert.equal(exp.rounds.find((r) => r.n === 2).decision, null);
  assert.equal(exp.objective.state, 'pending');
  assert.equal(f.sends.some((s) => s.payload.elements.some((e) => e.kind === 'rich_block' && e.payload.title === '第 2 周期：没人回应，按当前计划继续')), false);

  // 3) Direct runCycle fails closed (blocked by undecided round / requiresExplicitPlan), and manual pick:'same' cleanly switches to confirm control-only.
  t.mock.timers.reset();
  const sameRes = await f.http('POST', { op: 'expDecide', objective: o.id, n: 2, pick: 'same' });
  assert.equal(sameRes.status, 200);
  exp = (await f.read()).experiments[o.id];
  assert.equal(exp.upcoming.tier, 'confirm');
  assert.equal(exp.upcoming.skipControl, false);
  assert.equal(exp.upcoming.reservedSeeds, undefined);
  assert.equal(exp.upcoming.requiresExplicitPlan, undefined);
  const r3 = await execute(f, o);
  assert.equal(r3.n, 3);
  assert.equal(r3.plan.tier, 'confirm');
  assert.deepEqual(r3.plan.seeds, [13]);
  assert.equal(r3.plan.reservedSeeds, undefined);
  assert.equal(r3.runs[0].state, 'done');

  // 4) Explicitly registering a new explore version clears requiresExplicitPlan and runs cleanly with fresh [seed, ...reservedSeeds].
  await report(f, o, 'keep');
  await decide(f, o, 'direction');
  await f.tool('task', {}, 'codex', o.thread);
  const vExp2 = await f.tool('version', {
    change: 'fresh explore bundle',
    config: { lr: 0.3 },
    tier: 'explore',
    skipControl: true,
    seeds: 1,
    reservedSeeds: [15],
  }, 'codex', o.thread);
  assert.equal(vExp2.ok, true);
  const r4 = await execute(f, o);
  assert.deepEqual(r4.plan.seeds, [14]);
  assert.deepEqual(r4.plan.reservedSeeds, [15]);
  assert.equal(r4.runs[0].state, 'done');
});

test('timed-out discussion analysts receive explicit 409 window-closed errors on rsi_task and rsi_propose instead of generic 403', async (t) => {
  const f = await fixture(t), o = await f.create();
  await f.initialize(o, { groups: [{ id: 'control', label: 'Control', vars: {}, control: true }], seeds: [10] });
  const cats = [{ id: 'ana-1', name: '甲', model: 'm1' }, { id: 'ana-2', name: '乙', model: 'm2' }];
  for (const c of cats) assert.equal((await f.http('POST', { op: 'analystAdd', objective: o.id, catId: c.id, cats })).status, 200);
  await execute(f, o);
  t.mock.timers.enable({ apis: ['Date'], now: new Date(2026, 10, 15, 20, 0).getTime() });
  await report(f, o, 'keep');
  // ana-1 proposes in time; ana-2 misses the 20-minute ANALYSIS_LIMIT window.
  await f.tool('task', {}, 'ana-1', o.thread);
  const p = await f.tool('propose', { cycle: 1, options: [{ k: 'a', title: 'opt a', why: 'reason', kind: 'code', target: 'lr' }] }, 'ana-1', o.thread);
  assert.equal(p.ok, true);
  t.mock.timers.setTime(new Date(2026, 10, 15, 20, 21).getTime());
  await f.activation().actions['rsi.tick']();
  t.mock.timers.reset();
  const lateTask = await f.tool('task', {}, 'ana-2', o.thread);
  assert.equal(lateTask.status, 409);
  assert.match(lateTask.error, /第 1 周期的方向讨论已超时收口/);
  const latePropose = await f.tool('propose', { cycle: 1, options: [{ k: 'b', title: 'opt b', why: 'reason' }] }, 'ana-2', o.thread);
  assert.equal(latePropose.status, 409);
  assert.match(latePropose.error, /第 1 周期的方向讨论已超时收口/);
});

test('conclude preserves paused objective state (updating resumeTo) and never lets auto-decision or tick unpause it', async (t) => {
  const f = await fixture(t), o = await f.create({ auto: 'default', scheduleMode: 'unlimited' });
  await f.initialize(o, { groups: [{ id: 'control', label: 'Control', vars: {}, control: true }], seeds: [21] });
  await execute(f, o);
  assert.equal((await f.http('POST', { op: 'life', action: 'pause', objective: o.id })).status, 200);
  assert.equal((await f.read()).experiments[o.id].objective.state, 'paused');

  t.mock.timers.enable({ apis: ['Date'], now: new Date(2026, 10, 15, 20, 0).getTime() });
  await report(f, o, 'keep', [{ k: 'exec-fix', title: 'fix', why: 'reason', kind: 'execution' }]);
  let exp = (await f.read()).experiments[o.id];
  assert.equal(exp.objective.state, 'paused');
  assert.equal(exp.objective.resumeTo, 'pending');
  assert.equal(exp.rounds[0].decision, null);

  // Even after DECISION_WAIT passes, tick() must not auto-decide or start cycle 2 while paused.
  t.mock.timers.setTime(new Date(2026, 10, 15, 20, 45).getTime());
  await f.activation().actions['rsi.tick']();
  t.mock.timers.reset();
  exp = (await f.read()).experiments[o.id];
  assert.equal(exp.objective.state, 'paused');
  assert.equal(exp.rounds.length, 1);
  assert.equal(exp.rounds[0].decision, null);

  // Resuming restores 'pending' cleanly.
  assert.equal((await f.http('POST', { op: 'life', action: 'resume', objective: o.id })).status, 200);
  exp = (await f.read()).experiments[o.id];
  assert.equal(exp.objective.state, 'pending');
  assert.equal(exp.objective.resumeTo, undefined);
});

test('non-init agent wake failures and silent completions surface visible failed notices without false alarms on superseded or submitted turns', async (t) => {
  const f = await fixture(t), o = await f.create();
  await f.initialize(o, { groups: [{ id: 'control', label: 'Control', vars: {}, control: true }], seeds: [31] });
  const cats = [{ id: 'ana-1', name: '甲', model: 'm1' }, { id: 'ana-2', name: '乙', model: 'm2' }];
  for (const c of cats) assert.equal((await f.http('POST', { op: 'analystAdd', objective: o.id, catId: c.id, cats })).status, 200);
  await execute(f, o);

  // 1) First evaluate wake superseded by evalAgain must NOT emit a stale failure card.
  const evalCat = (await f.read()).experiments[o.id].members.find((m) => m.role === 'evaluate').catId;
  const firstEval = f.sends.filter((s) => s.wake?.catId === evalCat).at(-1);
  assert.equal((await f.http('POST', { op: 'evalAgain', objective: o.id })).status, 200);
  const secondEval = f.sends.filter((s) => s.wake?.catId === evalCat).at(-1);
  await f.activation().deliver({ kind: 'execution_status', deliveryId: 'ev1-s', threadId: o.thread, executionId: 'ev-1', state: 'started', replyTo: firstEval.messageId });
  await f.activation().deliver({ kind: 'execution_status', deliveryId: 'ev1-e', threadId: o.thread, executionId: 'ev-1', state: 'settled', outcome: 'failed', chainDone: true });
  let msgs = (await f.read()).experiments[o.id].messages;
  assert.equal(msgs.some((m) => /第 1 周期评估.*唤醒失败/.test(m.title)), false);

  // 2) Latest evaluate wake fails while still evaluating → surfaces visible failed notice.
  await f.activation().deliver({ kind: 'execution_status', deliveryId: 'ev2-s', threadId: o.thread, executionId: 'ev-2', state: 'started', replyTo: secondEval.messageId });
  await f.activation().deliver({ kind: 'execution_status', deliveryId: 'ev2-e', threadId: o.thread, executionId: 'ev-2', state: 'settled', outcome: 'provider_execution_failed', chainDone: true });
  await until(f.read, (s) => s.outbox.every((e) => e.sent));
  msgs = (await f.read()).experiments[o.id].messages;
  assert.equal(msgs.some((m) => /第 1 周期评估.*唤醒失败（provider_execution_failed）/.test(m.title)), true);

  // 3) Evaluator concludes → analysts woken: ana-1 submits and settles (no alarm); ana-2 completes without submitting (surfaces alarm).
  await report(f, o, 'keep');
  const ana1Wake = f.sends.filter((s) => s.wake?.catId === 'ana-1').at(-1);
  const ana2Wake = f.sends.filter((s) => s.wake?.catId === 'ana-2').at(-1);
  await f.tool('task', {}, 'ana-1', o.thread);
  assert.equal((await f.tool('propose', { cycle: 1, options: [{ k: 'a', title: 'opt a', why: 'why', kind: 'code', target: 'lr' }] }, 'ana-1', o.thread)).ok, true);
  await f.activation().deliver({ kind: 'execution_status', deliveryId: 'a1-s', threadId: o.thread, executionId: 'a-1', state: 'started', replyTo: ana1Wake.messageId });
  await f.activation().deliver({ kind: 'execution_status', deliveryId: 'a1-e', threadId: o.thread, executionId: 'a-1', state: 'settled', outcome: 'completed', chainDone: true });
  await f.activation().deliver({ kind: 'execution_status', deliveryId: 'a2-s', threadId: o.thread, executionId: 'a-2', state: 'started', replyTo: ana2Wake.messageId });
  await f.activation().deliver({ kind: 'execution_status', deliveryId: 'a2-e', threadId: o.thread, executionId: 'a-2', state: 'settled', outcome: 'completed', chainDone: true });
  msgs = (await f.read()).experiments[o.id].messages;
  assert.equal(msgs.some((m) => /第 1 周期方向讨论：甲/.test(m.title)), false);
  assert.equal(msgs.some((m) => /第 1 周期方向讨论：乙 结束了但尚未提交/.test(m.title)), true);
});

test('async get tolerates transient empty or truncated JSON stdout without dropping jobId or spawning duplicate submit', async (t) => {
  const f = await fixture(t), o = await f.create({ repair: '0' });
  const counterFile = join(f.project, 'malformed-poll-count');
  const submitCountFile = join(f.project, 'malformed-submit-count');
  f.commands.submit = `node -e "const fs=require('fs'),c=+((fs.existsSync(process.argv[1])&&fs.readFileSync(process.argv[1],'utf8'))||0)+1;fs.writeFileSync(process.argv[1],String(c));console.log(JSON.stringify({jobId:'job-malformed-'+c}))" "${submitCountFile}"`;
  f.commands.get = `node -e "const fs=require('fs'),c=+((fs.existsSync(process.argv[1])&&fs.readFileSync(process.argv[1],'utf8'))||0)+1;fs.writeFileSync(process.argv[1],String(c));if(c===1)process.stdout.write('');else if(c===2)process.stdout.write('{broken');else console.log(JSON.stringify({state:'done',exitCode:0}))" "${counterFile}"`;
  f.commands.collect = `node -e "console.log(JSON.stringify({metrics:{score:88}}))"`;
  await f.initialize(o, { groups: [{ id: 'control', label: 'Control', vars: {}, control: true }], seeds: [41] });
  const round = await execute(f, o);
  assert.equal(round.runs[0].state, 'done', JSON.stringify(round.runs[0].error));
  assert.equal(round.runs[0].metrics.score, 88);
  assert.equal(round.runs[0].retries, 0);
  assert.equal(await readFile(submitCountFile, 'utf8'), '1');
});

test('orphan retained jobId blocks new submission until confirmed ended or cancelled, then clears and proceeds', async (t) => {
  const f = await fixture(t), o = await f.create({ repair: '0' });
  const submitCountFile = join(f.project, 'orphan-submit-count');
  const cancelModeFile = join(f.project, 'orphan-cancel-mode');
  await writeFile(cancelModeFile, 'fail');
  f.commands.submit = `node -e "const fs=require('fs'),c=+((fs.existsSync(process.argv[1])&&fs.readFileSync(process.argv[1],'utf8'))||0)+1;fs.writeFileSync(process.argv[1],String(c));console.log(JSON.stringify({jobId:'job-new-'+c}))" "${submitCountFile}"`;
  f.commands.get = `node -e "if(process.argv[1]==='orphan-job-1')console.log(JSON.stringify({state:'running'}));else console.log(JSON.stringify({state:'done',exitCode:0}))" {job}`;
  f.commands.cancel = `node -e "const fs=require('fs');if(fs.readFileSync(process.argv[1],'utf8').trim()==='fail')process.exit(1);process.exit(0)" "${cancelModeFile}"`;
  f.commands.collect = `node -e "console.log(JSON.stringify({metrics:{score:77}}))"`;
  await f.initialize(o, { groups: [{ id: 'control', label: 'Control', vars: {}, control: true }], seeds: [51] });
  // Seed a prior closed cycle whose failed run still holds an unconfirmed jobId.
  await retain(f.storage, ownerKey('owner'), (state) => {
    const d = state.experiments[o.id];
    d.rounds.push({
      n: 1, version: 'v1', start: Date.now() - 60_000, end: Date.now() - 30_000, state: 'done',
      plan: { groups: [{ id: 'control', label: 'Control', version: 'v1', vars: {}, control: true }], seeds: [50] },
      runs: [{ id: `${o.id}-1-control-s50`, group: 'control', seed: 50, state: 'failed', retryable: false, jobId: 'orphan-job-1', execution: { cwd: f.project, values: { job: 'orphan-job-1', run: f.project }, cancel: f.commands.cancel }, directory: f.project, cwd: f.project, start: Date.now() - 60_000, end: Date.now() - 30_000, retries: 1, attempts: [], metrics: {}, artifacts: [], env: {}, log: '', error: { kind: 'env', step: 'get', raw: 'lost' } }],
      report: { verdict: 'insufficient', headline: 'h', summary: 's', directions: [], predictions: [], asks: [], agree: true },
      decision: { pick: 'same', note: 'retry', by: '你', at: Date.now() - 20_000 },
      events: [],
    });
  });

  // 1) While orphan cancel fails, cycle 2 must fail at orphan-check without submitting a duplicate job.
  await f.http('POST', { op: 'runCycle', objective: o.id });
  const r2 = (await until(f.read,s=>s.experiments[o.id].rounds.at(-1)?.state==='aborted')).experiments[o.id].rounds.at(-1);
  assert.equal(r2.n, 2);
  assert.equal(r2.runs[0].state, 'failed');
  assert.equal(r2.runs[0].error.step, 'orphan-check');
  assert.equal(r2.runs[0].error.kind,'evidence');
  assert.equal(r2.runs[0].retries,0);
  assert.match(r2.runs[0].error.raw, /orphan-job-1/);
  await assert.rejects(access(submitCountFile));
  assert.equal((await f.read()).experiments[o.id].rounds[0].runs[0].jobId, 'orphan-job-1');

  // 2) Once cancel succeeds, cycle 3 clears the orphan jobId and submits normally.
  assert.equal((await f.read()).experiments[o.id].objective.state,'paused');
  await f.http('POST', { op: 'initStepRefresh', objective:o.id, k:'design' });
  await f.prepare(o,{groups:[{id:'control',label:'Control',vars:{},control:true}],seeds:[52]});
  await f.http('POST',{op:'life',objective:o.id,action:'resume'});
  await writeFile(cancelModeFile, 'ok');
  await retain(f.storage,ownerKey('owner'),state=>{state.experiments[o.id].executor.commands.cancel='exit 9';});
  const r3 = await execute(f, o);
  assert.equal(r3.n, 3);
  assert.equal(r3.runs[0].state, 'done', JSON.stringify(r3.runs[0].error));
  assert.equal(r3.runs[0].metrics.score, 77);
  assert.equal((await f.read()).experiments[o.id].rounds[0].runs[0].jobId, undefined);
  assert.equal(await readFile(submitCountFile, 'utf8'), '1');
});

test('refreshing step 3 (run) after cycles have started updates executor without cascading stale to steps 5-7', async (t) => {
  const f = await fixture(t), o = await f.create();
  await f.initialize(o, { groups: [{ id: 'control', label: 'Control', vars: {}, control: true }], seeds: [61] });
  await execute(f, o);
  assert.equal((await f.http('POST', { op: 'initStepRefresh', objective: o.id, k: 'run' }, { project: f.project })).status, 200);
  let exp = (await f.read()).experiments[o.id];
  assert.equal(exp.steps.run.stale, true);
  assert.equal(exp.steps.design.stale, false);
  assert.equal(exp.steps.feedback.stale, false);
  assert.equal(exp.steps.baseline.stale, false);

  const by = exp.exec.run.by;
  await f.tool('task', {}, by, o.thread);
  assert.equal((await f.tool('executor', { ...f.commands, poll: 5 }, by, o.thread)).state, 'probing');
  await until(f.read, (s) => s.experiments[o.id].executor.state === 'passed');
  const runItems = exp.prep.filter((p) => p.section === 'run').map((p) => ({ id: p.id, title: p.title, value: p.value }));
  assert.equal((await f.tool('submit', { step: 'run', items: runItems }, by, o.thread)).ok, true);
  exp = (await f.read()).experiments[o.id];
  assert.equal(exp.steps.run.stale, false);
  assert.equal(exp.steps.design.stale, false);
  assert.equal(exp.steps.feedback.stale, false);
  assert.equal(exp.steps.baseline.stale, false);
  assert.equal(exp.executor.poll, 5);
});

test('tick surfaces one-shot unclaimed wake reminders after 10 min for evaluate, analysts, and versionRequest without relying on Host lifecycle events', async (t) => {
  const f = await fixture(t), o = await f.create();
  await f.initialize(o, { groups: [{ id: 'control', label: 'Control', vars: {}, control: true }], seeds: [71] });
  const cats = [{ id: 'ana-1', name: '甲', model: 'm1' }, { id: 'ana-2', name: '乙', model: 'm2' }];
  for (const c of cats) assert.equal((await f.http('POST', { op: 'analystAdd', objective: o.id, catId: c.id, cats })).status, 200);
  await execute(f, o);
  const startMs = Date.now();

  // 1) Evaluate stays unclaimed past 10 min → emits exactly one reminder card across repeated ticks.
  t.mock.timers.enable({ apis: ['Date'], now: startMs + 11 * 60_000 });
  await f.activation().actions['rsi.tick']();
  await f.activation().actions['rsi.tick']();
  let msgs = (await f.read()).experiments[o.id].messages;
  assert.equal(msgs.filter((m) => /第 1 周期评估.*10 分钟仍未认领/.test(m.title)).length, 1);

  // 2) Evaluator concludes; ana-1 claims via rsi_task, ana-2 stays unclaimed past 10 min → names ONLY ana-2, once.
  t.mock.timers.setTime(startMs + 12 * 60_000);
  await report(f, o, 'keep');
  await f.tool('task', {}, 'ana-1', o.thread);
  t.mock.timers.setTime(startMs + 23 * 60_000);
  await f.activation().actions['rsi.tick']();
  await f.activation().actions['rsi.tick']();
  msgs = (await f.read()).experiments[o.id].messages;
  const dirAlerts = msgs.filter((m) => /第 1 周期方向讨论.*10 分钟仍未认领/.test(m.title));
  assert.equal(dirAlerts.length, 1);
  assert.match(dirAlerts[0].title, /乙/);
  assert.doesNotMatch(dirAlerts[0].title, /甲/);

  // 3) Finish discussion, pick direction → versionRequest stays unclaimed past 10 min → emits one reminder, resets on versionAgain.
  await f.tool('propose', { cycle: 1, options: [{ k: 'a', title: 'opt a', why: 'why', kind: 'code', target: 'lr' }] }, 'ana-1', o.thread);
  await f.tool('task', {}, 'ana-2', o.thread);
  await f.tool('propose', { cycle: 1, options: [{ k: 'b', title: 'opt b', why: 'why', kind: 'code', target: 'lr' }] }, 'ana-2', o.thread);
  t.mock.timers.setTime(startMs + 24 * 60_000);
  await decide(f, o, 'direction', 'a');
  t.mock.timers.setTime(startMs + 35 * 60_000);
  await f.activation().actions['rsi.tick']();
  msgs = (await f.read()).experiments[o.id].messages;
  assert.equal(msgs.filter((m) => /第 1 周期出版本.*10 分钟仍未认领/.test(m.title)).length, 1);
  assert.equal((await f.http('POST', { op: 'versionAgain', objective: o.id })).status, 200);
  t.mock.timers.setTime(startMs + 46 * 60_000);
  await f.activation().actions['rsi.tick']();
  t.mock.timers.reset();
  msgs = (await f.read()).experiments[o.id].messages;
  assert.equal(msgs.filter((m) => /第 1 周期出版本.*10 分钟仍未认领/.test(m.title)).length, 2);
});

test('rsi_status reads full objective state anytime without 403 or mutations, including cross-thread listing and cycle lookup', async (t) => {
  const f = await fixture(t), o = await f.create();
  await f.initialize(o, { groups: [{ id: 'control', label: 'Control', vars: {}, control: true }], seeds: [81] });
  await execute(f, o);
  await report(f, o, 'keep', [{ k: 'opt1', title: 'next opt', why: 'reason', kind: 'code', target: 'lr' }]);

  // 1) Inside objective thread when it is NOT caller's turn (rsi_task returns 403), rsi_status returns full live snapshot.
  const task403 = await f.tool('task', {}, 'codex', o.thread);
  assert.equal(task403.status, 403);
  const st = await f.tool('status', {}, 'codex', o.thread);
  assert.equal(st.objective.id, o.id);
  assert.equal(st.objective.state, 'pending');
  assert.equal(st.executor.state, 'passed');
  assert.equal(st.prepSettled, true);
  assert.equal(st.active.pendingDecisionCycle, 1);
  assert.equal(st.round.n, 1);
  assert.equal(st.round.report.verdict, 'keep');
  assert.equal(st.round.report.directions[0].id, 'next');

  // 2) Outside objective thread without objectiveId lists real objectives; with objectiveId + cycle inspects exact cycle.
  const listed = await f.tool('status', {}, 'manager-cat', 'other-thread');
  assert.equal(listed.objectives.length, 1);
  assert.equal(listed.objectives[0].id, o.id);
  const cross = await f.tool('status', { objectiveId: o.id, cycle: 1 }, 'manager-cat', 'other-thread');
  assert.equal(cross.objective.id, o.id);
  assert.equal(cross.round.n, 1);
  const missingCycle = await f.tool('status', { objectiveId: o.id, cycle: 99 }, 'manager-cat', 'other-thread');
  assert.equal(missingCycle.status, 404);
});

test('rsi_operate enforces owner-designated policy.manager gate, records delegated attribution, blocks privilege escalation, and wakes cross-thread parallel-self cleanly', async (t) => {
  const f = await fixture(t), o = await f.create();
  await f.initialize(o, { groups: [{ id: 'control', label: 'Control', vars: {}, control: true }], seeds: [91] });
  await execute(f, o);
  await report(f, o, 'keep', [{ k: 'opt1', title: 'next opt', why: 'reason', kind: 'code', target: 'lr' }]);

  // 1) Without policy.manager set, rsi_operate fails closed with 403.
  const noMgr = await f.tool('operate', { op: 'life', action: 'pause' }, 'mgr-cat', o.thread);
  assert.equal(noMgr.status, 403);

  // 2) Owner designates mgr-cat as policy.manager via HTTP op: 'manager'; non-manager still gets 403.
  const cats = [{ id: 'mgr-cat', name: '墨墨', model: 'm', handle: '@gemini' }, { id: 'codex', name: '砚砚', model: 'm', handle: '@codex' }];
  assert.equal((await f.http('POST', { op: 'manager', objective: o.id, v: 'mgr-cat', cats })).status, 200);
  const viewAfter = (await f.http('GET', undefined, { view: 'exp', project: f.project, pick: `obj:${o.id}` }));
  assert.equal(viewAfter.policy.managerId, 'mgr-cat');
  assert.equal((await f.tool('operate', { op: 'life', action: 'pause' }, 'codex', o.thread)).status, 403);

  // 3) Unauthorized ops (e.g. changing manager / deleting objective) are rejected with 400.
  assert.equal((await f.tool('operate', { op: 'manager', objectiveId: o.id }, 'mgr-cat', 'infra-thread')).status, 400);
  assert.equal((await f.tool('operate', { op: 'delete', objectiveId: o.id }, 'mgr-cat', 'infra-thread')).status, 400);

  // 4) Designated manager operates cross-thread: pause -> resume -> initStepRefresh(run) -> expDecide -> prepConfirm(section).
  assert.equal((await f.tool('operate', { op: 'life', objectiveId: o.id, action: 'pause' }, 'mgr-cat', 'infra-thread')).ok, true);
  assert.equal((await f.read()).experiments[o.id].objective.state, 'paused');
  assert.equal((await f.tool('operate', { op: 'life', objectiveId: o.id, action: 'resume' }, 'mgr-cat', 'infra-thread')).ok, true);
  assert.equal((await f.read()).experiments[o.id].objective.state, 'pending');

  // Switch step 3 owner to mgr-cat itself and refresh from another thread -> must still send a real wake in objective thread (not suppressed by inTurn!).
  assert.equal((await f.tool('operate', { op: 'stepMember', objectiveId: o.id, k: 'run', catId: 'mgr-cat' }, 'mgr-cat', 'infra-thread')).ok, true);
  const sendsBefore = f.sends.length;
  assert.equal((await f.tool('operate', { op: 'initStepRefresh', objectiveId: o.id, k: 'run' }, 'mgr-cat', 'infra-thread')).ok, true);
  const stepWake = f.sends.slice(sendsBefore).find((s) => s.wake?.catId === 'mgr-cat' && s.threadId === o.thread);
  assert.ok(stepWake, 'cross-thread rsi_operate must still wake parallel-self in objective thread');

  // Re-submit step 3 then batch-confirm pending human items via rsi_operate prepConfirm.
  await f.tool('task', {}, 'mgr-cat', o.thread);
  assert.equal((await f.tool('executor', { ...f.commands, poll: 7 }, 'mgr-cat', o.thread)).state, 'probing');
  await until(f.read, (s) => s.experiments[o.id].executor.state === 'passed');
  const runItems = (await f.read()).experiments[o.id].prep.filter((p) => p.section === 'run').map((p) => ({ id: p.id, title: p.title, value: p.value }));
  assert.equal((await f.tool('submit', { step: 'run', items: runItems }, 'mgr-cat', o.thread)).ok, true);
  const confirmed = await f.tool('operate', { op: 'prepConfirm', objectiveId: o.id, section: 'run' }, 'mgr-cat', 'infra-thread');
  assert.equal(confirmed.ok, true);
  assert.equal(confirmed.prepSettled, true);
  assert.ok((await f.read()).experiments[o.id].prep.filter((p) => p.section === 'run' && p.neededFrom === 'human').every((p) => p.by === '墨墨（受托）'));

  // Delegated expDecide records delegated attribution and wakes iterate member.
  const decided = await f.tool('operate', { op: 'expDecide', objectiveId: o.id, n: 1, pick: 'direction', directionId: 'next' }, 'mgr-cat', 'infra-thread');
  assert.equal(decided.ok, true);
  const exp = (await f.read()).experiments[o.id];
  assert.equal(exp.rounds[0].decision.by, '墨墨（受托）');
  assert.equal(exp.versionRequest.cycle, 1);

  // 5) Owner revokes policy.manager -> mgr-cat immediately gets 403 again.
  assert.equal((await f.http('POST', { op: 'manager', objective: o.id, v: '' })).status, 200);
  assert.equal((await f.tool('operate', { op: 'life', objectiveId: o.id, action: 'pause' }, 'mgr-cat', 'infra-thread')).status, 403);
});

test('rsi_version({cannot}) on a non-repair versionRequest returns the cycle to pending without mutating versions or unpausing', async (t) => {
  const f = await fixture(t), o = await f.create();
  await f.initialize(o, { groups: [{ id: 'control', label: 'Control', vars: {}, control: true }], seeds: [201] });
  await execute(f, o);
  await f.tool('task', {}, 'cat-b5ddoo9l', o.thread);
  assert.equal((await f.tool('conclude', {
    cycle: 1,
    verdict: 'insufficient',
    findings: 'Cycle 1 failed before remote launch',
    options: [
      { k: 'exec-fix', title: 'Direct execution fix', why: 'fix payload', kind: 'execution', target: 'payload' },
      { k: 'explore-retry', title: 'Complete explore retry', why: 're-register explore', kind: 'discriminate', target: 'payload' },
    ],
  }, 'cat-b5ddoo9l', o.thread)).ok, true);

  // Pick execution direction -> sets versionRequest.direct = true.
  assert.equal((await f.http('POST', { op: 'expDecide', objective: o.id, n: 1, pick: 'direction', directionId: 'exec-fix' }, { project: f.project })).status, 200);
  const beforeReturn = (await f.read()).experiments[o.id];
  assert.equal(beforeReturn.versionRequest.direct, true);
  assert.equal(beforeReturn.objective.state, 'running');

  // Iterate member claims version turn, hits direct+reservedSeeds conflict, and returns via cannot.
  await f.tool('task', {}, 'codex', o.thread);
  const blocked = await f.tool('version', { change: 're-register', config: {}, tier: 'explore', seeds: 1, skipControl: true, reservedSeeds: [202] }, 'codex', o.thread);
  assert.match(blocked.error, /reservedSeeds is not allowed on direct execution fixes/);

  const returned = await f.tool('version', { cannot: 'direct execution fix conflicts with explore reservedSeeds' }, 'codex', o.thread);
  assert.equal(returned.ok, true);
  assert.equal(returned.returned, true);
  assert.equal(returned.cycle, 1);

  const afterReturn = (await f.read()).experiments[o.id];
  assert.equal(afterReturn.versionRequest, undefined);
  assert.equal(afterReturn.rounds[0].decision, null);
  assert.equal(afterReturn.objective.state, 'pending');
  assert.equal(afterReturn.objective.currentVersion, 'v1');
  assert.equal(afterReturn.versions.length, 1);
  assert.equal((await f.tool('status', { objectiveId: o.id }, 'codex', o.thread)).active.pendingDecisionCycle, 1);

  // Also verify cannot while paused preserves paused state and updates resumeTo to pending.
  assert.equal((await f.http('POST', { op: 'expDecide', objective: o.id, n: 1, pick: 'direction', directionId: 'exec-fix' }, { project: f.project })).status, 200);
  await f.tool('task', {}, 'codex', o.thread);
  assert.equal((await f.http('POST', { op: 'life', objective: o.id, action: 'pause' })).status, 200);
  assert.equal((await f.tool('version', { cannot: 'still conflicts while paused' }, 'codex', o.thread)).returned, true);
  const pausedExp = (await f.read()).experiments[o.id];
  assert.equal(pausedExp.objective.state, 'paused');
  assert.equal(pausedExp.objective.resumeTo, 'pending');
  assert.equal(pausedExp.rounds[0].decision, null);
  assert.equal((await f.http('POST', { op: 'life', objective: o.id, action: 'resume' })).status, 200);
  assert.equal((await f.read()).experiments[o.id].objective.state, 'pending');

  // Re-pick non-direct discriminate direction and verify explore reservedSeeds registration succeeds without overwriting currentVersion.
  assert.equal((await f.http('POST', { op: 'expDecide', objective: o.id, n: 1, pick: 'direction', directionId: 'explore-retry' }, { project: f.project })).status, 200);
  await f.tool('task', {}, 'codex', o.thread);
  const reg = await f.tool('version', { change: 're-register explore', config: { delta: 1 }, tier: 'explore', seeds: 1, skipControl: true, reservedSeeds: [205] }, 'codex', o.thread);
  assert.equal(reg.ok, true);
  assert.equal(reg.version, 'v2');
  const finalExp = (await f.read()).experiments[o.id];
  assert.equal(finalExp.objective.currentVersion, 'v1');
  assert.deepEqual(finalExp.upcoming.reservedSeeds, [205]);
});

test('expDecide allows re-deciding an undecided-version cycle before version registration, invalidates stale claims, and rejects 409 after version registration', async (t) => {
  const f = await fixture(t), o = await f.create();
  await f.initialize(o, { groups: [{ id: 'control', label: 'Control', vars: {}, control: true }], seeds: [301] });
  const cats = [{ id: 'mgr-cat', name: '墨墨', model: 'm', handle: '@gemini' }, { id: 'codex', name: '砚砚', model: 'm', handle: '@codex' }];
  assert.equal((await f.http('POST', { op: 'manager', objective: o.id, v: 'mgr-cat', cats })).status, 200);

  await execute(f, o);
  await f.tool('task', {}, 'cat-b5ddoo9l', o.thread);
  assert.equal((await f.tool('conclude', {
    cycle: 1,
    verdict: 'insufficient',
    findings: 'Cycle 1 failed before launch',
    options: [
      { k: 'exec-fix', title: 'Direct execution fix', why: 'fix', kind: 'execution', target: 'payload' },
      { k: 'explore-retry', title: 'Complete explore retry', why: 'retry', kind: 'discriminate', target: 'payload' },
    ],
  }, 'cat-b5ddoo9l', o.thread)).ok, true);

  // Manager picks execution direction -> direct=true; codex claims the turn.
  assert.equal((await f.tool('operate', { op: 'expDecide', objectiveId: o.id, n: 1, pick: 'direction', directionId: 'exec-fix' }, 'mgr-cat', 'infra-thread')).ok, true);
  assert.equal((await f.read()).experiments[o.id].versionRequest.direct, true);
  await f.tool('task', {}, 'codex', o.thread, 'turn-old');

  // Manager re-decides Cycle 1 to non-direct explore-retry before any version is registered.
  const redecided = await f.tool('operate', { op: 'expDecide', objectiveId: o.id, n: 1, pick: 'direction', directionId: 'explore-retry', note: 'switch off direct' }, 'mgr-cat', 'infra-thread');
  assert.equal(redecided.ok, true);
  const exp = (await f.read()).experiments[o.id];
  assert.equal(exp.rounds[0].decision.directionId, 'explore-retry');
  assert.equal(exp.rounds[0].decision.by, '墨墨（受托）');
  assert.equal(exp.versionRequest.direct, undefined);
  assert.equal(exp.versionRequest.invocationId, undefined);
  assert.equal(exp.versions.length, 1);
  assert.equal(exp.objective.currentVersion, 'v1');

  // Stale invocationId cannot submit against the replaced versionRequest (403).
  const stale = await f.tool('version', { change: 'stale', config: {} }, 'codex', o.thread, 'turn-old');
  assert.equal(stale.status, 403);

  // Fresh turn claims and registers v2 with reservedSeeds cleanly.
  await f.tool('task', {}, 'codex', o.thread, 'turn-new');
  const reg = await f.tool('version', { change: 'v2 explore', config: { delta: 1 }, tier: 'explore', seeds: 1, skipControl: true, reservedSeeds: [305] }, 'codex', o.thread, 'turn-new');
  assert.equal(reg.ok, true);
  assert.equal(reg.version, 'v2');

  // Once v2 is registered (versionRequest consumed), re-deciding Cycle 1 MUST still return 409.
  const late = await f.tool('operate', { op: 'expDecide', objectiveId: o.id, n: 1, pick: 'direction', directionId: 'exec-fix' }, 'mgr-cat', 'infra-thread');
  assert.equal(late.status, 409);
});

test('alpha.114/115: pure RSI lineage parent (decoupled from git), preparing node, baseVersion in direction, conclude disposition/tag, rsi_status slimming, lineageFix CAS op, and retryable:false real failures', async (t) => {
  const f = await fixture(t), o = await f.create({ repair: '0' });
  git(f.project, 'init', '-b', 'main');
  git(f.project, 'config', 'user.email', 'rsi@test.local');
  git(f.project, 'config', 'user.name', 'RSI Test');
  await writeFile(join(f.project, 'a.txt'), 'v1\n');
  git(f.project, 'add', '.'); git(f.project, 'commit', '-m', 'base v1');
  const c1 = git(f.project, 'rev-parse', 'HEAD');
  await writeFile(join(f.project, 'a.txt'), 'v2\n');
  git(f.project, 'add', '.'); git(f.project, 'commit', '-m', 'branch A v2');
  const c2 = git(f.project, 'rev-parse', 'HEAD');
  // Even when c3 is committed linearly on top of dead-end c2 (typical single-branch dev workflow),
  // RSI experimental lineage must backtrack past dead_end v2 to v1 rather than following git commit ancestry!
  await writeFile(join(f.project, 'b.txt'), 'v3\n');
  git(f.project, 'add', '.'); git(f.project, 'commit', '-m', 'branch B v3 committed linearly on c2');
  const c3 = git(f.project, 'rev-parse', 'HEAD');
  await writeFile(join(f.project, 'b.txt'), 'v4\n');
  git(f.project, 'add', '.'); git(f.project, 'commit', '-m', 'branch B v4');
  const c4 = git(f.project, 'rev-parse', 'HEAD');

  await f.initialize(o, { groups: [{ id: 'control', label: 'Control', vars: {}, control: true }], seeds: [401] });
  const cats = [{ id: 'mgr-cat', name: '墨墨', model: 'm', handle: '@gemini' }, { id: 'codex', name: '砚砚', model: 'm', handle: '@codex' }];
  assert.equal((await f.http('POST', { op: 'manager', objective: o.id, v: 'mgr-cat', cats })).status, 200);

  await execute(f, o);
  await f.tool('task', {}, 'cat-b5ddoo9l', o.thread);
  assert.equal((await f.tool('conclude', {
    cycle: 1, verdict: 'keep', disposition: 'advance', tag: '基线稳定',
    findings: 'Baseline verified',
    options: [{ k: 'try-a', title: 'Try branch A', why: 'test', kind: 'code', target: 'a.txt' }],
  }, 'cat-b5ddoo9l', o.thread)).ok, true);
  assert.equal((await f.tool('operate', { op: 'expDecide', objectiveId: o.id, n: 1, pick: 'direction', directionId: 'try-a' }, 'mgr-cat', 'infra')).ok, true);

  // Register v2 with commit c2 -> parent is v1 (non-dead-end lastRound version).
  await f.tool('task', {}, 'codex', o.thread, 't-v2');
  const r2 = await f.tool('version', { change: 'Branch A', commit: c2, config: { x: 2 }, tier: 'explore', seeds: 1, skipControl: true, aspects: ['object'] }, 'codex', o.thread, 't-v2');
  assert.equal(r2.ok, true);
  assert.equal((await f.read()).experiments[o.id].versions.find((v) => v.id === 'v2').parent, 'v1');

  await execute(f, o);
  await f.tool('task', {}, 'cat-b5ddoo9l', o.thread);
  assert.equal((await f.tool('conclude', {
    cycle: 2, verdict: 'tune', disposition: 'dead_end', tag: '分支 A 退化',
    findings: 'Branch A dead-end',
    options: [{ k: 'try-b', title: 'Try branch B', why: 'branch back', kind: 'code', target: 'b.txt', cites: [`${o.id}-cycle-1`] }],
  }, 'cat-b5ddoo9l', o.thread)).ok, true);
  assert.equal((await f.tool('operate', { op: 'expDecide', objectiveId: o.id, n: 2, pick: 'direction', directionId: 'try-b' }, 'mgr-cat', 'infra')).ok, true);

  // Before v3 is registered, overviewMap must surface a virtual "preparing" v3 node hanging off v1 (backtracked past dead_end v2)!
  const { viewModel } = await import('../dist/views.js');
  const vmPrep = viewModel(await f.read(), 'exp', { project: f.project, pick: `obj:${o.id}`, selO: `${o.id}/v3>prep` });
  const prepNode = vmPrep.overviewMap.nodes.find((n) => n.id === 'v3');
  assert.ok(prepNode && prepNode.preparing === true && prepNode.state === 'preparing');
  assert.equal(prepNode.parent, 'v1');
  assert.equal(vmPrep.overviewMap.stats.total, 2);
  assert.equal(vmPrep.overviewMap.stats.preparing, 'v3');
  assert.equal(vmPrep.overviewMap.selectedVersion, 'v3');
  assert.equal(vmPrep.overviewMap.selectedDetail.causality.basisKind, 'preparing');

  // Register v3 with linear git commit c3 (child of dead_end c2) -> pure RSI lineage backtracks past dead_end v2 to v1, and MUST NOT inherit dead_end/tag.
  await f.tool('task', {}, 'codex', o.thread, 't-v3');
  assert.equal((await f.tool('version', { change: 'Branch B', commit: c3, config: { x: 3 }, tier: 'explore', seeds: 1, skipControl: true }, 'codex', o.thread, 't-v3')).ok, true);
  const v3AfterReg = (await f.read()).experiments[o.id].versions.find((v) => v.id === 'v3');
  assert.equal(v3AfterReg.parent, 'v1');
  assert.equal(v3AfterReg.disposition, undefined);
  assert.equal(v3AfterReg.tag, undefined);
  const vmBeforeC3 = viewModel(await f.read(), 'exp', { project: f.project, pick: `obj:${o.id}` });
  const v3NodeBefore = vmBeforeC3.overviewMap.nodes.find((n) => n.id === 'v3');
  assert.equal(v3NodeBefore.state, 'preparing', 'registered upcoming version before first run shows preparing');
  assert.equal(v3NodeBefore.pruned, false);

  await execute(f, o);
  await f.tool('task', {}, 'cat-b5ddoo9l', o.thread);
  assert.equal((await f.tool('conclude', {
    cycle: 3, verdict: 'tune', disposition: 'advance', tag: '分支 B 推进', findings: 'Branch B ok',
    options: [{ k: 'try-b2', title: 'Continue B', why: 'next', kind: 'code', target: 'b.txt', cites: [`${o.id}-cycle-1`] }],
  }, 'cat-b5ddoo9l', o.thread)).ok, true);
  const vmAfterC3 = viewModel(await f.read(), 'exp', { project: f.project, pick: `obj:${o.id}` });
  const v3NodeAfter = vmAfterC3.overviewMap.nodes.find((n) => n.id === 'v3');
  assert.equal(v3NodeAfter.disposition, 'advance');
  assert.equal(v3NodeAfter.tag, '分支 B 推进');
  assert.equal(v3NodeAfter.pruned, false);
  assert.notEqual(v3NodeAfter.state, 'deadEnd');
  assert.equal((await f.tool('operate', { op: 'expDecide', objectiveId: o.id, n: 3, pick: 'direction', directionId: 'try-b2' }, 'mgr-cat', 'infra')).ok, true);

  // Register v4 continuing non-dead-end v3 -> parent auto-derived as v3 (independent of git).
  await f.tool('task', {}, 'codex', o.thread, 't-v4');
  const badBase = await f.tool('version', { change: 'bad', baseVersion: 'v999', config: { x: 4 } }, 'codex', o.thread, 't-v4');
  assert.match(badBase.error, /Unknown baseVersion/);
  assert.equal((await f.tool('version', { change: 'Branch B step 2', commit: c4, config: { x: 4 }, tier: 'explore', seeds: 1, skipControl: true }, 'codex', o.thread, 't-v4')).ok, true);
  assert.equal((await f.read()).experiments[o.id].versions.find((v) => v.id === 'v4').parent, 'v3');

  // Register v5 via direction baseVersion='v2' (persisted on versionRequest and inherited by rsi_version)
  await execute(f, o);
  await f.tool('task', {}, 'cat-b5ddoo9l', o.thread);
  assert.equal((await f.tool('conclude', {
    cycle: 4, verdict: 'tune', findings: 'Branch B2 ok',
    options: [{ k: 'try-cfg', title: 'Code branch from v2', why: 'new code', kind: 'code', target: 'x', baseVersion: 'v2', cites: [`${o.id}-cycle-1`] }],
  }, 'cat-b5ddoo9l', o.thread)).ok, true);
  assert.equal((await f.tool('operate', { op: 'expDecide', objectiveId: o.id, n: 4, pick: 'direction', directionId: 'try-cfg' }, 'mgr-cat', 'infra')).ok, true);
  assert.equal((await f.read()).experiments[o.id].versionRequest.baseVersion, 'v2');
  await f.tool('task', {}, 'codex', o.thread, 't-v5');
  assert.equal((await f.tool('version', { change: 'Config retry off v2', config: { x: 5 }, tier: 'explore', seeds: 1, skipControl: true }, 'codex', o.thread, 't-v5')).ok, true);
  assert.equal((await f.read()).experiments[o.id].versions.find((v) => v.id === 'v5').parent, 'v2');

  // Test rsi_status slimming: scope=brief, sinceVersion, versionsLimit
  const brief = await f.tool('status', { objectiveId: o.id, scope: 'brief', sinceVersion: 'v2' }, 'mgr-cat', 'infra');
  assert.equal(brief.scope, 'brief');
  assert.equal(brief.versionsTotal, 5);
  assert.deepEqual(brief.versions.map((v) => v.id), ['v3', 'v4', 'v5']);
  assert.equal(brief.executor, undefined);
  const limited = await f.tool('status', { objectiveId: o.id, versionsLimit: 2 }, 'mgr-cat', 'infra');
  assert.equal(limited.versionsTotal, 5);
  assert.deepEqual(limited.versions.map((v) => v.id), ['v4', 'v5']);

  // Test lineageFix CAS op: non-manager rejected 403, cycle rejected 400, valid patch updates atomically with provenance
  const unauth = await f.tool('operate', { op: 'lineageFix', objectiveId: o.id, patches: [{ version: 'v3', aspects: ['object'] }] }, 'codex', 'infra');
  assert.equal(unauth.status, 403);
  const cyc = await f.tool('operate', { op: 'lineageFix', objectiveId: o.id, patches: [{ version: 'v3', parent: 'v4' }] }, 'mgr-cat', 'infra');
  assert.ok(cyc.error && /cycle/i.test(cyc.error));
  const fixed = await f.tool('operate', {
    op: 'lineageFix', objectiveId: o.id, annotatedBy: '墨墨（回填）',
    patches: [{ version: 'v3', aspects: ['object', 'observability'], tag: '主干 B1' }],
  }, 'mgr-cat', 'infra');
  assert.equal(fixed.ok, true);
  const stAfter = await f.tool('status', { objectiveId: o.id }, 'mgr-cat', 'infra');
  const v3St = stAfter.versions.find((v) => v.id === 'v3');
  assert.deepEqual(v3St.aspects, ['object', 'observability']);
  assert.equal(v3St.tag, '主干 B1');
  assert.equal(v3St.annotatedBy, '墨墨（回填）');
  const v2St = stAfter.versions.find((v) => v.id === 'v2');
  assert.equal(v2St.disposition, 'dead_end');
  assert.equal(v2St.tag, '分支 A 退化');

  // Test retryable:false on submit -> classified as kind:'real' with 0 retries (not env failure)
  const f2 = await fixture(t), o2 = await f2.create({ repair: '0' });
  f2.commands.submit = `node -e 'console.log(JSON.stringify({retryable:false,reason:"precision gate 0.038"}));process.exit(1)'`;
  await f2.initialize(o2, { groups: [{ id: 'control', label: 'Control', vars: {}, control: true }], seeds: [501] });
  await execute(f2, o2);
  const run2 = (await f2.read()).experiments[o2.id].rounds[0].runs[0];
  assert.equal(run2.retries, 0);
  assert.equal(run2.state, 'done');
  assert.equal(run2.error.kind, 'real');
  assert.equal(run2.evidence, true);
});

test('alpha.118: subprocess collect slices flow end-to-end into run.slices, rsi_task evaluate.slices, report.slices and chat conclusion card table', async (t) => {
  const f = await fixture(t), o = await f.create();
  Object.assign(f.commands, {
    submit: `node -e 'const fs=require("fs"),c=JSON.parse(fs.readFileSync(process.argv[1],"utf8")),d=c.delta||0;fs.writeFileSync(process.argv[2]+"/metrics.json",JSON.stringify({metrics:{score:10+d,g1:0},slices:{load:[{at:1,values:{qps:40+d*10,p99:30}},{at:8,values:{qps:80+d*20,p99:d>0?60:95}}]}}))' {config} {run}`,
    collect: '{run}/metrics.json',
  });
  // Initialize with Step 4 declaring slices + guardrail
  const metricsWithSlices = {
    version: 'E1',
    items: [
      { id: 'score', name: 'Score', how: 'metrics.json score', dir: 'up', guard: false },
      { id: 'g1', name: 'ZeroDrift', how: 'metrics.json g1', dir: 'down', threshold: 0, guard: true },
    ],
    slices: [{
      id: 'load', name: '负载档位', axis: '并发', axisUnit: 'c',
      stats: [
        { id: 'qps', name: 'QPS', dir: 'up', primary: true },
        { id: 'p99', name: 'P99', unit: 'ms', dir: 'down', threshold: 80 },
      ],
    }],
  };
  await f.initialize(o, plan({ delta: 2 }), { metrics: metricsWithSlices });
  const ran = await execute(f, o);
  assert.equal(ran.runs.every((r) => Array.isArray(r.slices?.load) && r.slices.load.length === 2), true);
  // rsi_task exposes aggregated slices to evaluator
  const evalTask = await f.tool('task', {}, 'cat-b5ddoo9l', o.thread);
  assert.equal(evalTask.evaluate.slices.length, 1);
  assert.equal(evalTask.evaluate.slices[0].cells.find((c) => c.group === 'control' && c.at === 8).pass, false);
  assert.equal(evalTask.evaluate.slices[0].cells.find((c) => c.group === 'change' && c.at === 8).pass, true);
  // Conclude persists report.slices, compacts duplicate attempt.slices, and sends Markdown table in chat conclusion card
  const concluded = await f.tool('conclude', { cycle: 1, verdict: 'keep', findings: 'Slice throughput improved', options: [{ k: 'next', title: 'Next', why: 'keep going' }] }, 'cat-b5ddoo9l', o.thread);
  assert.equal(concluded.ok, true);
  const stored = (await f.read()).experiments[o.id].rounds[0];
  assert.equal(stored.report.slices.length, 1);
  assert.equal(stored.runs.every((r) => r.attempts.every((a) => !a.slices)), true);
  await until(() => f.sends.some((s) => s.payload.elements.some((e) => e.kind === 'rich_block' && e.payload.title.includes('第 1 周期结论'))), (ok) => ok, 'conclusion card with slice table');
  const card = f.sends.flatMap((s) => s.payload.elements).find((e) => e.kind === 'rich_block' && e.payload.title.includes('第 1 周期结论'));
  assert.match(card.payload.bodyMarkdown, /\| 并发 \|/);
  assert.match(card.payload.bodyMarkdown, /1\.5×/);
  assert.match(card.payload.bodyMarkdown, /质量护栏 1\/1 全部通过/);
});

test('alpha.121: rsi_status brief separates failedCount (state===failed) from partialCount (state===done with error)', async (t) => {
  const f = await fixture(t), o = await f.create({ repair: '0' });
  // Seed 1: clean done; Seed 2: done with missing optional metric (real collect error); Seed 3: env failure -> state=failed
  Object.assign(f.commands, {
    submit: `node -e 'const fs=require("fs"),s=Number(process.argv[1]);if(s===3){process.exit(1);}const m=s===1?{score:10,guard:1}:{score:11};fs.writeFileSync(process.argv[2]+"/metrics.json",JSON.stringify({metrics:m}))' {seed} {run}`,
    collect: '{run}/metrics.json',
  });
  const metrics = {
    version: 'E1',
    items: [
      { id: 'score', name: 'Score', how: 'metrics.json score', dir: 'up', guard: false },
      { id: 'guard', name: 'Guard', how: 'metrics.json guard', dir: 'down', threshold: 2, guard: true },
    ],
  };
  await f.initialize(o, { groups: [{ id: 'control', label: 'Control', vars: {}, control: true }], seeds: [1, 2, 3] }, { metrics });
  const ran = await execute(f, o);
  const bySeed = Object.fromEntries(ran.runs.map((r) => [r.seed, r]));
  assert.equal(bySeed[1].state, 'done');
  assert.equal(bySeed[1].error, null);
  assert.equal(bySeed[2].state, 'done');
  assert.equal(bySeed[2].error?.kind, 'real');
  assert.equal(bySeed[3].state, 'failed');
  assert.equal(bySeed[3].error?.kind, 'env');

  const brief = await f.tool('status', { objectiveId: o.id, scope: 'brief' }, 'cat-b5ddoo9l', o.thread);
  assert.equal(brief.round.runsCount, 3);
  assert.equal(brief.round.failedCount, 1);
  assert.equal(brief.round.partialCount, 1);
});

test('alpha.122: {harness}/{version}/{commit} placeholders allow upgraded async Step 3 harness (and >1800s timeout) to drive untouched legacy currentVersion in confirm cycles', async (t) => {
  const f = await fixture(t), o = await f.create({ repair: '0' });
  git(f.project, 'init');
  git(f.project, 'config', 'user.email', 'test@example.com');
  git(f.project, 'config', 'user.name', 'test');
  // Legacy v1 commit: only has model.json and legacy sync runner, NO async harness/ directory.
  await writeFile(join(f.project, 'model.json'), JSON.stringify({ score: 10 }) + '\n');
  git(f.project, 'add', '.'); git(f.project, 'commit', '-m', 'legacy v1 baseline');
  const c1 = git(f.project, 'rev-parse', 'HEAD');

  f.commands.submit = `node -e 'const fs=require("fs"),m=JSON.parse(fs.readFileSync("model.json","utf8"));fs.writeFileSync(process.argv[1]+"/metrics.json",JSON.stringify({metrics:{score:m.score}}))' {run}`;
  await f.initialize(o, { groups: [{ id: 'control', label: 'Control', vars: {}, control: true }], seeds: [601] });
  const cats = [{ id: 'mgr-cat', name: '墨墨', model: 'm', handle: '@gemini' }, { id: 'codex', name: '砚砚', model: 'm', handle: '@codex' }];
  assert.equal((await f.http('POST', { op: 'manager', objective: o.id, v: 'mgr-cat', cats })).status, 200);

  await execute(f, o);
  await f.tool('task', {}, 'cat-b5ddoo9l', o.thread);
  assert.equal((await f.tool('conclude', {
    cycle: 1, verdict: 'tune', findings: 'Legacy v1 baseline measured',
    options: [{ k: 'upgrade-v2', title: 'Upgrade model and async harness', why: 'verify confirm against untouched v1' }],
  }, 'cat-b5ddoo9l', o.thread)).ok, true);
  assert.equal((await f.tool('operate', { op: 'expDecide', objectiveId: o.id, n: 1, pick: 'direction', directionId: 'upgrade-v2' }, 'mgr-cat', 'infra')).ok, true);

  // New v2 commit: improves model.json AND introduces upgraded async harness scripts ONLY in v2.
  await writeFile(join(f.project, 'model.json'), JSON.stringify({ score: 25 }) + '\n');
  await mkdir(join(f.project, 'harness'), { recursive: true });
  await writeFile(join(f.project, 'harness', 'preflight.mjs'), `import { existsSync } from 'node:fs';
console.log(JSON.stringify({ python: '3.12', hasModelInCwd: existsSync('model.json') }));
`);
  await writeFile(join(f.project, 'harness', 'submit.mjs'), `import { readFileSync, writeFileSync } from 'node:fs';
const [, , configPath, runDir, seed, versionId, commitSha] = process.argv;
const model = JSON.parse(readFileSync('model.json', 'utf8'));
const jobId = 'job-' + versionId + '-' + seed;
writeFileSync(runDir + '/meta.json', JSON.stringify({ cwd: process.cwd(), versionId, commitSha, score: model.score, configPath }));
console.log(JSON.stringify({ jobId }));
`);
  await writeFile(join(f.project, 'harness', 'get.mjs'), `console.log(JSON.stringify({ state: 'done', exitCode: 0 }));\n`);
  await writeFile(join(f.project, 'harness', 'collect.mjs'), `import { readFileSync } from 'node:fs';
const [, , runDir] = process.argv;
const meta = JSON.parse(readFileSync(runDir + '/meta.json', 'utf8'));
console.log(JSON.stringify({ metrics: { score: meta.score } }));
`);
  await writeFile(join(f.project, 'harness', 'cancel.mjs'), `process.exit(0);\n`);
  git(f.project, 'add', '.'); git(f.project, 'commit', '-m', 'v2 model + async harness');
  const c2 = git(f.project, 'rev-parse', 'HEAD');

  // Register v2 as a formal confirm cycle (control=v1 vs change=v2).
  await f.tool('task', {}, 'codex', o.thread, 't-v2');
  const regV2 = await f.tool('version', { change: 'Upgraded model + async harness', commit: c2, config: { x: 2 }, tier: 'confirm', seeds: 1 }, 'codex', o.thread, 't-v2');
  assert.equal(regV2.ok, true, JSON.stringify(regV2));

  // Refresh Step 3 executor to use {harness}/harness/*.mjs with timeout=4200 (covering 2700s soak).
  assert.equal((await f.tool('operate', { op: 'initStepRefresh', objectiveId: o.id, k: 'run' }, 'mgr-cat', 'infra')).ok, true);
  await f.tool('task', {}, 'codex', o.thread, 't-exec');
  const exRes = await f.tool('executor', {
    preflight: 'node {harness}/harness/preflight.mjs',
    submit: 'node {harness}/harness/submit.mjs {config} {run} {seed} {version} {commit}',
    get: 'node {harness}/harness/get.mjs {run} {job}',
    collect: 'node {harness}/harness/collect.mjs {run} {job}',
    cancel: 'node {harness}/harness/cancel.mjs {run} {job}',
    timeout: 4200,
    poll: 1,
  }, 'codex', o.thread, 't-exec');
  assert.equal(exRes.ok, true, JSON.stringify(exRes));
  await until(f.read, (s) => s.experiments[o.id].executor.state === 'passed', 'Step 3 probe passed using {harness} on v2 while currentVersion is v1', 15000);
  assert.equal((await f.read()).experiments[o.id].executor.timeout, 4200);

  const runItems = (await f.read()).experiments[o.id].prep.filter((p) => p.section === 'run').map((p) => ({ id: p.id, value: 'Use {harness} with 4200s timeout' }));
  const subRes = await f.tool('submit', { step: 3, window: '不限制', items: runItems }, 'codex', o.thread, 't-exec');
  assert.equal(subRes.ok, true, JSON.stringify(subRes));
  assert.equal((await f.tool('operate', { op: 'prepConfirm', objectiveId: o.id, section: 'run' }, 'mgr-cat', 'infra')).ok, true);

  // Execute formal confirm Cycle 2: control=v1 (untouched legacy worktree) vs change=v2.
  const r2 = await execute(f, o);
  assert.equal(r2.n, 2);
  const ctrl = r2.runs.find((r) => r.group === 'control');
  const chg = r2.runs.find((r) => r.group === 'change');
  assert.equal(ctrl.state, 'done', JSON.stringify(ctrl.error));
  assert.equal(ctrl.error, null);
  assert.equal(chg.state, 'done', JSON.stringify(chg.error));
  assert.equal(chg.error, null);
  assert.equal(ctrl.metrics.score, 10);
  assert.equal(chg.metrics.score, 25);
  assert.equal(ctrl.env.commit, c1);
  assert.deepEqual(ctrl.env.harness, { version: 'v2', commit: c2 });
  assert.equal(chg.env.commit, c2);
  assert.deepEqual(chg.env.harness, { version: 'v2', commit: c2 });

  const ctrlMeta = JSON.parse(await readFile(join(ctrl.directory, 'meta.json'), 'utf8'));
  const chgMeta = JSON.parse(await readFile(join(chg.directory, 'meta.json'), 'utf8'));
  assert.equal(ctrlMeta.versionId, 'v1');
  assert.equal(ctrlMeta.commitSha, c1);
  assert.equal(chgMeta.versionId, 'v2');
  assert.equal(chgMeta.commitSha, c2);
  assert.notEqual(ctrlMeta.cwd, chgMeta.cwd);
  // Untouched legacy v1 worktree still has NO harness/ directory.
  const { existsSync } = await import('node:fs');
  assert.equal(existsSync(join(ctrlMeta.cwd, 'harness')), false);
  assert.equal(existsSync(join(chgMeta.cwd, 'harness')), true);

  const { comparison } = await import('../dist/cycles.js');
  const dAfter = (await f.read()).experiments[o.id];
  const cmp = comparison(dAfter, r2);
  assert.equal(cmp.comparable, true);
  assert.equal(cmp.groups.find((g) => g.group === 'change').beatsControl, true);
});

test('alpha.123: balanced order executes 4-seed confirm serially in AB/BA/AB/BA with per-arm {harness}/cwd isolation, carries over across confirm/version, preserves grouped default, and rejects invalid order fail-closed', async (t) => {
  const f = await fixture(t), o = await f.create({ repair: '0' });
  git(f.project, 'init');
  git(f.project, 'config', 'user.email', 'test@example.com');
  git(f.project, 'config', 'user.name', 'test');
  await writeFile(join(f.project, 'model.json'), JSON.stringify({ score: 10 }) + '\n');
  git(f.project, 'add', '.'); git(f.project, 'commit', '-m', 'v1 baseline');
  const c1 = git(f.project, 'rev-parse', 'HEAD');

  const execLog = join(f.project, 'exec-order.ndjson');
  await writeFile(join(f.project, 'run-arm.mjs'), `import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
const [, , configFile, runDir, seed, versionId, commitSha, harnessDir] = process.argv;
const cfg = JSON.parse(readFileSync(configFile, 'utf8'));
const model = JSON.parse(readFileSync('model.json', 'utf8'));
const group = runDir.split('/').pop().replace(/-s\\d+$/, '');
appendFileSync(${JSON.stringify(execLog)}, JSON.stringify({ group, seed: Number(seed), versionId, commitSha, cwd: process.cwd(), harnessDir, score: model.score, pairedPlan: cfg.pairedPlan ?? null }) + '\\n');
writeFileSync(runDir + '/metrics.json', JSON.stringify({ metrics: { score: model.score } }));
`);
  git(f.project, 'add', '.'); git(f.project, 'commit', '-m', 'add harness runner');
  const c1Runner = git(f.project, 'rev-parse', 'HEAD');

  f.commands.preflight = 'test -f {harness}/run-arm.mjs';
  f.commands.submit = `node {harness}/run-arm.mjs {config} {run} {seed} {version} {commit} {harness}`;
  f.commands.collect = '{run}/metrics.json';

  // Step 5 rejects invalid upcoming.order fail-closed.
  const badObj = await f.create({ repair: '0' });
  for (let guard = 0; guard < 12; guard++) {
    const d = (await f.read()).experiments[badObj.id];
    const entry = Object.entries(d.exec).find(([, e]) => e.state === 'started');
    if (!entry) break;
    const [section, execution] = entry;
    const task = await f.tool('task', {}, execution.by, badObj.thread);
    const step = task.steps.find((s) => s.section === section);
    const items = (step.examples ? step.examples.map((x) => ({ id: `own-${x.id}`, title: `Own ${x.title}` })) : step.items.filter((i) => !i.userOwned))
      .map((i) => ({ id: i.id, title: i.title, value: `Observed ${i.title}` }));
    if (section === 'design') {
      const badRes = await f.tool('submit', {
        step: step.step, items, unknowns: '', next: '',
        upcoming: { groups: [{ id: 'control', label: 'Control', vars: {}, control: true }], seeds: [1, 2], order: 'zigzag' },
      }, execution.by, badObj.thread);
      assert.match(badRes.error || '', /Invalid upcoming plan/);
      break;
    }
    const res = await f.tool('submit', {
      step: step.step, items, unknowns: '', next: '',
      ...(section === 'run' ? { window: '不限制' } : {}),
      ...(section === 'rules' ? { metrics: { version: 'E1', items: [{ id: 'score', name: 'Score', how: 'metrics.score', dir: 'up' }] } } : {}),
    }, execution.by, badObj.thread);
    assert.equal(res.ok, true, JSON.stringify(res));
    if (section === 'run') {
      await f.tool('executor', f.commands, execution.by, badObj.thread);
      await until(f.read, (s) => s.experiments[badObj.id].steps.run, 'badObj run step');
    }
    const after = (await f.read()).experiments[badObj.id];
    for (const item of after.prep.filter((p) => p.section === section && p.neededFrom === 'human' && p.state !== 'confirmed')) {
      assert.equal((await f.http('POST', { op: 'prep', objective: badObj.id, id: item.id, action: 'confirm' }, { project: f.project })).status, 200);
    }
  }

  // Initialize main objective with default (omitted) order and 2 seeds (including a spoofed pairedPlan) to verify backward-compatible grouped default strips spoofed pairedPlan.
  await f.initialize(o, {
    groups: [{ id: 'control', label: 'Control', vars: {}, control: true }, { id: 'change', label: 'InitChange', vars: { pairedPlan: [{ group: 'fake', seed: 999 }] } }],
    seeds: [10, 20],
  });
  const cats = [{ id: 'mgr-cat', name: '墨墨', model: 'm', handle: '@gemini' }, { id: 'codex', name: '砚砚', model: 'm', handle: '@codex' }];
  assert.equal((await f.http('POST', { op: 'manager', objective: o.id, v: 'mgr-cat', cats })).status, 200);

  const r1 = await execute(f, o);
  assert.equal(r1.plan.order, undefined);
  assert.deepEqual(r1.runs.map((r) => `${r.group}:${r.seed}`), ['control:10', 'control:20', 'change:10', 'change:20']);
  const log1 = (await readFile(execLog, 'utf8')).trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(log1.map((x) => `${x.group}:${x.seed}`), ['control:10', 'control:20', 'change:10', 'change:20']);
  assert.ok(log1.every((x) => x.pairedPlan === null), 'grouped default must strip spoofed pairedPlan');
  await writeFile(execLog, '');

  await f.tool('task', {}, 'cat-b5ddoo9l', o.thread);
  assert.equal((await f.tool('conclude', {
    cycle: 1, verdict: 'tune', findings: 'Baseline measured',
    options: [{ k: 'v2-balanced', title: '4-seed balanced confirm', why: 'avoid thermal drift' }],
  }, 'cat-b5ddoo9l', o.thread)).ok, true);
  assert.equal((await f.tool('operate', { op: 'expDecide', objectiveId: o.id, n: 1, pick: 'direction', directionId: 'v2-balanced' }, 'mgr-cat', 'infra')).ok, true);

  // Create v2 commit with improved score.
  await writeFile(join(f.project, 'model.json'), JSON.stringify({ score: 25 }) + '\n');
  git(f.project, 'add', '.'); git(f.project, 'commit', '-m', 'v2 candidate');
  const c2 = git(f.project, 'rev-parse', 'HEAD');

  // Invalid order in rsi_version fails closed without mutating versions or closing versionRequest.
  await f.tool('task', {}, 'codex', o.thread, 't-v2');
  const versionsBefore = (await f.read()).experiments[o.id].versions.length;
  const badVer = await f.tool('version', { change: 'bad order', commit: c2, config: {}, tier: 'confirm', seeds: 4, order: 'zigzag' }, 'codex', o.thread, 't-v2');
  assert.match(badVer.error || '', /order must be one of/);
  assert.equal((await f.read()).experiments[o.id].versions.length, versionsBefore);
  assert.ok((await f.read()).experiments[o.id].versionRequest);

  // Submit v2 with 4 seeds and order: 'balanced' (passing a spoofed pairedPlan in config to verify Host overwrites it on both control and change).
  const okVer = await f.tool('version', { change: 'v2 balanced confirm', commit: c2, config: { pairedPlan: [{ group: 'spoof', seed: 0 }] }, tier: 'confirm', seeds: 4, order: 'balanced' }, 'codex', o.thread, 't-v2');
  assert.equal(okVer.ok, true, JSON.stringify(okVer));
  assert.equal((await f.read()).experiments[o.id].upcoming.order, 'balanced');

  // Run Cycle 2 and verify exact AB / BA / AB / BA persisted queue AND on-disk execution order.
  const r2 = await execute(f, o);
  assert.equal(r2.n, 2);
  assert.equal(r2.plan.order, 'balanced');
  const [s0, s1, s2, s3] = r2.plan.seeds;
  const expectedPairedPlan = [
    { group: 'control', seed: s0 }, { group: 'change', seed: s0 },
    { group: 'change', seed: s1 }, { group: 'control', seed: s1 },
    { group: 'control', seed: s2 }, { group: 'change', seed: s2 },
    { group: 'change', seed: s3 }, { group: 'control', seed: s3 },
  ];
  const expectedAbBa = expectedPairedPlan.map((x) => `${x.group}:${x.seed}`);
  assert.deepEqual(r2.runs.map((r) => `${r.group}:${r.seed}`), expectedAbBa);

  const log2 = (await readFile(execLog, 'utf8')).trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(log2.map((x) => `${x.group}:${x.seed}`), expectedAbBa);
  for (const row of log2) {
    assert.deepEqual(row.pairedPlan, expectedPairedPlan, `Host must project identical pairedPlan into ${row.group}:${row.seed} config.json`);
    assert.equal(row.harnessDir, (await f.read()).experiments[o.id].versions.find((v) => v.id === 'v2').worktree);
    if (row.group === 'control') {
      assert.equal(row.versionId, 'v1');
      assert.equal(row.commitSha, c1Runner);
      assert.equal(row.score, 10);
    } else {
      assert.equal(row.versionId, 'v2');
      assert.equal(row.commitSha, c2);
      assert.equal(row.score, 25);
    }
  }
  assert.notEqual(c1, c2);

  // Full status snapshot exposes plan.order and persisted AB/BA runs order.
  const st = await f.tool('status', { objectiveId: o.id, scope: 'full', cycle: 2 }, 'cat-b5ddoo9l', o.thread);
  assert.equal(st.round.plan.order, 'balanced');
  assert.deepEqual(st.round.runs.map((r) => `${r.group}:${r.seed}`), expectedAbBa);

  // Concluding a winning balanced cycle preserves order: 'balanced' into the automatic confirmation upcoming plan.
  await f.tool('task', {}, 'cat-b5ddoo9l', o.thread);
  const c2Res = await f.tool('conclude', {
    cycle: 2, verdict: 'keep', findings: 'v2 beats v1 across all 4 balanced pairs',
    options: [{ k: 'next', title: 'Continue', why: 'confirm winner', cites: [`${o.id}-cycle-1`] }],
  }, 'cat-b5ddoo9l', o.thread);
  assert.equal(c2Res.ok, true, JSON.stringify(c2Res));
  assert.equal((await f.read()).experiments[o.id].upcoming.order, 'balanced');
});

test('alpha.123: balanced order persists queue across mid-cycle plugin restart (interrupted resume and async jobId recovery) without reordering or rerunning completed arms', async (t) => {
  const { existsSync } = await import('node:fs');
  // Part A: synchronous executor interrupted mid-cycle on arm #4 (control-s1); resume preserves AB/BA order & never reruns arms 1-3.
  const f1 = await fixture(t), o1 = await f1.create({ repair: '0' });
  const logFile1 = join(f1.project, 'sync-order.log');
  const gateFile1 = join(f1.project, 'arm4.hold');
  await writeFile(gateFile1, 'hold');
  await writeFile(join(f1.project, 'sync-arm.mjs'), `import { appendFileSync, existsSync, writeFileSync } from 'node:fs';
const [, , runDir, seed] = process.argv;
const group = runDir.split('/').pop().replace(/-s\\d+$/, '');
const tag = group + ':' + seed;
appendFileSync(${JSON.stringify(logFile1)}, tag + '\\n');
if (tag === 'control:202' && existsSync(${JSON.stringify(gateFile1)})) {
  writeFileSync(${JSON.stringify(join(f1.project, 'arm4.started'))}, 'yes');
  await new Promise((r) => setTimeout(r, 30000));
}
writeFileSync(runDir + '/metrics.json', JSON.stringify({ metrics: { score: group === 'change' ? 20 : 10 } }));
`);
  f1.commands.preflight = 'test -f sync-arm.mjs';
  f1.commands.submit = `node sync-arm.mjs {run} {seed}`;
  f1.commands.collect = '{run}/metrics.json';

  await f1.initialize(o1, {
    groups: [{ id: 'control', label: 'Control', vars: {}, control: true }, { id: 'change', label: 'Change', vars: {} }],
    seeds: [201, 202, 203, 204],
    order: 'balanced',
  });
  await f1.http('POST', { op: 'runCycle', objective: o1.id });
  await until(f1.read, (s) => {
    const r = s.experiments[o1.id].rounds[0];
    return r?.runs?.slice(0, 3).every((u) => u.state === 'done') && r?.runs?.[3]?.state === 'running'
      && existsSync(join(f1.project, 'arm4.started'));
  }, 'sync arm 1-3 done and arm 4 running');

  // Stop & restart plugin mid-cycle.
  await f1.activation().stop();
  await rm(gateFile1, { force: true });
  f1.start();
  await f1.http('GET', undefined, { view: 'exp', project: f1.project, pick: `obj:${o1.id}` });

  const afterRestart1 = (await f1.read()).experiments[o1.id].rounds[0];
  assert.equal(afterRestart1.state, 'interrupted');
  const expectedSeq1 = ['control:201', 'change:201', 'change:202', 'control:202', 'control:203', 'change:203', 'change:204', 'control:204'];
  assert.deepEqual(afterRestart1.runs.map((r) => `${r.group}:${r.seed}`), expectedSeq1);
  assert.deepEqual(afterRestart1.runs.slice(0, 3).map((r) => r.state), ['done', 'done', 'done']);
  assert.equal(afterRestart1.runs[3].retryable, true);

  // Resume interrupted cycle and verify arms 1-3 were never re-run and arms 4-8 ran in exact persisted AB/BA order.
  await f1.http('POST', { op: 'runCycle', objective: o1.id });
  const done1 = (await until(f1.read, (s) => s.experiments[o1.id].rounds[0].state === 'evaluating', 'sync resumed balanced cycle finished')).experiments[o1.id].rounds[0];
  assert.ok(done1.runs.every((r) => r.state === 'done'));
  const ranSeq1 = (await readFile(logFile1, 'utf8')).trim().split('\n');
  // Arms 1-3 ran once; arm 4 started before restart and was cleanly retried after resume; arms 5-8 ran once in exact order.
  assert.deepEqual(ranSeq1, [
    'control:201', 'change:201', 'change:202', 'control:202',
    'control:202', 'control:203', 'change:203', 'change:204', 'control:204',
  ]);

  // Part B: async executor (without cancel) restarts while arm #4 holds a persisted jobId; recovers in-place without resubmitting arm #4 or rerunning arms 1-3.
  const f2 = await fixture(t), o2 = await f2.create({ repair: '0' });
  const logFile2 = join(f2.project, 'async-submits.log');
  const gateFile2 = join(f2.project, 'async-arm4.hold');
  await writeFile(gateFile2, 'hold');
  await writeFile(join(f2.project, 'async-submit.mjs'), `import { appendFileSync, writeFileSync } from 'node:fs';
const [, , runDir, seed] = process.argv;
const group = runDir.split('/').pop().replace(/-s\\d+$/, '');
const tag = group + ':' + seed;
appendFileSync(${JSON.stringify(logFile2)}, tag + '\\n');
writeFileSync(runDir + '/metrics.json', JSON.stringify({ metrics: { score: group === 'change' ? 20 : 10 } }));
console.log(JSON.stringify({ jobId: 'job-' + tag }));
`);
  await writeFile(join(f2.project, 'async-get.mjs'), `import { existsSync } from 'node:fs';
const [, , jobId] = process.argv;
if (jobId === 'job-control:302' && existsSync(${JSON.stringify(gateFile2)})) {
  console.log(JSON.stringify({ state: 'running' }));
} else {
  console.log(JSON.stringify({ state: 'done', exitCode: 0 }));
}
`);
  f2.commands.preflight = 'test -f async-submit.mjs';
  f2.commands.submit = `node async-submit.mjs {run} {seed}`;
  f2.commands.get = `node async-get.mjs {job}`;
  f2.commands.collect = '{run}/metrics.json';
  f2.commands.poll = 1;
  delete f2.commands.cancel;

  await f2.initialize(o2, {
    groups: [{ id: 'control', label: 'Control', vars: {}, control: true }, { id: 'change', label: 'Change', vars: {} }],
    seeds: [301, 302, 303, 304],
    order: 'balanced',
  });
  await f2.http('POST', { op: 'runCycle', objective: o2.id });
  await until(f2.read, (s) => {
    const r = s.experiments[o2.id].rounds[0];
    return r?.runs?.slice(0, 3).every((u) => u.state === 'done') && r?.runs?.[3]?.jobId === 'job-control:302';
  }, 'async arm 1-3 done and arm 4 holds persisted jobId');

  // Restart plugin while arm #4 is polling remote job.
  await f2.activation().stop();
  await rm(gateFile2, { force: true });
  f2.start();
  await f2.http('GET', undefined, { view: 'exp', project: f2.project, pick: `obj:${o2.id}` });

  const done2 = (await until(f2.read, (s) => s.experiments[o2.id].rounds[0].state === 'evaluating', 'async resumed balanced cycle finished')).experiments[o2.id].rounds[0];
  const expectedSeq2 = ['control:301', 'change:301', 'change:302', 'control:302', 'control:303', 'change:303', 'change:304', 'control:304'];
  assert.deepEqual(done2.runs.map((r) => `${r.group}:${r.seed}`), expectedSeq2);
  assert.ok(done2.runs.every((r) => r.state === 'done'));
  // Exact 8 submits total: arm 4 resumed polling its persisted jobId without resubmitting, and arms 1-3 were never rerun!
  assert.deepEqual((await readFile(logFile2, 'utf8')).trim().split('\n'), expectedSeq2);
});

test('alpha.125: life resume resets stale decision clock so immediate tick does not fire decideByDefault, and pause/resume emit auditable lifecycle messages', async (t) => {
  const f = await fixture(t), o = await f.create({ auto: 'default', scheduleMode: 'unlimited' });
  await f.initialize(o, { groups: [{ id: 'control', label: 'Control', vars: {}, control: true }], seeds: [41] });
  const cats = [{ id: 'mgr-cat', name: '墨墨', model: 'm', handle: '@gemini' }];
  assert.equal((await f.http('POST', { op: 'manager', objective: o.id, v: 'mgr-cat', cats })).status, 200);
  await execute(f, o);

  const t0 = new Date(2026, 10, 25, 20, 0).getTime();
  t.mock.timers.enable({ apis: ['Date'], now: t0 });
  await report(f, o, 'keep', [{ k: 'exec-fix', title: 'fix', why: 'reason', kind: 'execution' }]);
  let exp = (await f.read()).experiments[o.id];
  assert.equal(exp.objective.state, 'pending');
  assert.equal(exp.rounds[0].asked, t0);

  // Pause by human UI -> auditable message recorded; duplicate pause is idempotent without spamming.
  const tPause = t0 + 2 * 60_000;
  t.mock.timers.setTime(tPause);
  assert.equal((await f.http('POST', { op: 'life', action: 'pause', objective: o.id })).status, 200);
  assert.equal((await f.http('POST', { op: 'life', action: 'pause', objective: o.id })).status, 200);
  exp = (await f.read()).experiments[o.id];
  const pauseMsgs = exp.messages.filter((m) => m.title === '你暂停了评估项');
  assert.equal(pauseMsgs.length, 1);
  assert.equal(pauseMsgs[0].at, tPause);

  // Resume 3 hours later via delegated manager -> round.asked refreshed to tResume + auditable message recorded.
  const tResume = t0 + 3 * 60 * 60_000;
  t.mock.timers.setTime(tResume);
  assert.equal((await f.tool('operate', { op: 'life', objectiveId: o.id, action: 'resume' }, 'mgr-cat', 'infra-thread')).ok, true);
  exp = (await f.read()).experiments[o.id];
  assert.equal(exp.objective.state, 'pending');
  assert.equal(exp.rounds[0].asked, tResume);
  const resumeMsgs = exp.messages.filter((m) => m.title === '墨墨（受托）恢复了评估项');
  assert.equal(resumeMsgs.length, 1);
  assert.equal(resumeMsgs[0].at, tResume);

  // Next 3-min tick right after resume must NOT fire decideByDefault!
  t.mock.timers.setTime(tResume + 3 * 60_000);
  await f.activation().actions['rsi.tick']();
  exp = (await f.read()).experiments[o.id];
  assert.equal(exp.objective.state, 'pending');
  assert.equal(exp.rounds[0].decision, null);
  assert.equal(exp.rounds.length, 1);

  // After a fresh DECISION_WAIT (>30m) post-resume, decideByDefault fires normally.
  t.mock.timers.setTime(tResume + 35 * 60_000);
  await f.activation().actions['rsi.tick']();
  t.mock.timers.reset();
  exp = (await f.read()).experiments[o.id];
  assert.equal(exp.rounds[0].decision?.pick, 'same');
  assert.equal(exp.rounds[0].decision?.by, 'RSI');
});

test('alpha.125: paused state freezes analysis timeout and unclaimed warnings, and resume resets analysis and versionRequest clocks', async (t) => {
  const f = await fixture(t), o = await f.create({ auto: 'default', scheduleMode: 'unlimited' });
  await f.initialize(o, { groups: [{ id: 'control', label: 'Control', vars: {}, control: true }], seeds: [51] });
  const cats = [{ id: 'ana-1', name: '甲', model: 'm1' }, { id: 'ana-2', name: '乙', model: 'm2' }];
  for (const c of cats) assert.equal((await f.http('POST', { op: 'analystAdd', objective: o.id, catId: c.id, cats })).status, 200);
  await execute(f, o);

  const t0 = new Date(2026, 10, 25, 12, 0).getTime();
  t.mock.timers.enable({ apis: ['Date'], now: t0 });
  await f.tool('task', {}, 'cat-b5ddoo9l', o.thread);
  assert.equal((await f.tool('conclude', { cycle: 1, verdict: 'tune', findings: 'needs analysis' }, 'cat-b5ddoo9l', o.thread)).ok, true);
  let exp = (await f.read()).experiments[o.id];
  assert.deepEqual(exp.rounds[0].analysis.waiting, ['ana-1', 'ana-2']);

  // Pause while analysts are still waiting; advance past both UNCLAIMED_WAIT and ANALYSIS_LIMIT.
  assert.equal((await f.http('POST', { op: 'life', action: 'pause', objective: o.id })).status, 200);
  t.mock.timers.setTime(t0 + 2 * 60 * 60_000);
  await f.activation().actions['rsi.tick']();
  exp = (await f.read()).experiments[o.id];
  assert.equal(exp.objective.state, 'paused');
  assert.deepEqual(exp.rounds[0].analysis.waiting, ['ana-1', 'ana-2']);
  assert.equal(exp.rounds[0].analysis.unclaimedNotified, undefined);
  assert.equal(exp.messages.some((m) => /仍未认领/.test(m.title)), false);

  // Resume resets analysis.since & analysis.askedAt so immediate tick neither closes analysis nor fires unclaimed warning.
  const tResume = t0 + 2 * 60 * 60_000;
  assert.equal((await f.http('POST', { op: 'life', action: 'resume', objective: o.id })).status, 200);
  exp = (await f.read()).experiments[o.id];
  assert.equal(exp.rounds[0].analysis.since, tResume);
  assert.equal(exp.rounds[0].analysis.askedAt, tResume);
  t.mock.timers.setTime(tResume + 2 * 60_000);
  await f.activation().actions['rsi.tick']();
  exp = (await f.read()).experiments[o.id];
  assert.deepEqual(exp.rounds[0].analysis.waiting, ['ana-1', 'ana-2']);
  assert.equal(exp.messages.some((m) => /仍未认领/.test(m.title)), false);

  // Also check versionRequest.since reset + paused repair freeze.
  t.mock.timers.setTime(tResume + 3 * 60_000);
  await f.tool('task', {}, 'ana-1', o.thread);
  assert.equal((await f.tool('propose', { cycle: 1, options: [{ k: 'd1', title: 'dir 1', why: 'w1' }] }, 'ana-1', o.thread)).ok, true);
  await f.tool('task', {}, 'ana-2', o.thread);
  assert.equal((await f.tool('propose', { cycle: 1, options: [{ k: 'd2', title: 'dir 2', why: 'w2' }] }, 'ana-2', o.thread)).ok, true);
  assert.equal((await f.http('POST', { op: 'expDecide', objective: o.id, n: 1, pick: 'direction', directionId: 'd1' }, { project: f.project })).status, 200);
  assert.equal((await f.http('POST', { op: 'life', action: 'pause', objective: o.id })).status, 200);
  const tLater = tResume + 2 * 60 * 60_000;
  t.mock.timers.setTime(tLater);
  await f.activation().actions['rsi.tick']();
  exp = (await f.read()).experiments[o.id];
  assert.equal(exp.versionRequest.stalledNotified, undefined);
  assert.equal((await f.http('POST', { op: 'life', action: 'resume', objective: o.id })).status, 200);
  exp = (await f.read()).experiments[o.id];
  assert.equal(exp.versionRequest.since, tLater);
  t.mock.timers.setTime(tLater + 2 * 60_000);
  await f.activation().actions['rsi.tick']();
  t.mock.timers.reset();
  exp = (await f.read()).experiments[o.id];
  assert.equal(exp.versionRequest.stalledNotified, undefined);
});

test('alpha.126: manual life:finish is owner-only, closes with stopReason, blocks while running, preserves done on late conclude, reopens cleanly to pending, and pause/resume audit uses Chinese state labels', async (t) => {
  const f = await fixture(t), o = await f.create({ auto: 'default', scheduleMode: 'unlimited' });
  await f.initialize(o, { groups: [{ id: 'control', label: 'Control', vars: {}, control: true }], seeds: [61] });
  const cats = [{ id: 'mgr-cat', name: '墨墨', model: 'm', handle: '@gemini' }];
  assert.equal((await f.http('POST', { op: 'manager', objective: o.id, v: 'mgr-cat', cats })).status, 200);
  await execute(f, o);
  await report(f, o, 'keep', [{ k: 'opt1', title: 'next', why: 'reason', kind: 'code', target: 'lr' }]);

  // Pause & resume audit messages use human-readable Chinese state labels instead of raw internal state keys.
  assert.equal((await f.http('POST', { op: 'life', action: 'pause', objective: o.id })).status, 200);
  let exp = (await f.read()).experiments[o.id];
  const pauseMsg = exp.messages.findLast((m) => m.title === '你暂停了评估项');
  assert.ok(pauseMsg && pauseMsg.body.includes('原状态：等待决定') && !pauseMsg.body.includes('pending'));
  assert.equal((await f.http('POST', { op: 'life', action: 'resume', objective: o.id })).status, 200);
  exp = (await f.read()).experiments[o.id];
  const resumeMsg = exp.messages.findLast((m) => m.title === '你恢复了评估项');
  assert.ok(resumeMsg && resumeMsg.body.includes('已恢复为 等待决定') && !resumeMsg.body.includes('pending'));

  // Clicking finish in UI without note opens dlg.rsiFinish dialog; empty note is rejected; delegated rsi_operate MUST NOT allow finish (owner-only).
  const openDlg = await f.http('POST', { op: 'life', action: 'finish', objective: o.id });
  assert.equal(openDlg.status, 200);
  assert.equal(openDlg.act, 'dialog');
  assert.equal(openDlg.args.kind, 'rsiFinish');
  assert.equal((await f.http('POST', { op: 'life', action: 'finish', objective: o.id, note: '   ' })).status, 400);
  assert.equal((await f.tool('operate', { op: 'life', objectiveId: o.id, action: 'finish', note: 'delegated should be rejected' }, 'mgr-cat', 'infra-thread')).status, 400);

  // Owner finishes from paused state with undecided cycle 1 conclusion -> sets done + stopReason, disables executor, surfaces in rsi_status & exp view.
  const reason = '毕业：交付 v47 实测与 af67757 收官包；账面当前版本仍是 v4';
  assert.equal((await f.http('POST', { op: 'life', action: 'pause', objective: o.id })).status, 200);
  assert.equal((await f.http('POST', { op: 'life', action: 'finish', objective: o.id, note: reason })).status, 200);
  exp = (await f.read()).experiments[o.id];
  assert.equal(exp.objective.state, 'done');
  assert.equal(exp.objective.resumeTo, undefined);
  assert.equal(exp.objective.stopReason.kind, 'manual');
  assert.equal(exp.objective.stopReason.text, reason);
  assert.equal(exp.objective.stopReason.cycle, 1);
  assert.equal(exp.objective.stopReason.by, '你');
  assert.equal(exp.executor.off, true);
  assert.ok(exp.messages.some((m) => m.title === '你结项了评估项' && m.body.includes(reason)));

  // Subsequent finish on done objective rejects cleanly.
  assert.equal((await f.http('POST', { op: 'life', action: 'finish', objective: o.id, note: 'again' })).status, 400);

  // Both brief and full rsi_status and Console exp view expose stopReason clearly.
  const briefSt = await f.tool('status', { objectiveId: o.id, scope: 'brief' }, 'mgr-cat', 'infra-thread');
  assert.equal(briefSt.objective.state, 'done');
  assert.equal(briefSt.objective.stopReason?.text, reason);
  const fullSt = await f.tool('status', { objectiveId: o.id, scope: 'full' }, 'mgr-cat', 'infra-thread');
  assert.equal(fullSt.objective.stopReason?.text, reason);
  const expView = await f.http('GET', undefined, { view: 'exp', project: f.project, pick: `obj:${o.id}` });
  assert.equal(expView.next.k, 'done');
  assert.equal(expView.next.v, `（${reason}）`);
  assert.equal(expView.stopReason?.text, reason);

  // P1-1: Re-opening via op:stop when cycle 1 report is undecided MUST restore 'pending' (not deadlocked 'running'), re-enable executor, and allow deciding cycle 1.
  assert.equal((await f.http('POST', { op: 'stop', objective: o.id, rounds: '10' })).status, 200);
  exp = (await f.read()).experiments[o.id];
  assert.equal(exp.objective.state, 'pending');
  assert.equal(exp.objective.stopReason, undefined);
  assert.equal(exp.executor.off, false);
  assert.equal((await f.http('POST', { op: 'expDecide', objective: o.id, n: 1, pick: 'same' })).status, 200);
  assert.equal((await f.read()).experiments[o.id].objective.state, 'running');

  // P1-2: Late conclude() after owner manually finishes while evaluating saves the report/evidence WITHOUT flipping state back to pending or waking analysts.
  const fEval = await fixture(t), oEval = await fEval.create({ auto: 'default', scheduleMode: 'unlimited' });
  await fEval.initialize(oEval, { groups: [{ id: 'control', label: 'Control', vars: {}, control: true }], seeds: [65] });
  const anaCats = [{ id: 'ana-1', name: '甲', model: 'm1' }];
  assert.equal((await fEval.http('POST', { op: 'analystAdd', objective: oEval.id, catId: 'ana-1', cats: anaCats })).status, 200);
  await execute(fEval, oEval);
  await fEval.tool('task', {}, 'cat-b5ddoo9l', oEval.thread);
  const lateReason = '评估进行中由主人提前结项';
  assert.equal((await fEval.http('POST', { op: 'life', action: 'finish', objective: oEval.id, note: lateReason })).status, 200);
  const sendsBeforeLate = fEval.sends.length;
  const lateConclude = await fEval.tool('conclude', { cycle: 1, verdict: 'tune', findings: 'valuable late evidence', options: [{ k: 'x', title: 'opt', why: 'why' }] }, 'cat-b5ddoo9l', oEval.thread);
  assert.equal(lateConclude.ok, true);
  const evalExp = (await fEval.read()).experiments[oEval.id];
  assert.equal(evalExp.rounds[0].state, 'done');
  assert.equal(evalExp.rounds[0].report.headline, 'valuable late evidence');
  assert.equal(evalExp.objective.state, 'done');
  assert.equal(evalExp.objective.stopReason?.text, lateReason);
  assert.equal(evalExp.executor.off, true);
  assert.equal(evalExp.rounds[0].analysis, undefined);
  assert.equal(fEval.sends.slice(sendsBeforeLate).some((s) => s.wake?.catId === 'ana-1'), false);

  // Attempting to finish while a cycle is actively running must be rejected with 409.
  const fRun = await fixture(t, { submit: 'node -e "setTimeout(() => {}, 10000)"' });
  const oRun = await fRun.create({ auto: 'default', scheduleMode: 'unlimited' });
  await fRun.initialize(oRun, { groups: [{ id: 'control', label: 'Control', vars: {}, control: true }], seeds: [71] });
  await fRun.http('POST', { op: 'runCycle', objective: oRun.id });
  await until(fRun.read, (s) => s.experiments[oRun.id].rounds[0]?.state === 'running', 'cycle running');
  assert.equal((await fRun.http('POST', { op: 'life', action: 'finish', objective: oRun.id, note: 'too early' })).status, 409);
  await fRun.activation().stop();
});

test('alpha.127: manual finish and automatic target stop both generate structured closeoutReport in state, thread, Console view, and rsi_status, and op:stop clears it', async (t) => {
  const f = await fixture(t), o = await f.create({ auto: 'default', scheduleMode: 'unlimited' });
  await f.initialize(o, { groups: [{ id: 'control', label: 'Control', vars: {}, control: true }], seeds: [81] });
  const cats = [{ id: 'mgr-cat', name: '墨墨', model: 'm', handle: '@gemini' }];
  assert.equal((await f.http('POST', { op: 'manager', objective: o.id, v: 'mgr-cat', cats })).status, 200);
  await execute(f, o);
  await f.tool('task', {}, 'cat-b5ddoo9l', o.thread);
  assert.equal((await f.tool('conclude', {
    cycle: 1,
    verdict: 'tune',
    disposition: 'advance',
    tag: '基线首测通过',
    findings: 'Cycle 1 baseline measured cleanly',
    options: [{ k: 'try-bsh', title: 'Try BSH', why: 'test layout', kind: 'code', target: 'attn' }],
  }, 'cat-b5ddoo9l', o.thread)).ok, true);
  assert.equal((await f.http('POST', { op: 'expDecide', objective: o.id, n: 1, pick: 'direction', directionId: 'try-bsh' })).status, 200);
  await f.tool('task', {}, 'codex', o.thread);
  assert.equal((await f.tool('version', { change: 'Switch attention to BSH', config: { bsh: true }, tier: 'explore', seeds: 1 }, 'codex', o.thread)).ok, true);
  await execute(f, o, 2);
  await f.tool('task', {}, 'cat-b5ddoo9l', o.thread);
  assert.equal((await f.tool('conclude', {
    cycle: 2,
    verdict: 'rollback',
    disposition: 'dead_end',
    tag: 'BSH 退化拦截',
    findings: 'BSH degraded throughput severely',
    options: [{ k: 'next', title: 'Keep baseline', why: 'safe', kind: 'code', target: 'attn', cites: [`${o.id}-cycle-1`] }],
  }, 'cat-b5ddoo9l', o.thread)).ok, true);

  // Manual finish generates detailed closeoutReport with overview, metrics table, milestones, dead-ends, and recent cycles.
  const reason = '阶段毕业：保留 v1 基线，淘汰 BSH 路线';
  assert.equal((await f.http('POST', { op: 'life', action: 'finish', objective: o.id, note: reason })).status, 200);
  let exp = (await f.read()).experiments[o.id];
  assert.ok(exp.closeoutReport && typeof exp.closeoutReport.markdown === 'string');
  assert.match(exp.closeoutReport.markdown, /### 1\. 结项概览/);
  assert.match(exp.closeoutReport.markdown, /阶段毕业：保留 v1 基线，淘汰 BSH 路线/);
  assert.match(exp.closeoutReport.markdown, /### 2\. 核心指标对照/);
  assert.match(exp.closeoutReport.markdown, /### 3\. 演进里程碑/);
  assert.match(exp.closeoutReport.markdown, /### 4\. 已验证淘汰路线与避坑清单/);
  assert.match(exp.closeoutReport.markdown, /BSH 退化拦截/);
  assert.match(exp.closeoutReport.markdown, /### 5\. 近期周期结论摘录/);
  assert.equal(exp.closeoutReport.stats.rounds, 2);
  assert.equal(exp.closeoutReport.stats.pruned, 1);

  // Thread message contains the detailed report, Console view and rsi_status expose it.
  const closeMsg = exp.messages.findLast((m) => m.title === '你结项了评估项');
  assert.ok(closeMsg && closeMsg.body.includes('### 1. 结项概览') && closeMsg.body.includes('BSH 退化拦截'));
  const expView = await f.http('GET', undefined, { view: 'exp', project: f.project, pick: `obj:${o.id}` });
  assert.equal(expView.closeoutReport?.reason, reason);
  assert.match(expView.closeoutReport?.markdown || '', /已验证淘汰路线与避坑清单/);
  const fullSt = await f.tool('status', { objectiveId: o.id, scope: 'full' }, 'mgr-cat', 'infra-thread');
  assert.equal(fullSt.closeoutReport?.reason, reason);
  const briefSt = await f.tool('status', { objectiveId: o.id, scope: 'brief' }, 'mgr-cat', 'infra-thread');
  assert.equal(briefSt.objective.hasCloseoutReport, true);

  // Reopening via op:stop clears closeoutReport cleanly.
  assert.equal((await f.http('POST', { op: 'stop', objective: o.id, rounds: '10' })).status, 200);
  exp = (await f.read()).experiments[o.id];
  assert.equal(exp.closeoutReport, undefined);
  const reopenedView = await f.http('GET', undefined, { view: 'exp', project: f.project, pick: `obj:${o.id}` });
  assert.equal(reopenedView.closeoutReport, null);

  // Automatic stopAfterConclusion (maxCycles) also generates closeoutReport automatically.
  const fAuto = await fixture(t), oAuto = await fAuto.create({ auto: 'default', scheduleMode: 'unlimited', rounds: '1' });
  await fAuto.initialize(oAuto, { groups: [{ id: 'control', label: 'Control', vars: {}, control: true }], seeds: [91] });
  await execute(fAuto, oAuto);
  await report(fAuto, oAuto, 'keep', [{ k: 'opt1', title: 'next', why: 'w' }]);
  const autoExp = (await fAuto.read()).experiments[oAuto.id];
  assert.equal(autoExp.objective.state, 'done');
  assert.ok(autoExp.closeoutReport && autoExp.closeoutReport.kind === 'maxCycles');
  assert.match(autoExp.closeoutReport.markdown, /达到周期上限自动结项/);
  assert.ok(autoExp.messages.some((m) => m.body.includes('### 1. 结项概览')));
});

test('alpha.129: expDecide while paused defers versionRequest until life:resume, supports re-deciding while deferred, recovers stranded legacy resumeTo:pending, and rejects done with 409', async (t) => {
  const f = await fixture(t), o = await f.create({ auto: 'none', scheduleMode: 'unlimited' });
  await f.initialize(o, { groups: [{ id: 'control', label: 'Control', vars: {}, control: true }], seeds: [701] });
  await execute(f, o);
  await f.tool('task', {}, 'cat-b5ddoo9l', o.thread);
  assert.equal((await f.tool('conclude', {
    cycle: 1,
    verdict: 'insufficient',
    findings: 'Need device executor',
    options: [
      { k: 'exec-fix', title: 'Direct execution fix', why: 'fix executor', kind: 'execution', target: 'exec' },
      { k: 'alt-fix', title: 'Alt direction', why: 'alt', kind: 'code', target: 'model' },
    ],
  }, 'cat-b5ddoo9l', o.thread)).ok, true);

  // Pause while pending decision, then decide while paused: decision is deferred (no premature versionRequest / wake).
  assert.equal((await f.http('POST', { op: 'life', action: 'pause', objective: o.id })).status, 200);
  assert.equal((await f.http('POST', { op: 'expDecide', objective: o.id, n: 1, pick: 'direction', directionId: 'alt-fix' })).status, 200);
  let exp = (await f.read()).experiments[o.id];
  assert.equal(exp.objective.state, 'paused');
  assert.equal(exp.objective.resumeTo, 'running');
  assert.equal(exp.rounds[0].decision.directionId, 'alt-fix');
  assert.equal(exp.rounds[0].decision.deferred, true);
  assert.equal(exp.versionRequest, undefined);

  // Can still re-decide while deferred & paused before resume.
  assert.equal((await f.http('POST', { op: 'expDecide', objective: o.id, n: 1, pick: 'direction', directionId: 'exec-fix' })).status, 200);
  exp = (await f.read()).experiments[o.id];
  assert.equal(exp.rounds[0].decision.directionId, 'exec-fix');
  assert.equal(exp.rounds[0].decision.deferred, true);

  // Resume clears deferred, enters running (not pending), and immediately dispatches versionRequest to iterate member.
  assert.equal((await f.http('POST', { op: 'life', action: 'resume', objective: o.id })).status, 200);
  exp = (await f.read()).experiments[o.id];
  assert.equal(exp.objective.state, 'running');
  assert.equal(exp.rounds[0].decision.deferred, undefined);
  assert.equal(exp.versionRequest?.cycle, 1);
  assert.equal(exp.versionRequest?.direct, true);
  assert.equal(exp.versionRequest?.decision?.directionId, 'exec-fix');
  assert.ok(f.sends.some((s) => s.wake?.catId === 'codex' && s.payload?.elements?.[0]?.payload?.text?.includes('Direct execution fix')));

  // Legacy stranded recovery (pre-alpha.129: paused with resumeTo='pending', round 1 decided without deferred flag, no versionRequest).
  const fLeg = await fixture(t), oLeg = await fLeg.create({ auto: 'none', scheduleMode: 'unlimited' });
  await fLeg.initialize(oLeg, { groups: [{ id: 'control', label: 'Control', vars: {}, control: true }], seeds: [702] });
  await execute(fLeg, oLeg);
  await fLeg.tool('task', {}, 'cat-b5ddoo9l', oLeg.thread);
  assert.equal((await fLeg.tool('conclude', {
    cycle: 1,
    verdict: 'insufficient',
    findings: 'Need legacy exec fix',
    options: [{ k: 'exec-fix', title: 'Legacy exec fix', why: 'fix', kind: 'execution', target: 'exec' }],
  }, 'cat-b5ddoo9l', oLeg.thread)).ok, true);
  assert.equal((await fLeg.http('POST', { op: 'life', action: 'pause', objective: oLeg.id })).status, 200);
  await retain(fLeg.storage, ownerKey('owner'), (st) => {
    const d = st.experiments[oLeg.id];
    d.objective.resumeTo = 'pending';
    d.rounds[0].decision = { pick: 'direction', directionId: 'exec-fix', note: 'legacy', by: '墨墨（受托）', at: Date.now() };
  });
  assert.equal((await fLeg.http('POST', { op: 'life', action: 'resume', objective: oLeg.id })).status, 200);
  const legExp = (await fLeg.read()).experiments[oLeg.id];
  assert.equal(legExp.objective.state, 'running');
  assert.equal(legExp.versionRequest?.cycle, 1);
  assert.equal(legExp.versionRequest?.direct, true);

  // Deciding a finished (done) objective must fail closed with 409 without mutating round.decision.
  const fDone = await fixture(t), oDone = await fDone.create({ auto: 'none', scheduleMode: 'unlimited' });
  await fDone.initialize(oDone, { groups: [{ id: 'control', label: 'Control', vars: {}, control: true }], seeds: [703] });
  await execute(fDone, oDone);
  await report(fDone, oDone, 'keep');
  assert.equal((await fDone.http('POST', { op: 'life', action: 'finish', objective: oDone.id, note: 'done' })).status, 200);
  const resDone = await fDone.http('POST', { op: 'expDecide', objective: oDone.id, n: 1, pick: 'direction', directionId: 'next' });
  assert.equal(resDone.status, 409);
  assert.equal((await fDone.read()).experiments[oDone.id].rounds[0].decision, null);
});

test('pollGraceWindowMs scales with long executor timeouts and retryable get/collect blips preserve jobId without premature cancel', async (t) => {
  // 1) Pure grace-window scaling: fast-fail for <60s, 60s floor for 60..240s, 25% of timeout for long runs, capped at 10m.
  assert.equal(pollGraceWindowMs(null), 0);
  assert.equal(pollGraceWindowMs(30), 0);
  assert.equal(pollGraceWindowMs(60), 60_000);
  assert.equal(pollGraceWindowMs(240), 60_000);
  assert.equal(pollGraceWindowMs(1800), 450_000);
  assert.equal(pollGraceWindowMs(2100), 525_000);
  assert.equal(pollGraceWindowMs(3600), 600_000);

  // 2) Retryable get pollLost on attempt 1 must NOT call cancel even when cancel is registered; attempt 2 resumes same jobId and succeeds.
  const f1 = await fixture(t), o1 = await f1.create();
  Object.assign(f1.commands, {
    submit: `node -e "const fs=require('fs');fs.appendFileSync('submits','1\\n');console.log('job-ssh-blip');"`,
    get: `node -e "const fs=require('fs'),p=process.argv[1]+'/gcount';const n=(fs.existsSync(p)?Number(fs.readFileSync(p,'utf8')):0)+1;fs.writeFileSync(p,String(n));if(n<=4){console.log(JSON.stringify({reason:'ssh banner timeout',retryable:true}));process.exit(1);}fs.writeFileSync(process.argv[1]+'/metrics.json',JSON.stringify({metrics:{score:88}}));console.log(JSON.stringify({state:'done',exitCode:0}));" {run}`,
    cancel: 'echo {job} >> cancels',
    collect: '{run}/metrics.json',
    poll: 1,
  });
  await f1.initialize(o1, { groups: [{ id: 'control', label: 'Control', vars: {}, control: true }], seeds: [710] });
  const r1 = await execute(f1, o1);
  assert.equal(r1.runs[0].state, 'done');
  assert.equal(r1.runs[0].retries, 1);
  assert.equal(r1.runs[0].metrics.score, 88);
  assert.equal((await readFile(join(f1.project, 'submits'), 'utf8')).trim().split('\n').length, 1);
  assert.equal(await access(join(f1.project, 'cancels')).then(() => true, () => false), false);

  // 3) Retryable get pollLost that persists through attempt 2 (final) still calls cancel once to avoid leaking the remote job.
  const f2 = await fixture(t), o2 = await f2.create();
  Object.assign(f2.commands, {
    submit: `node -e "const fs=require('fs');fs.appendFileSync('submits','1\\n');console.log('job-ssh-dead');"`,
    get: `node -e "console.log(JSON.stringify({reason:'ssh permanently unreachable',retryable:true}));process.exit(1);"`,
    cancel: 'echo {job} >> cancels',
    collect: '{run}/metrics.json',
    poll: 1,
  });
  await f2.initialize(o2, { groups: [{ id: 'control', label: 'Control', vars: {}, control: true }], seeds: [711] });
  await f2.http('POST', { op: 'runCycle', objective: o2.id });
  const r2 = (await until(f2.read, (s) => s.experiments[o2.id].rounds.at(-1)?.runs?.[0]?.state === 'failed', 'final retryable poll failure', 15000)).experiments[o2.id].rounds.at(-1);
  assert.equal(r2.runs[0].state, 'failed');
  assert.equal(r2.runs[0].retries, 1);
  assert.equal(r2.runs[0].jobId, undefined);
  assert.equal((await readFile(join(f2.project, 'submits'), 'utf8')).trim().split('\n').length, 1);
  assert.equal((await readFile(join(f2.project, 'cancels'), 'utf8')).trim().split('\n').length, 1);

  // 4) Retryable collect failure after remote job finished preserves jobId, retries collect without re-submitting or cancelling, and succeeds.
  const f3 = await fixture(t), o3 = await f3.create();
  Object.assign(f3.commands, {
    submit: `node -e "const fs=require('fs');fs.appendFileSync('submits','1\\n');console.log('job-collect-blip');"`,
    get: `node -e "console.log(JSON.stringify({state:'done',exitCode:0}));"`,
    cancel: 'echo {job} >> cancels',
    collect: `node -e "const fs=require('fs'),p=process.argv[1]+'/ccount';const n=(fs.existsSync(p)?Number(fs.readFileSync(p,'utf8')):0)+1;fs.writeFileSync(p,String(n));if(n===1){console.log(JSON.stringify({reason:'scp transient timeout',retryable:true}));process.exit(1);}console.log(JSON.stringify({metrics:{score:91}}));" {run}`,
    poll: 1,
  });
  await f3.initialize(o3, { groups: [{ id: 'control', label: 'Control', vars: {}, control: true }], seeds: [712] });
  const r3 = await execute(f3, o3);
  assert.equal(r3.runs[0].state, 'done');
  assert.equal(r3.runs[0].retries, 1);
  assert.equal(r3.runs[0].metrics.score, 91);
  assert.equal(r3.runs[0].jobId, undefined);
  assert.equal((await readFile(join(f3.project, 'submits'), 'utf8')).trim().split('\n').length, 1);
  assert.equal(await access(join(f3.project, 'cancels')).then(() => true, () => false), false);
});

test('alpha.131: rsi_operate cycleVars injects one-shot per-cycle config.json overrides, shares across arms, strips on next cycle, and fails closed on reserved keys', async (t) => {
  const f = await fixture(t), o = await f.create({ auto: 'none', scheduleMode: 'unlimited' });
  // Designate cat-drby1x4c as delegated manager so rsi_operate is authorized.
  await retain(f.storage, ownerKey('owner'), (st) => {
    st.experiments[o.id].policy.manager = { catId: 'cat-drby1x4c', name: '墨墨', handle: '@gemini' };
  });
  const seen = join(f.project, 'seen-configs.jsonl');
  Object.assign(f.commands, {
    submit: `node -e "const fs=require('fs');const cfg=JSON.parse(fs.readFileSync(process.argv[1],'utf8'));fs.appendFileSync(process.argv[3],JSON.stringify(cfg)+'\\n');fs.writeFileSync(process.argv[2]+'/metrics.json',JSON.stringify({score:50}));" {config} {run} ${quote(seen)}`,
    collect: '{run}/metrics.json',
  });
  await f.initialize(o, {
    groups: [{ id: 'control', label: '当前版本对照', vars: { execution_mode: 'multicard-cpu', cards: [0, 1, 4, 5], instances_per_card: 1, routing: 'static' }, control: true }],
    seeds: [801],
  });
  // Pause before binding cycleVars (mirrors real paused C3 workflow).
  assert.equal((await f.tool('operate', { op: 'life', objectiveId: o.id, action: 'pause' }, 'cat-drby1x4c', o.thread)).ok, true);

  // Fail-closed checks: reserved Host keys and non-object inputs must be rejected.
  const badReserved = await f.tool('operate', { op: 'cycleVars', objectiveId: o.id, vars: { seed: 999, cards: [2, 3] } }, 'cat-drby1x4c', o.thread);
  assert.equal(badReserved.status, 400);
  assert.match(badReserved.error, /Host-managed keys: seed/);
  const badTier = await f.tool('operate', { op: 'cycleVars', objectiveId: o.id, vars: { tier: 'confirm' } }, 'cat-drby1x4c', o.thread);
  assert.equal(badTier.status, 400);
  const badNonObj = await f.tool('operate', { op: 'cycleVars', objectiveId: o.id, vars: 'oops' }, 'cat-drby1x4c', o.thread);
  assert.equal(badNonObj.status, 400);

  // Bind single-cycle device lease vars while paused; verify visibility in rsi_status(full), then clear and re-bind.
  const set1 = await f.tool('operate', { op: 'cycleVars', objectiveId: o.id, vars: { execution_mode: 'multicard-device', cards: [2, 3, 4, 5], claim_ref: 'issue#6-c1' } }, 'cat-drby1x4c', o.thread);
  assert.equal(set1.ok, true);
  assert.deepEqual(set1.cycleVars.cards, [2, 3, 4, 5]);
  const stWithVars = await f.tool('status', { objectiveId: o.id, scope: 'full' }, 'cat-drby1x4c', o.thread);
  assert.equal(stWithVars.upcoming.cycleVars.execution_mode, 'multicard-device');
  assert.equal((await f.tool('operate', { op: 'cycleVars', objectiveId: o.id, vars: null }, 'cat-drby1x4c', o.thread)).cycleVars, null);
  assert.equal((await f.tool('status', { objectiveId: o.id, scope: 'full' }, 'cat-drby1x4c', o.thread)).upcoming.cycleVars, undefined);

  // Re-bind final C1 lease vars, resume, and run Cycle 1.
  const lease1 = {
    execution_mode: 'multicard-device',
    cards: [2, 3, 4, 5],
    claim_owner: 'codex',
    claim_ref: 'https://example/issues/6#c1',
    starts_at: '2026-11-26T15:00:00Z',
    ends_at: '2026-11-26T15:40:00Z',
    run_key: `${o.id}/1/control-s801`,
  };
  assert.equal((await f.tool('operate', { op: 'cycleVars', objectiveId: o.id, vars: lease1 }, 'cat-drby1x4c', o.thread)).ok, true);
  assert.equal((await f.tool('operate', { op: 'life', objectiveId: o.id, action: 'resume' }, 'cat-drby1x4c', o.thread)).ok, true);
  const r1 = await execute(f, o);
  assert.equal(r1.plan.cycleVars.claim_ref, lease1.claim_ref);
  // One-shot consumption: d.upcoming.cycleVars must be cleared once Cycle 1 started.
  assert.equal((await f.read()).experiments[o.id].upcoming.cycleVars, undefined);
  const cfgs1 = (await readFile(seen, 'utf8')).trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(cfgs1.length, 1);
  assert.equal(cfgs1[0].execution_mode, 'multicard-device');
  assert.deepEqual(cfgs1[0].cards, [2, 3, 4, 5]);
  assert.equal(cfgs1[0].instances_per_card, 1);
  assert.equal(cfgs1[0].claim_ref, lease1.claim_ref);
  assert.equal(cfgs1[0].seed, 801);

  // Conclude Cycle 1 and register a new candidate version v2 (instances_per_card: 2) for two-arm Cycle 2.
  await report(f, o, 'insufficient');
  assert.equal((await f.read()).experiments[o.id].upcoming.cycleVars, undefined);
  await decide(f, o, 'direction');
  await f.tool('task', {}, 'codex', o.thread);
  assert.equal((await f.tool('version', { change: '4c2i candidate', config: { instances_per_card: 2, routing: 'static' }, seeds: 1 }, 'codex', o.thread)).ok, true);
  // Bind fresh Cycle 2 shared lease vars (without overwriting instances_per_card) — both arms must receive it while keeping their own instances_per_card.
  const lease2 = { execution_mode: 'multicard-device', cards: [0, 1, 6, 7], claim_ref: 'https://example/issues/6#c2' };
  assert.equal((await f.tool('operate', { op: 'cycleVars', objectiveId: o.id, vars: lease2 }, 'cat-drby1x4c', o.thread)).ok, true);
  const r2 = await execute(f, o);
  assert.equal(r2.plan.cycleVars.claim_ref, lease2.claim_ref);
  assert.equal((await f.read()).experiments[o.id].upcoming.cycleVars, undefined);
  const cfgsAll = (await readFile(seen, 'utf8')).trim().split('\n').map((l) => JSON.parse(l));
  const c2Cfgs = cfgsAll.slice(1);
  assert.equal(c2Cfgs.length, 2);
  assert.deepEqual(c2Cfgs.map((c) => c.instances_per_card), [1, 2]);
  assert.deepEqual(c2Cfgs.map((c) => c.cards), [[0, 1, 6, 7], [0, 1, 6, 7]]);
  assert.deepEqual(c2Cfgs.map((c) => c.claim_ref), [lease2.claim_ref, lease2.claim_ref]);

  // Running Cycle 3 with no fresh cycleVars must NOT inherit Cycle 2's lease.
  await report(f, o, 'insufficient');
  await decide(f, o, 'same');
  const r3 = await execute(f, o);
  assert.equal(r3.plan.cycleVars, undefined);
  const c3Cfgs = (await readFile(seen, 'utf8')).trim().split('\n').map((l) => JSON.parse(l)).slice(3);
  assert.equal(c3Cfgs.every((c) => c.claim_ref === undefined), true);

  // Setting cycleVars on a finished objective fails closed with 409.
  await report(f, o, 'keep');
  assert.equal((await f.http('POST', { op: 'life', action: 'finish', objective: o.id, note: 'done' })).status, 200);
  const doneRes = await f.tool('operate', { op: 'cycleVars', objectiveId: o.id, vars: { cards: [0, 1] } }, 'cat-drby1x4c', o.thread);
  assert.equal(doneRes.status, 409);
});

test('alpha.132: multi-arm cycleVars rejects treatment-key conflicts at both cycleVars and runCycle while allowing shared bench overrides', async (t) => {
  const f = await fixture(t), o = await f.create({ auto: 'none', scheduleMode: 'unlimited' });
  await retain(f.storage, ownerKey('owner'), (st) => {
    st.experiments[o.id].policy.manager = { catId: 'cat-drby1x4c', name: '墨墨', handle: '@gemini' };
  });
  await f.initialize(o, {
    groups: [{ id: 'control', label: '当前版本对照', vars: { execution_mode: 'multicard-cpu', cards: [0, 1, 4, 5], instances_per_card: 1, routing: 'static' }, control: true }],
    seeds: [820],
  });
  await execute(f, o);
  await report(f, o, 'insufficient');
  await decide(f, o, 'direction');
  await f.tool('task', {}, 'codex', o.thread);
  // Candidate v2 differs from control on instances_per_card (2 vs 1) and introduces use_queue_routing (true vs absent); routing is equal ('static').
  assert.equal((await f.tool('version', { change: '4c2i + queue flag', config: { instances_per_card: 2, routing: 'static', use_queue_routing: true }, seeds: 1 }, 'codex', o.thread)).ok, true);

  // 1) Overriding differing treatment keys (instances_per_card, use_queue_routing) must fail closed at rsi_operate(cycleVars).
  const bad1 = await f.tool('operate', { op: 'cycleVars', objectiveId: o.id, vars: { execution_mode: 'multicard-device', instances_per_card: 1, use_queue_routing: false } }, 'cat-drby1x4c', o.thread);
  assert.equal(bad1.status, 400);
  assert.match(bad1.error, /instances_per_card/);
  assert.match(bad1.error, /use_queue_routing/);
  assert.equal((await f.read()).experiments[o.id].upcoming.cycleVars, undefined);

  // 2) Shared bench keys (legacy control-only execution_mode/cards, equal routing:'static', new claim_ref) are allowed.
  const okShared = await f.tool('operate', { op: 'cycleVars', objectiveId: o.id, vars: { execution_mode: 'multicard-device', cards: [2, 3, 4, 5], routing: 'static', claim_ref: 'issue#6-c4' } }, 'cat-drby1x4c', o.thread);
  assert.equal(okShared.ok, true);

  // 3) Authoritative runCycle gate must ALSO reject if conflicting cycleVars is present on upcoming.
  await retain(f.storage, ownerKey('owner'), (st) => {
    st.experiments[o.id].upcoming.cycleVars = { instances_per_card: 1 };
  });
  const blockedRun = await f.tool('operate', { op: 'runCycle', objectiveId: o.id }, 'cat-drby1x4c', o.thread);
  assert.match(blockedRun.error || '', /instances_per_card/);
  // State must remain unchanged (still round 1) and cycleVars not silently consumed on failed runCycle.
  const stAfter = (await f.read()).experiments[o.id];
  assert.equal(stAfter.rounds.length, 1);
  assert.deepEqual(stAfter.upcoming.cycleVars, { instances_per_card: 1 });
});

test('alpha.136: pendingDecisionCycle wakes policy.manager without rsi_task prompt, promote adopts candidate directly, and requireCycleVars gates auto-start without pause', async (t) => {
  const f = await fixture(t), o = await f.create({ auto: 'none', scheduleMode: 'unlimited' });
  await retain(f.storage, ownerKey('owner'), (st) => {
    st.experiments[o.id].policy.manager = { catId: 'cat-drby1x4c', name: '墨墨', handle: '@gemini' };
  });
  let roundScore = 50;
  Object.assign(f.commands, {
    submit: `node -e "const fs=require('fs');const cfg=JSON.parse(fs.readFileSync(process.argv[1],'utf8'));const s=cfg.boost?80:50;fs.writeFileSync(process.argv[2]+'/metrics.json',JSON.stringify({score:s}));" {config} {run}`,
    collect: '{run}/metrics.json',
  });
  await f.initialize(o, {
    groups: [
      { id: 'control', label: '当前版本对照', vars: { boost: 0 }, control: true },
      { id: 'cand', label: '候选改进', vars: { boost: 1 } },
    ],
    seeds: [901, 902],
  });

  // 1) Enable requireCycleVars via rsi_operate; verify status surfaces awaitingCycleVars and blocks tick() & runCycle without pausing.
  const gateOn = await f.tool('operate', { op: 'requireCycleVars', objectiveId: o.id, enabled: true }, 'cat-drby1x4c', o.thread);
  assert.equal(gateOn.ok, true);
  assert.equal(gateOn.requireCycleVars, true);
  const stGated = await f.tool('status', { objectiveId: o.id, scope: 'full' }, 'cat-drby1x4c', o.thread);
  assert.equal(stGated.policy.requireCycleVars, true);
  assert.equal(stGated.active.awaitingCycleVars, true);
  // Start objective (running), verify tick() does NOT auto-start a cycle while cycleVars is unbound, and manual runCycle fails closed.
  assert.equal((await f.tool('operate', { op: 'life', objectiveId: o.id, action: 'start' }, 'cat-drby1x4c', o.thread)).ok, true);
  await f.activation().actions['rsi.tick']();
  assert.equal((await f.read()).experiments[o.id].rounds.length, 0);
  const blockedNoVars = await f.tool('operate', { op: 'runCycle', objectiveId: o.id }, 'cat-drby1x4c', o.thread);
  assert.match(blockedNoVars.error || '', /cycleVars/);

  // 2) Bind cycleVars -> awaitingCycleVars turns false -> Cycle 1 runs and wins candidate.
  assert.equal((await f.tool('operate', { op: 'cycleVars', objectiveId: o.id, vars: { lease_id: 'npu-1' } }, 'cat-drby1x4c', o.thread)).ok, true);
  const stReady = await f.tool('status', { objectiveId: o.id, scope: 'brief' }, 'cat-drby1x4c', o.thread);
  assert.equal(stReady.active.awaitingCycleVars, false);
  const sendsBeforeConclude = f.sends.length;
  const r1 = await execute(f, o);
  assert.equal(r1.state, 'evaluating');
  const blockedWhileEval = await f.tool('operate', { op: 'promote', objectiveId: o.id, version: 'v2' }, 'cat-drby1x4c', o.thread);
  assert.match(blockedWhileEval.error || '', /评估中/);
  // Evaluator concludes with candidate winning -> conclusionCard must wake policy.manager without misleading AGENT_HOW (rsi_task) boilerplate.
  const evalTask = await f.tool('task', {}, 'cat-b5ddoo9l', o.thread);
  assert.equal(evalTask.evaluate?.cycle, 1);
  const conc = await f.tool('conclude', {
    cycle: 1,
    verdict: 'keep',
    findings: 'cand beat control by +30 on both seeds',
    options: [{ k: 'next', title: 'Next phase', why: 'Proceed after promotion', kind: 'code', target: 'router' }],
  }, 'cat-b5ddoo9l', o.thread);
  assert.equal(conc.ok, true);
  assert.equal(conc.confirmation?.status, 'candidate');
  const managerDecisionWake = f.sends.slice(sendsBeforeConclude).find(
    (s) => s.wake?.catId === 'cat-drby1x4c' && s.payload.elements[0].payload.text.includes('第 1 周期结论已就绪'),
  );
  assert.ok(managerDecisionWake, 'conclusionCard must wake policy.manager when pending decision');
  assert.equal(managerDecisionWake.payload.elements[0].payload.text.includes('rsi_task'), false, 'manager decision wake must not inject rsi_task AGENT_HOW');

  // 3) Simulate accidental deferred same decision while paused, then promote candidate directly via rsi_operate.
  assert.equal((await f.tool('operate', { op: 'life', objectiveId: o.id, action: 'pause' }, 'cat-drby1x4c', o.thread)).ok, true);
  assert.equal((await f.tool('operate', { op: 'expDecide', objectiveId: o.id, n: 1, pick: 'same' }, 'cat-drby1x4c', o.thread)).ok, true);
  const promoted = await f.tool('operate', { op: 'promote', objectiveId: o.id, note: 'Phase 1 E3 verified' }, 'cat-drby1x4c', o.thread);
  assert.equal(promoted.ok, true);
  assert.equal(promoted.previous, 'v1');
  assert.equal(promoted.currentVersion, 'v2');
  assert.equal(promoted.status, 'confirmed');
  const expAfterPromote = (await f.read()).experiments[o.id];
  assert.equal(expAfterPromote.objective.currentVersion, 'v2');
  assert.equal(expAfterPromote.candidate, undefined);
  // Deferred same confirmation decision must have been cleared so resuming goes cleanly to pending without firing a redundant cycle.
  assert.equal(expAfterPromote.rounds[0].decision, undefined);
  assert.equal(expAfterPromote.objective.resumeTo, 'pending');
  // Resuming stays pending (waiting for next direction) and does NOT trigger decideByDefault even after DECISION_WAIT because requireCycleVars is enabled.
  assert.equal((await f.tool('operate', { op: 'life', objectiveId: o.id, action: 'resume' }, 'cat-drby1x4c', o.thread)).ok, true);
  await retain(f.storage, ownerKey('owner'), (st) => {
    st.experiments[o.id].rounds[0].asked = Date.now() - 60 * 60_000;
  });
  await f.activation().actions['rsi.tick']();
  assert.equal((await f.read()).experiments[o.id].rounds[0].decision, undefined);

  // 4) Adopt a code direction -> iterate submits rsi_version -> requireCycleVars holds auto-start and wakes policy.manager with action=cycleVars.
  assert.equal((await f.tool('operate', { op: 'expDecide', objectiveId: o.id, n: 1, pick: 'direction', directionId: 'next' }, 'cat-drby1x4c', o.thread)).ok, true);
  const blockedWhileVersion = await f.tool('operate', { op: 'promote', objectiveId: o.id, version: 'v1' }, 'cat-drby1x4c', o.thread);
  assert.match(blockedWhileVersion.error || '', /出版本中/);
  const vTask = await f.tool('task', {}, 'codex', o.thread);
  assert.equal(vTask.version?.cycle, 1);
  const sendsBeforeVersion = f.sends.length;
  const reg = await f.tool('version', { change: 'Phase 2 router', config: { boost: 1 }, cycleVars: { lease_id: 'untrusted' }, upcoming: { cycleVars: { lease_id: 'untrusted' } } }, 'codex', o.thread);
  assert.equal(reg.ok, true);
  assert.equal((await f.read()).experiments[o.id].upcoming.cycleVars, undefined);
  const varsWake = f.sends.slice(sendsBeforeVersion).find(
    (s) => s.wake?.catId === 'cat-drby1x4c' && s.payload.elements[0].payload.text.includes('待绑定本轮参数'),
  );
  assert.ok(varsWake, 'rsi_version must wake policy.manager when requireCycleVars is enabled');
  assert.equal(varsWake.payload.elements[0].payload.text.includes('rsi_task'), false);
  // Objective stays running (not paused!), yet tick() MUST NOT launch Cycle 2 until cycleVars is bound.
  await f.activation().actions['rsi.tick']();
  const stHeld = await f.tool('status', { objectiveId: o.id, scope: 'brief' }, 'cat-drby1x4c', o.thread);
  assert.equal(stHeld.objective.state, 'running');
  assert.equal(stHeld.active.runningCycle, null);
  assert.equal(stHeld.active.awaitingCycleVars, true);
});

test('alpha.136 regression: preparation plans cannot bind cycleVars through step 5 or 7', async (t) => {
  for (const section of ['design', 'baseline']) await t.test(section, async (t) => {
    const f = await fixture(t), o = await f.create();
    await retain(f.storage, ownerKey('owner'), (st) => {
      st.experiments[o.id].policy.manager = { catId: 'cat-drby1x4c', name: '墨墨', handle: '@gemini' };
    });
    assert.equal((await f.tool('operate', { op: 'requireCycleVars', objectiveId: o.id, enabled: true }, 'cat-drby1x4c', o.thread)).ok, true);
    const cleanPlan = { groups: [{ id: 'control', label: 'Control', vars: {}, control: true }], seeds: [951] };
    const submittedPlan = { ...cleanPlan, cycleVars: { lease_id: 'placeholder-from-preparer' } };
    await f.initialize(o, section === 'design' ? submittedPlan : cleanPlan,
      { window: '不限制', ...(section === 'baseline' ? { baselinePlan: submittedPlan } : {}) });
    assert.equal((await f.read()).experiments[o.id].upcoming.cycleVars, undefined);
    assert.equal((await f.tool('operate', { op: 'cycleVars', objectiveId: o.id, vars: submittedPlan.cycleVars }, 'codex', o.thread)).status, 403);
    assert.equal((await f.tool('operate', { op: 'life', objectiveId: o.id, action: 'start' }, 'cat-drby1x4c', o.thread)).ok, true);
    await f.activation().actions['rsi.tick']();
    assert.equal((await f.read()).experiments[o.id].rounds.length, 0);
    const held = await f.tool('status', { objectiveId: o.id, scope: 'brief' }, 'cat-drby1x4c', o.thread);
    assert.equal(held.active.awaitingCycleVars, true);
    const blocked = await f.tool('operate', { op: 'runCycle', objectiveId: o.id }, 'cat-drby1x4c', o.thread);
    assert.match(blocked.error, /cycleVars/);
    assert.equal((await f.read()).experiments[o.id].rounds.length, 0);
    assert.equal((await f.tool('operate', { op: 'cycleVars', objectiveId: o.id, vars: { lease_id: 'manager-approved' } }, 'cat-drby1x4c', o.thread)).ok, true);
    await f.activation().actions['rsi.tick']();
    const started = (await f.read()).experiments[o.id].rounds[0];
    assert.equal(started.scheduled, true);
    assert.deepEqual(started.plan.cycleVars, { lease_id: 'manager-approved' });
  });
});

test('alpha.136 upgrade: enabling the gate invalidates legacy pending bindings but repeated enable preserves fresh authorization', async (t) => {
  const f = await fixture(t), o = await f.create();
  await f.initialize(o, { groups: [{ id: 'control', label: 'Control', vars: {}, control: true }], seeds: [971] }, { window: '不限制' });
  await retain(f.storage, ownerKey('owner'), (st) => {
    const d = st.experiments[o.id];
    d.policy.manager = { catId: 'cat-drby1x4c', name: '墨墨', handle: '@gemini' };
    // alpha.135 persisted the complete preparer submission, including this untrusted field.
    d.upcoming.cycleVars = { lease_id: 'legacy-preparer-placeholder' };
  });
  const operate = (input) => f.tool('operate', { objectiveId: o.id, ...input }, 'cat-drby1x4c', o.thread);
  assert.equal((await operate({ op: 'requireCycleVars', enabled: true })).ok, true);
  assert.equal((await f.read()).experiments[o.id].upcoming.cycleVars, undefined);
  assert.equal((await operate({ op: 'life', action: 'start' })).ok, true);
  await f.activation().actions['rsi.tick']();
  assert.equal((await f.read()).experiments[o.id].rounds.length, 0);
  assert.equal((await f.tool('status', { objectiveId: o.id, scope: 'brief' }, 'cat-drby1x4c', o.thread)).active.awaitingCycleVars, true);
  assert.match((await operate({ op: 'runCycle' })).error, /cycleVars/);
  const fresh = { lease_id: 'manager-approved-after-enable' };
  assert.equal((await operate({ op: 'cycleVars', vars: fresh })).ok, true);
  assert.equal((await operate({ op: 'requireCycleVars', enabled: true })).ok, true);
  assert.deepEqual((await f.read()).experiments[o.id].upcoming.cycleVars, fresh);
  assert.equal((await operate({ op: 'requireCycleVars', enabled: false })).ok, true);
  assert.equal((await operate({ op: 'requireCycleVars', enabled: true })).ok, true);
  assert.equal((await f.read()).experiments[o.id].upcoming.cycleVars, undefined);
  assert.equal((await operate({ op: 'cycleVars', vars: fresh })).ok, true);
  await f.activation().actions['rsi.tick']();
  assert.deepEqual((await f.read()).experiments[o.id].rounds[0].plan.cycleVars, fresh);
});

test('alpha.136 upgrade: enabling the gate preserves the running snapshot and interrupted-cycle recovery', async (t) => {
  const f = await fixture(t), o = await f.create();
  f.commands.submit = `node -e "const fs=require('fs');const cfg=JSON.parse(fs.readFileSync(process.argv[1],'utf8'));fs.writeFileSync(process.argv[2]+'/seen.json',JSON.stringify(cfg));if(!fs.existsSync('resume-ok'))setTimeout(()=>{},30000);else fs.writeFileSync(process.argv[2]+'/metrics.json',JSON.stringify({score:80}));" {config} {run}`;
  await f.initialize(o, { groups: [{ id: 'control', label: 'Control', vars: {}, control: true }], seeds: [972] }, { window: '不限制' });
  const snapshot = { lease_id: 'already-running-lease' };
  assert.equal((await f.http('POST', { op: 'cycleVars', objective: o.id, vars: snapshot })).ok, true);
  assert.equal((await f.http('POST', { op: 'runCycle', objective: o.id })).ok, true);
  const running = (await until(f.read, (s) => s.experiments[o.id].rounds[0]?.runs[0]?.state === 'running')).experiments[o.id].rounds[0];
  const seen = join(running.runs[0].directory, 'seen.json');
  await until(() => access(seen).then(() => true, () => false), Boolean, 'executor started');
  await retain(f.storage, ownerKey('owner'), (st) => { st.experiments[o.id].upcoming.cycleVars = { lease_id: 'legacy-pending' }; });
  assert.equal((await f.http('POST', { op: 'requireCycleVars', objective: o.id, enabled: true })).ok, true);
  const gated = (await f.read()).experiments[o.id];
  assert.equal(gated.upcoming.cycleVars, undefined);
  assert.deepEqual(gated.rounds[0].plan, running.plan);
  await f.activation().stop();
  await writeFile(join(f.project, 'resume-ok'), '1');
  f.start();
  await f.http('GET', undefined, { view: 'exp', project: f.project, pick: `obj:${o.id}` });
  assert.equal((await f.read()).experiments[o.id].rounds[0].state, 'interrupted');
  await f.activation().actions['rsi.tick']();
  const resumed = (await until(f.read, (s) => s.experiments[o.id].rounds[0].state === 'evaluating')).experiments[o.id];
  assert.equal(resumed.rounds.length, 1);
  assert.equal(resumed.rounds[0].autoResumed, true);
  assert.deepEqual(resumed.rounds[0].plan.cycleVars, snapshot);
  assert.equal(JSON.parse(await readFile(seen, 'utf8')).lease_id, snapshot.lease_id);
  assert.equal(resumed.rounds[0].runs[0].metrics.score, 80);
});

test('alpha.136 regression: promote rejects unvalidated non-candidates and permits confirmed rollback', async (t) => {
  const f = await fixture(t), o = await f.create();
  await f.initialize(o);
  await retain(f.storage, ownerKey('owner'), (st) => {
    const d = st.experiments[o.id];
    d.policy.manager = { catId: 'cat-drby1x4c', name: '墨墨', handle: '@gemini' };
    for (const [i, status] of ['proposed', 'rejected', 'candidate', undefined, 'confirmed'].entries()) {
      d.versions.push({ ...d.versions[0], id: `v${i + 2}`, current: false, status, vars: { knob: i } });
    }
  });
  const before = (await f.read()).experiments[o.id];
  for (const version of ['v2', 'v3', 'v4', 'v5']) {
    const result = await f.tool('operate', { op: 'promote', objectiveId: o.id, version }, 'cat-drby1x4c', o.thread);
    assert.equal(result.status, 409, JSON.stringify(result));
    assert.deepEqual((await f.read()).experiments[o.id], before);
  }
  const rollback = await f.http('POST', { op: 'promote', objective: o.id, version: 'v6' });
  assert.equal(rollback.ok, true, JSON.stringify(rollback));
  const after = (await f.read()).experiments[o.id];
  assert.equal(after.objective.currentVersion, 'v6');
  assert.deepEqual(after.upcoming.groups.find((g) => g.control).vars, { knob: 4 });
});

test('alpha.136 regression: promoting a different-version candidate preserves its measured overrides', async (t) => {
  const f = await fixture(t), o = await f.create();
  f.commands.submit = `node -e "const fs=require('fs');const cfg=JSON.parse(fs.readFileSync(process.argv[1],'utf8'));fs.writeFileSync(process.argv[2]+'/metrics.json',JSON.stringify({score:cfg.knob?80:50}));" {config} {run}`;
  await f.initialize(o, { groups: [
    { id: 'control', label: 'Control', vars: { knob: 0 }, control: true },
    { id: 'change', label: 'Measured candidate', version: 'v2', vars: { knob: 1 } },
  ], seeds: [961, 962] });
  await retain(f.storage, ownerKey('owner'), (st) => {
    const d = st.experiments[o.id];
    d.versions.push({ ...d.versions[0], id: 'v2', parent: 'v1', current: false, status: 'proposed', vars: { knob: 0 } });
  });
  await execute(f, o);
  const result = await report(f, o, 'keep');
  assert.equal(result.confirmation.status, 'candidate');
  const candidate = (await f.read()).experiments[o.id].candidate;
  assert.equal(candidate.version, 'v2');
  assert.deepEqual(candidate.vars, { knob: 1 });
  const promoted = await f.http('POST', { op: 'promote', objective: o.id, version: 'v2' });
  assert.equal(promoted.ok, true, JSON.stringify(promoted));
  const after = (await f.read()).experiments[o.id];
  assert.deepEqual(after.versions.find((v) => v.id === 'v2').vars, { knob: 1 });
  assert.deepEqual(after.upcoming.groups.find((g) => g.control).vars, { knob: 1 });
  assert.equal(after.candidate, undefined);
  assert.equal((await f.http('POST', { op: 'expDecide', objective: o.id, n: 1, pick: 'same' })).status, 200);
  const next = await execute(f, o);
  assert.deepEqual(next.plan.groups.find((g) => g.control).vars, { knob: 1 });
  assert.ok(next.runs.filter((r) => r.group === 'control').every((r) => r.metrics.score === 80));
});

test('alpha.136: remoteEnded retryable collect transport errors retry up to 3 times preserving jobId before failing', async (t) => {
  // 1) Two consecutive transient SSH 255 collect errors followed by success on attempt 3 (retries === 2): single submit, zero cancels.
  const f = await fixture(t), o = await f.create();
  Object.assign(f.commands, {
    submit: `node -e "const fs=require('fs');fs.appendFileSync('submits','1\\n');console.log('job-collect-3x');"`,
    get: `node -e "console.log(JSON.stringify({state:'done',exitCode:0}));"`,
    cancel: 'echo {job} >> cancels',
    collect: `node -e "const fs=require('fs'),p=process.argv[1]+'/ccount';const n=(fs.existsSync(p)?Number(fs.readFileSync(p,'utf8')):0)+1;fs.writeFileSync(p,String(n));if(n<=2){console.log(JSON.stringify({reason:'Ascend transport exited 255',retryable:true}));process.exit(1);}console.log(JSON.stringify({metrics:{score:95}}));" {run}`,
    poll: 1,
  });
  await f.initialize(o, { groups: [{ id: 'control', label: 'Control', vars: {}, control: true }], seeds: [921] });
  const r = await execute(f, o);
  assert.equal(r.runs[0].state, 'done');
  assert.equal(r.runs[0].retries, 2);
  assert.equal(r.runs[0].metrics.score, 95);
  assert.equal(r.runs[0].jobId, undefined);
  assert.equal((await readFile(join(f.project, 'submits'), 'utf8')).trim().split('\n').length, 1);
  assert.equal(await access(join(f.project, 'cancels')).then(() => true, () => false), false);

  // 2) Four consecutive retryable collect failures exhaust the 3-retry budget and fail cleanly with accurate count.
  const f2 = await fixture(t), o2 = await f2.create();
  Object.assign(f2.commands, {
    submit: `node -e "const fs=require('fs');fs.appendFileSync('submits','1\\n');console.log('job-collect-dead');"`,
    get: `node -e "console.log(JSON.stringify({state:'done',exitCode:0}));"`,
    cancel: 'echo {job} >> cancels',
    collect: `node -e "console.log(JSON.stringify({reason:'Ascend transport exited 255',retryable:true}));process.exit(1);"`,
    poll: 1,
  });
  await f2.initialize(o2, { groups: [{ id: 'control', label: 'Control', vars: {}, control: true }], seeds: [922] });
  await f2.http('POST', { op: 'runCycle', objective: o2.id });
  const r2 = (await until(f2.read, (s) => s.experiments[o2.id].rounds.at(-1)?.runs?.[0]?.state === 'failed', 'collect 3 retries exhausted', 15000)).experiments[o2.id].rounds.at(-1);
  assert.equal(r2.runs[0].state, 'failed');
  assert.equal(r2.runs[0].retries, 3);
  assert.equal((await readFile(join(f2.project, 'submits'), 'utf8')).trim().split('\n').length, 1);
  assert.ok(f2.sends.some((s) => s.payload.elements[0].payload.text.includes('运行失败（已重试 3 次）')));
});

test('alpha.137: abort cancels the remote job and queued runs, preserves completed evidence, and survives restart', async (t) => {
  const f = await fixture(t), o = await f.create();
  Object.assign(f.commands, {
    submit: `node -e "require('fs').appendFileSync('submits',process.argv[1]+'\\n');console.log('job-'+process.argv[1]);" {seed}`,
    get: `node -e "console.log(JSON.stringify({state:process.argv[1]==='job-1'?'done':'running'}));" {job}`,
    collect: `node -e "console.log(JSON.stringify({score:80}));"`, cancel: 'echo {job} >> cancels', poll: 30,
  });
  await f.initialize(o, { groups: [{ id: 'control', label: 'Control', vars: {}, control: true }], seeds: [1, 2, 3] }, { window: '不限制' });
  await retain(f.storage, ownerKey('owner'), (s) => { s.experiments[o.id].policy.manager = { catId: 'cat-drby1x4c', name: '墨墨' }; });
  assert.equal((await f.http('POST', { op: 'runCycle', objective: o.id })).ok, true);
  const before = (await until(f.read, (s) => s.experiments[o.id].rounds[0]?.runs[1]?.jobId === 'job-2')).experiments[o.id].rounds[0];
  assert.equal(before.runs[0].state, 'done');
  assert.equal((await f.tool('operate', { op: 'abortCycle', objectiveId: o.id, reason: 'manual' }, 'codex', o.thread)).status, 403);
  assert.equal((await f.http('POST', { op: 'abortCycle', objective: o.id, reason: 'invalid' })).status, 400);
  assert.equal((await f.http('POST', { op: 'abortCycle', objective: o.id, reason: 'manual', note: 'x'.repeat(241) })).status, 400);
  const started = Date.now();
  assert.equal((await f.tool('operate', { op: 'abortCycle', objectiveId: o.id, reason: 'budget', note: 'Enough evidence' }, 'cat-drby1x4c', o.thread)).ok, true);
  const done = (await until(f.read, (s) => s.experiments[o.id].rounds[0].state === 'evaluating')).experiments[o.id];
  assert.ok(Date.now() - started < 5000, 'abort interrupts the 30-second poll');
  assert.deepEqual(done.rounds[0].runs[0], before.runs[0]);
  assert.deepEqual(done.rounds[0].runs.map((r) => r.state), ['done', 'cancelled', 'cancelled']);
  assert.equal(done.rounds[0].runs[1].cancelResult.status, 'cancelled');
  assert.equal(done.rounds[0].runs[1].jobId, undefined);
  assert.equal(done.rounds[0].aborted.reason, 'budget');
  assert.equal(done.rounds[0].aborted.note, 'Enough evidence');
  assert.equal(done.objective.state, 'paused');
  assert.equal((await readFile(join(f.project, 'cancels'), 'utf8')).trim(), 'job-2');
  assert.equal((await readFile(join(f.project, 'submits'), 'utf8')).trim(), '1\n2');
  const view = await f.http('GET', undefined, { view: 'exp', project: f.project, pick: `obj:${o.id}` });
  assert.equal(view.lastAbort.reason, 'budget');
  assert.equal(view.progress.canAbortCycle, false);
  await report(f, o, 'keep');
  assert.equal((await f.read()).experiments[o.id].candidate, undefined);
  await f.activation().stop(); f.start(); await f.activation().actions['rsi.tick']();
  const restored = (await f.read()).experiments[o.id];
  assert.equal(restored.objective.state, 'paused'); assert.equal(restored.rounds.length, 1);
  assert.ok(restored.rounds[0].runs.every((r) => r.retries === 0));
  assert.equal((await f.http('POST', { op: 'abortCycle', objective: o.id, reason: 'manual' })).status, 409);
  assert.equal((await readFile(join(f.project, 'submits'), 'utf8')).trim(), '1\n2');
});

test('alpha.137: failed abort cleanup remains visible, and abort without valid evidence never wakes evaluation', async (t) => {
  for (const reason of ['manual', 'env']) await t.test(reason, async (t) => {
    const f = await fixture(t), o = await f.create();
    Object.assign(f.commands, { submit: 'echo job-abort', get: 'echo \'{"state":"running"}\'', cancel: 'echo cancel-failed; exit 7', poll: 30 });
    await f.initialize(o, { groups: [{ id: 'control', label: 'Control', vars: {}, control: true }], seeds: [1, 2] });
    assert.equal((await f.http('POST', { op: 'runCycle', objective: o.id })).ok, true);
    await until(f.read, (s) => s.experiments[o.id].rounds[0]?.runs[0]?.jobId === 'job-abort');
    assert.equal((await f.http('POST', { op: 'abortCycle', objective: o.id, reason })).ok, true);
    const d = (await until(f.read, (s) => s.experiments[o.id].rounds[0].state === 'aborted')).experiments[o.id];
    assert.equal(d.rounds[0].runs[0].cancelResult.status, 'failed'); assert.equal(d.rounds[0].runs[0].cancelResult.code, 7);
    assert.equal(d.rounds[0].runs[0].jobId, 'job-abort'); assert.equal(d.rounds[0].runs[0].retries, 0);
    assert.ok(d.rounds[0].runs.every((r) => r.state === 'cancelled'));
    assert.equal(f.sends.filter((s) => s.wake && textOf(s).includes('周期跑完')).length, 0);
    await f.activation().actions['rsi.tick'](); assert.equal((await f.read()).experiments[o.id].rounds.length, 1);
  });
});

test('alpha.137: pure progress gives commands, views and status the same readiness and blockers', async (t) => {
  const { progress, progressView } = await import('../dist/progress.js');
  const { runCycle } = await import('../dist/cycles.js');
  const { statusAction } = await import('../dist/tools.js');
  const { viewModel } = await import('../dist/views.js');
  const f = await fixture(t), o = await f.create();
  await f.initialize(o, { groups: [{ id: 'control', label: 'Control', vars: {}, control: true }], seeds: [1] }, { window: '不限制' });
  const original = await f.read();
  const cases = [
    ['ready', () => {}, true, false],
    ['running', (d) => { d.objective.state = 'running'; }, true, true],
    ['paused', (d) => { d.objective.state = 'paused'; }, false, false],
    ['terminal', (d) => { d.objective.state = 'done'; }, false, false],
    ['executor', (d) => { d.executor.state = 'failed'; }, false, false],
    ['prepStale', (d) => { d.steps.design.stale = true; }, false, false],
    ['version', (d) => { d.versionRequest = { cycle: 1, title: 'new', since: Date.now() }; }, false, false],
    ['cycleVars', (d) => { d.policy.requireCycleVars = true; }, false, false],
    ['explicitPlan', (d) => { d.upcoming.requiresExplicitPlan = true; }, false, false],
    ['groupVersion', (d) => { d.upcoming.groups.push({ id: 'change', label: 'Change', vars: {}, version: 'missing' }); }, false, false],
    ['reservedSeeds', (d) => { d.upcoming.tier = 'explore'; d.upcoming.reservedSeeds = [1]; }, false, false],
    ['window', (d) => { d.objective.state = 'running'; d.policy.schedule = { policies: [{ id: 'past', kind: 'fixed', dateFrom: '2000-01-01' }] }; }, true, false],
  ];
  for (const [code, mutate, manual, scheduled] of cases) {
    const state = clone(original), d = state.experiments[o.id]; mutate(d);
    const before = clone(state), now = Date.now(), result = progress(d, now), projected = progressView(d, now);
    assert.equal(result.canRunCycle, manual, code); assert.equal(result.canSchedule, scheduled, code);
    if (!manual || code === 'window') assert.ok(result.blockers.some((b) => b.code === code), code);
    assert.deepEqual(state, before, 'projection must not mutate source state');
    const status = statusAction(state, { objectiveId: o.id, scope: 'brief' }, { catId: 'codex', threadId: o.thread });
    const view = viewModel(state, 'exp', { project: f.project, pick: `obj:${o.id}` });
    assert.deepEqual(view.progress, projected, code); assert.deepEqual(status.active.blockers, projected.blockers, code);
    assert.equal(view.prep.ready.canTriggerNow, manual, code);
    const command = runCycle(state, d, now);
    assert.equal(!!command.ok, manual, `${code}: ${JSON.stringify(command)}`);
    if (!manual) assert.deepEqual(command.blockers, projected.blockers, code);
  }
  await retain(f.storage, ownerKey('owner'), (s) => { const d = s.experiments[o.id]; d.objective.state = 'running'; d.executor.state = 'failed'; });
  await f.activation().actions['rsi.tick'](); assert.equal((await f.read()).experiments[o.id].rounds.length, 0);
  await retain(f.storage, ownerKey('owner'), (s) => { s.experiments[o.id].executor.state = 'passed'; });
  await f.activation().actions['rsi.tick'](); assert.equal((await f.read()).experiments[o.id].rounds[0].scheduled, true);
});

test('alpha.137: restart settles persisted abort intent using the frozen cancel command and never evaluates env evidence', async (t) => {
  const { act } = await import('../dist/actions.js');
  const f = await fixture(t), o = await f.create();
  await f.initialize(o, { groups: [{ id: 'control', label: 'Control', vars: {}, control: true }], seeds: [1] });
  const completed = await execute(f, o);
  await f.activation().stop();
  await retain(f.storage, ownerKey('owner'), (state) => {
    const d = state.experiments[o.id], r = d.rounds[0];
    r.state = 'running'; delete r.evalAskedAt;
    r.runs.push({ id: 'pending-remote', state: 'running', group: 'control', seed: 2, retries: 0, jobId: 'persisted-job',
      execution: { cwd: f.project, cancel: 'echo {job} >> recovered-cancels', values: { job: 'persisted-job' }, submitted: true } });
    r.runs.push({ id: 'pending-queue', state: 'queued', group: 'control', seed: 3, retries: 0 });
    // Simulate the crash boundary: intent committed, no worker has handled it yet.
    assert.equal(act(state, { op: 'abortCycle', objective: o.id, reason: 'env', note: 'Device lost' }, {}, Date.now(), 'owner').ok, true);
    d.executor.commands.cancel = 'exit 99'; // Mutable executor is not the command that launched this job.
  });
  f.sends.length = 0;
  f.start(); await f.activation().actions['rsi.tick']();
  const d = (await until(f.read, (s) => s.experiments[o.id].rounds[0].state === 'aborted')).experiments[o.id];
  assert.deepEqual(d.rounds[0].runs[0], completed.runs[0]);
  assert.equal(d.rounds[0].runs[1].cancelResult.status, 'cancelled');
  assert.equal(d.rounds[0].runs[2].state, 'cancelled');
  assert.equal((await readFile(join(f.project, 'recovered-cancels'), 'utf8')).trim(), 'persisted-job');
  assert.equal(d.rounds[0].evalAskedAt, undefined);
  assert.equal(f.sends.filter((s) => s.wake).length, 0);
  assert.equal(d.objective.state, 'paused'); assert.equal(d.rounds.length, 1);
});

test('alpha.137: abort kills a synchronous process and does not retry or start its queued sibling', async (t) => {
  const f = await fixture(t), o = await f.create();
  f.commands.cancel = 'echo cleaned >> local-cancel; rm -rf active-run';
  await f.initialize(o, { groups: [{ id: 'control', label: 'Control', vars: { slow: true }, control: true }], seeds: [1, 2] });
  await f.http('POST', { op: 'runCycle', objective: o.id });
  await until(async () => readFile(join(f.project, 'starts'), 'utf8').catch(() => ''), (s) => !!s);
  const runDir = (await readFile(join(f.project, 'starts'), 'utf8')).trim();
  const pid = Number(await readFile(join(runDir, 'pid'), 'utf8'));
  assert.equal((await f.http('POST', { op: 'abortCycle', objective: o.id, reason: 'eliminated' })).ok, true);
  const d = (await until(f.read, (s) => s.experiments[o.id].rounds[0].state === 'aborted')).experiments[o.id];
  await until(async () => { try { process.kill(pid, 0); return false; } catch (e) { return e.code === 'ESRCH'; } }, Boolean, 'synchronous process killed');
  assert.deepEqual(d.rounds[0].runs.map((r) => r.state), ['cancelled', 'cancelled']);
  assert.ok(d.rounds[0].runs.every((r) => r.retries === 0));
  assert.equal((await readFile(join(f.project, 'starts'), 'utf8')).trim(), runDir);
  assert.equal((await readFile(join(f.project, 'local-cancel'), 'utf8')).trim(), 'cleaned');
});

test('alpha.137 review: real preparation projects actionable stale/interrupted/confirmation/working states into Console and status', async (t) => {
  const { progressView } = await import('../dist/progress.js');
  const { viewModel } = await import('../dist/views.js');
  const { statusAction } = await import('../dist/tools.js');
  const f = await fixture(t), o = await f.create(); await f.initialize(o);
  const base = await f.read();
  const cases = [
    ['prepStale', 'stale', 'initRedo', (d) => { d.steps.design.stale = true; }],
    ['prepInterrupted', 'cancelled', 'initRetry', (d) => { d.exec.design = { id: 'cut', state: 'cancelled', by: 'codex', base: {} }; }],
    ['prepConfirm', 'prep', 'prepConfirm', (d) => { d.prep.find((p) => p.neededFrom === 'human').state = 'submitted'; }],
    ['prepWorking', 'init', 'wait', (d) => { d.exec.design = { id: 'work', state: 'started', by: 'codex', base: {} }; }],
  ];
  for (const [code, next, op, mutate] of cases) {
    const state = clone(base), d = state.experiments[o.id]; d.objective.state = 'preparing'; mutate(d);
    const p = progressView(d, Date.now());
    assert.equal(p.phase, code); assert.equal(p.nextAction.op, op); assert.equal(p.canRunCycle, false);
    const view = viewModel(state, 'exp', { project: f.project, pick: `obj:${o.id}` });
    assert.equal(view.next.k, next, code);
    assert.deepEqual(view.progress.blockers, p.blockers);
    assert.deepEqual(statusAction(state, { objectiveId: o.id }, { catId: 'codex', threadId: o.thread }).active.nextAction, p.nextAction);
    if (next === 'stale') {
      assert.equal(view.next.count, 1);
      const { act } = await import('../dist/actions.js');
      assert.equal(act(state, { op: 'initRedo', objective: o.id }, {}, Date.now()).ok, true);
      assert.equal(state.experiments[o.id].exec.design.state, 'started');
      assert.equal(progressView(state.experiments[o.id], Date.now()).phase, 'prepWorking');
    }
    if (next === 'cancelled') { assert.equal(view.next.n, 5); assert.equal(p.nextAction.section, 'design'); }
    if (next === 'prep') assert.equal(view.next.count, 1);
  }
});

test('alpha.137 review: abort during async submit waits for its job acknowledgement then cancels exactly that job', async (t) => {
  const f = await fixture(t), o = await f.create();
  Object.assign(f.commands, {
    submit: `node -e "require('fs').writeFileSync('remote-started','yes');setTimeout(()=>console.log('late-job'),1500)"`,
    get: 'echo polled >> polls; echo \'{"state":"running"}\'', cancel: 'echo {job} >> cancels', poll: 30, timeout: 5,
  });
  await f.initialize(o, { groups: [{ id: 'control', label: 'Control', vars: {}, control: true }], seeds: [1, 2] });
  await f.http('POST', { op: 'runCycle', objective: o.id });
  await until(async () => access(join(f.project, 'remote-started')).then(() => true, () => false), Boolean);
  assert.equal((await f.http('POST', { op: 'abortCycle', objective: o.id, reason: 'manual' })).ok, true);
  const d = (await until(f.read, (s) => s.experiments[o.id].rounds[0].state === 'aborted')).experiments[o.id];
  assert.equal(d.rounds[0].runs[0].cancelResult.status, 'cancelled');
  assert.equal((await readFile(join(f.project, 'cancels'), 'utf8')).trim(), 'late-job');
  assert.equal(await access(join(f.project, 'polls')).then(() => true, () => false), false);
  assert.ok(d.rounds[0].runs.every((r) => r.state === 'cancelled' && r.retries === 0));
});

test('alpha.137 review: experimental failures remain abort evidence and old abort notices disappear after explicit continuation', async (t) => {
  const { act } = await import('../dist/actions.js');
  const { settleAbort } = await import('../dist/cycles.js');
  const { viewModel } = await import('../dist/views.js');
  const f = await fixture(t), o = await f.create(); await f.initialize(o);
  await f.activation().stop();
  const state = await f.read(), d = state.experiments[o.id];
  assert.equal(act(state, { op: 'runCycle', objective: o.id }, {}, Date.now()).ok, true);
  const r = d.rounds[0];
  Object.assign(r.runs[0], { state: 'done', evidence: true, error: { kind: 'real', step: 'submit', raw: 'candidate crashed' }, end: Date.now() });
  act(state, { op: 'abortCycle', objective: o.id, reason: 'eliminated' }, {}, Date.now());
  settleAbort(state, d, r, Date.now());
  assert.equal(r.state, 'evaluating');
  const getView = () => viewModel(state, 'exp', { project: f.project, pick: `obj:${o.id}` });
  assert.equal(getView().lastAbort.reason, 'eliminated');
  r.state = 'aborted'; d.objective.state = 'ready';
  assert.equal(act(state, { op: 'runCycle', objective: o.id }, {}, Date.now()).ok, true);
  assert.equal(getView().lastAbort, null);
  d.objective.state = 'paused'; assert.equal(getView().lastAbort.cycle, 1);
});

test('alpha.137 review: async acknowledgement drain respects the registered submit timeout and never retries', async (t) => {
  const f = await fixture(t), o = await f.create();
  Object.assign(f.commands, {
    submit: `node -e "require('fs').writeFileSync('remote-started','yes');setTimeout(()=>console.log('too-late-job'),30000)"`,
    get: 'echo \'{"state":"running"}\'', cancel: 'echo {job} >> cancels', timeout: 1,
  });
  await f.initialize(o, { groups: [{ id: 'control', label: 'Control', vars: {}, control: true }], seeds: [1, 2] });
  await f.http('POST', { op: 'runCycle', objective: o.id });
  await until(async () => access(join(f.project, 'remote-started')).then(() => true, () => false), Boolean);
  const start = Date.now(); await f.http('POST', { op: 'abortCycle', objective: o.id, reason: 'manual' });
  const d = (await until(f.read, (s) => s.experiments[o.id].rounds[0].state === 'aborted')).experiments[o.id];
  assert.ok(Date.now() - start < 5000);
  assert.equal(d.rounds[0].runs[0].cancelResult.status, 'unconfirmed');
  assert.ok(d.rounds[0].runs.every((r) => r.state === 'cancelled' && r.retries === 0));
});

test('alpha.137 queued redo: upstream work and an already queued downstream step show init/wait, while unrequested stale work still shows redo', async (t) => {
  const { viewModel } = await import('../dist/views.js');
  const { progressView } = await import('../dist/progress.js');
  const f = await fixture(t), o = await f.create(); await f.initialize(o);
  const state = await f.read(), d = state.experiments[o.id]; d.objective.state = 'preparing';
  d.steps.rules.stale = true; d.steps.rules.redo = true;
  d.exec.rules = { state: 'started', by: 'cat-b5ddoo9l', base: {} };
  d.steps.design.stale = true; d.steps.design.redo = true;
  let view = viewModel(state, 'exp', { project: f.project, pick: `obj:${o.id}` });
  assert.equal(view.next.k, 'init'); assert.equal(view.progress.nextAction.op, 'wait');
  assert.equal(view.next.by[0].i, 4); assert.equal(view.next.by[0].who, '小狸');
  assert.equal(view.progress.blockers.some((b) => b.code === 'prepStale'), false);
  assert.deepEqual(view.progress, progressView(d, Date.now()));
  delete d.exec.rules; d.steps.rules.stale = false;
  d.steps.design.redo = false;
  view = viewModel(state, 'exp', { project: f.project, pick: `obj:${o.id}` });
  assert.equal(view.next.k, 'stale'); assert.equal(view.next.count, 1);
  assert.equal(view.progress.nextAction.op, 'initRedo');
});


test('P1 hypotheses persist across restart, owner/manager edit safely, and direction versions inherit provenance', async (t) => {
  const f = await fixture(t), o = await f.create({ repair: '0' });
  await f.initialize(o, { groups: [{ id: 'control', label: 'Control', vars: {}, control: true }], seeds: [11] });
  const made = await f.http('POST', { op: 'hypothesis', objective: o.id, title: 'Can batching improve throughput?', note: 'Manual origin' });
  assert.equal(made.ok, true, JSON.stringify(made));
  assert.equal((await f.tool('operate', { op: 'hypothesis', title: 'Unauthorized' }, 'codex', o.thread)).status, 403);
  assert.equal((await f.http('POST', { op: 'manager', objective: o.id, v: 'mgr', cats: [{ id: 'mgr', name: 'Manager' }] })).status, 200);
  assert.equal((await f.tool('operate', { op: 'hypothesis', objectiveId: o.id, hypothesisId: made.hypothesisId, archived: true }, 'mgr', 'infra')).ok, true);
  await execute(f,o);
  await f.tool('task', {}, 'cat-b5ddoo9l', o.thread);
  assert.equal((await f.tool('conclude', {cycle:1,verdict:'keep',findings:'Measured baseline',options:[{k:'batch',title:'Batch requests?',why:'Reduce overhead',kind:'code',target:'queue'},{k:'collect',title:'Fix collector',why:'Maintenance',kind:'execution',target:'collector'}]}, 'cat-b5ddoo9l', o.thread)).ok,true);
  let d=(await f.read()).experiments[o.id];
  assert.equal(d.hypotheses.length,2); const h=d.hypotheses.find(h=>h.source.kind==='direction');
  assert.deepEqual(h.source,{kind:'direction',cycle:1,directionId:'batch',member:'cat-b5ddoo9l'});
  assert.equal((await f.tool('operate',{op:'expDecide',objectiveId:o.id,n:1,pick:'direction',directionId:'batch'},'mgr','infra')).ok,true);
  await f.tool('task',{},'codex',o.thread,'p1-version');
  assert.equal((await f.tool('version',{change:'Batching',config:{delta:1},tier:'explore',seeds:1},'codex',o.thread,'p1-version')).ok,true);
  d=(await f.read()).experiments[o.id];assert.equal(d.versions.at(-1).hypothesisId,h.id);assert.deepEqual(d.upcoming.hypothesisIds,[h.id]);
  await f.activation().stop(); await f.start();
  d=(await f.read()).experiments[o.id];assert.equal(d.hypotheses.length,2);assert.equal(d.hypotheses[0].archived,true);
  const status=await f.tool('status',{objectiveId:o.id},'mgr','infra');assert.equal(status.hypotheses.length,2);assert.equal(status.versions.at(-1).hypothesisId,h.id);
  const {viewModel}=await import('../dist/views.js');const vm=viewModel(await f.read(),'exp',{project:f.project,pick:`obj:${o.id}`});
  assert.equal(vm.hypotheses.length,2);assert.equal(vm.hypothesisVersions[0].hypothesisId,null);assert.deepEqual(vm.hypothesisCycles[0].hypothesisIds,[]);
});

test('P1 specification snapshots custom tier and blocks higher tiers across status, manual and scheduler projections', async(t)=>{
  const f=await fixture(t),o=await f.create({repair:'0'});
  const specification={tiers:[{id:'screen',label:'Screen',requireControl:false,seedPolicy:'fixed',requireCycleVars:false,resourceVars:['cards','lease']},{id:'full',label:'Full',requireControl:true,seedPolicy:'fresh',requireCycleVars:true,resourceVars:['cards','lease'],promoteFrom:'screen',promotion:{verdicts:['keep'],minCycles:1}}],scenarios:['mixed']};
  const made=await f.http('POST',{op:'hypothesis',objective:o.id,title:'Same configuration passes screening'});
  const plan={tier:'screen',scenario:'mixed',hypothesisIds:[made.hypothesisId],skipControl:true,groups:[{id:'change',label:'Treatment',vars:{delta:1}}],seeds:[21]};
  await f.initialize(o,plan,{specification});await execute(f,o);
  let d=(await f.read()).experiments[o.id];assert.equal(d.rounds[0].tier,'screen');assert.equal(d.rounds[0].scenario,'mixed');assert.deepEqual(d.rounds[0].hypothesisIds,[made.hypothesisId]);assert.equal(d.rounds[0].plan.tierRule.adoption,false);assert.equal(d.rounds[0].runs.length,1);
  await f.tool('task',{},'cat-b5ddoo9l',o.thread);
  assert.equal((await f.tool('conclude',{cycle:1,verdict:'keep',findings:'Screen passes',options:[{k:'next',title:'Next',why:'Confirm',kind:'variable',target:'delta'}]},'cat-b5ddoo9l',o.thread)).ok,true);
  const {progress}=await import('../dist/progress.js');const {runCycle}=await import('../dist/cycles.js');const {viewModel}=await import('../dist/views.js');
  // Isolated persisted-state copy: the same candidate enters full validation without creating a different version.
  const state=await f.read();d=state.experiments[o.id];d.rounds[0].decision={pick:'same'};d.objective.state='running';d.upcoming={...plan,tier:'full',cycleVars:{cards:8}};
  assert.equal(progress(d,Date.now()).canRunCycle,true);
  const frozen=structuredClone(d.rounds[0].plan.tierRule);d.policy.tiers[0].label='Edited later';assert.deepEqual(d.rounds[0].plan.tierRule,frozen);
  d.rounds[0].runs[0].error={kind:'env'};
  const p=progress(d,Date.now());assert.equal(p.canRunCycle,false);assert.equal(p.canSchedule,false);assert.ok(p.blockers.some(b=>b.code==='tierEvidence'));
  assert.ok(runCycle(state,d,Date.now()).error);assert.equal(viewModel(state,'exp',{project:f.project,pick:`obj:${o.id}`}).progress.canRunCycle,false);
  // Remove fields to replay an old objective; readers must not write speculative associations.
  delete d.policy.tiers;delete d.policy.scenarios;delete d.hypotheses;delete d.upcoming.hypothesisIds;delete d.upcoming.scenario;delete d.upcoming.tier;
  delete d.rounds[0].hypothesisIds;delete d.rounds[0].tier;delete d.rounds[0].scenario;
  const before=structuredClone(state);const legacy=viewModel(state,'exp',{project:f.project,pick:`obj:${o.id}`});assert.equal(legacy.hypothesisCycles[0].tier,null);assert.deepEqual(legacy.hypothesisCycles[0].hypothesisIds,[]);assert.deepEqual(state,before);
});

test('P1 same-version screening advances through real preparation/binding to adoption-tier candidate and explicit promotion', async(t)=>{
  const f=await fixture(t),o=await f.create({repair:'0'});
  const specification={tiers:[{id:'screen',label:'Screen',requireControl:false,seedPolicy:'fixed',requireCycleVars:false,resourceVars:['cards','lease']},{id:'full',label:'Full',requireControl:true,seedPolicy:'fresh',requireCycleVars:true,resourceVars:['cards','lease'],promoteFrom:'screen'}],scenarios:['mixed']};
  const made=await f.http('POST',{op:'hypothesis',objective:o.id,title:'Delta improves score'});
  const plan={tier:'screen',scenario:'mixed',hypothesisIds:[made.hypothesisId],skipControl:true,groups:[{id:'change',label:'Treatment',vars:{delta:1}}],seeds:[31]};
  await f.initialize(o,plan,{specification});await execute(f,o);await f.tool('task',{},'cat-b5ddoo9l',o.thread);
  assert.equal((await f.tool('conclude',{cycle:1,verdict:'keep',findings:'Screen passed',options:[{k:'more',title:'Test more',why:'Confirm evidence',kind:'discriminate',target:'score'}]},'cat-b5ddoo9l',o.thread)).ok,true);
  let d=(await f.read()).experiments[o.id];assert.equal(d.candidate,undefined);assert.deepEqual(d.upcoming.seeds,[31]);
  assert.equal((await f.http('POST',{op:'expDecide',objective:o.id,n:1,pick:'same'})).status,200);
  d=(await f.read()).experiments[o.id];assert.deepEqual(d.upcoming.groups[0].vars,{delta:1});assert.deepEqual(d.upcoming.seeds,[31]);
  assert.equal((await f.http('POST',{op:'initStepRefresh',objective:o.id,k:'design'})).status,200);
  await f.prepare(o,{...plan,tier:'full',skipControl:false},{specification});
  assert.equal((await f.tool('status',{objectiveId:o.id},'codex',o.thread)).active.awaitingCycleVars,true);
  assert.equal((await f.http('POST',{op:'cycleVars',objective:o.id,vars:{cards:8}})).status,200);
  await execute(f,o);await f.tool('task',{},'cat-b5ddoo9l',o.thread);
  const concluded=await f.tool('conclude',{cycle:2,verdict:'keep',findings:'Full candidate beats the control',options:[{k:'more',title:'More',why:'Continue',kind:'variable',target:'delta',cites:[`${o.id}-cycle-1`]}]},'cat-b5ddoo9l',o.thread);
  assert.equal(concluded.ok,true,JSON.stringify(concluded));d=(await f.read()).experiments[o.id];assert.equal(d.candidate.vars.delta,1);assert.equal(d.upcoming.tier,'full');
  // Exercise adoption with real runtime snapshots, on isolated copies of the same state.
  const {act}=await import('../dist/actions.js');
  const saved=await f.read();
  const deny=mutate=>{const state=structuredClone(saved),copy=state.experiments[o.id];mutate(copy);const before=structuredClone(copy);const result=act(state,{op:'promote',objective:o.id,version:copy.candidate.version},{project:f.project},Date.now());assert.equal(result.status,409,JSON.stringify(result));assert.match(result.error,/highest-tier/);assert.deepEqual(copy,before);};
  deny(copy=>{copy.candidate.vars={delta:0};}); // v1 with delta=0 only supplied the control evidence.
  deny(copy=>{copy.rounds[1].runs.find(r=>r.group===copy.candidate.id).parameters.effective=fingerprint({workload:'smoke'});});
  deny(copy=>{copy.versions.find(v=>v.id===copy.candidate.version).vars.extraWorkload='production';});
  for(const slices of [undefined,{}, {load:[{at:1,values:{p99:160}}]}]) deny(copy=>{
    copy.metrics.slices=[{id:'load',name:'Load',axis:'requests',stats:[{id:'p99',name:'P99',dir:'down',threshold:80}]}];
    copy.rounds[1].metrics=structuredClone(copy.metrics);for(const run of copy.rounds[1].runs) run.slices=slices;
  });
  // Automatic confirmation must also use this candidate's selected-cycle evidence.
  const {conclude}=await import('../dist/cycles.js');
  // A weaker peer is not an adoption veto when the actual winning arm qualifies.
  {
    const state=structuredClone(saved),copy=state.experiments[o.id],round=copy.rounds[1];
    delete copy.candidate;round.state='evaluating';round.report=null;
    const weaker={id:'weaker',label:'Weaker',version:copy.objective.currentVersion,vars:{delta:-1}};
    round.plan.groups.push(weaker);
    const version=copy.versions.find(v=>v.id===weaker.version);
    for(const run of round.runs.filter(r=>r.group==='control')) round.runs.push({...structuredClone(run),id:run.id+'-weaker',group:'weaker',metrics:{score:run.metrics.score-1},parameters:executionParameters(version,weaker,round.plan,{delta:-1},run.parameters.revision)});
    const result=conclude(state,copy,{cycle:2,verdict:'keep',findings:'Only one arm meets the criterion',options:[{k:'more',title:'More',why:'Check',kind:'variable',target:'delta',cites:[`${o.id}-cycle-1`]}]},Date.now());
    assert.equal(result.ok,true);assert.equal(result.confirmation.status,'candidate');assert.equal(copy.candidate.id,saved.experiments[o.id].candidate.id);
  }
  for(const failure of ['slices','parameters','actual-parameters','missing-snapshot','actual-revision','rollback','dead_end','none']) {
    const state=structuredClone(saved),copy=state.experiments[o.id],round=structuredClone(copy.rounds[1]);
    round.n=3;round.state='evaluating';round.report=null;round.decision=null;
    round.plan.groups.find(g=>g.id===copy.candidate.id).confirm=true;
    round.plan.seeds=round.plan.seeds.map(s=>s+100);for(const run of round.runs) run.seed+=100;
    if(failure==='slices') {
      copy.metrics.slices=[{id:'load',name:'Load',axis:'requests',stats:[{id:'p99',name:'P99',dir:'down',threshold:80}]}];
      round.metrics=structuredClone(copy.metrics);copy.rounds[1].metrics=structuredClone(copy.metrics);
      for(const run of copy.rounds[1].runs) run.slices={load:[{at:1,values:{p99:70}}]};
      for(const run of round.runs) run.slices={load:[{at:1,values:{p99:160}}]};
    } else if(failure==='parameters') round.plan.cycleVars.workload='changed-after-selection';
    if(failure==='actual-parameters') for(const run of round.runs) run.parameters.effective=fingerprint({workload:'changed-on-disk'});
    if(failure==='missing-snapshot') delete round.runs.find(run=>run.group===copy.candidate.id).parameters;
    if(failure==='actual-revision') for(const run of round.runs) run.parameters.revision='different-live-checkout';
    copy.rounds.push(round);
    const result=conclude(state,copy,{cycle:3,verdict:failure==='rollback'?'rollback':'keep',...(failure==='dead_end'?{disposition:'dead_end'}:{}),findings:'The scalar metric alone looks good',options:[{k:'more',title:'More',why:'Check',kind:'variable',target:'delta',cites:[`${o.id}-cycle-2`]}]},Date.now());
    assert.equal(result.ok,true,JSON.stringify(result));assert.equal(result.confirmation.status,failure==='none'?'confirmed':'rejected',failure);
    if(failure==='none') assert.notEqual(copy.objective.currentVersion,saved.experiments[o.id].objective.currentVersion);
    else assert.equal(copy.objective.currentVersion,saved.experiments[o.id].objective.currentVersion);
  }
  // Declared lease changes do not alter the scientific configuration being adopted.
  const leased=structuredClone(saved);leased.experiments[o.id].rounds[1].plan.cycleVars.lease='new-lease';
  assert.equal(act(leased,{op:'promote',objective:o.id,version:d.candidate.version},{project:f.project},Date.now()).ok,true);
  assert.equal(d.rounds[1].runs.find(r=>r.group===d.candidate.id).parameters.effective,fingerprint({delta:1}));
  const promoted=await f.http('POST',{op:'promote',objective:o.id,version:d.candidate.version,note:'Adopt full-tier evidence'});assert.equal(promoted.ok,true,JSON.stringify(promoted));
  d=(await f.read()).experiments[o.id];assert.equal(d.versions.at(-1).vars.delta,1);assert.equal(d.versions.at(-1).status,'confirmed');assert.equal(d.versions.at(-1).hypothesisId,made.hypothesisId);
});


test('large file configurations execute normally with bounded fingerprints, with or without a tier ladder, and no config snapshots', async(t)=>{
 for(const configured of [false,true]) await t.test(configured?'configured ladder':'legacy',async(t)=>{
  const f=await fixture(t),o=await f.create({repair:'0'});
  const options=configured?{specification:{tiers:[{id:'full',label:'Full',requireControl:true,seedPolicy:'fresh',requireCycleVars:false}]}}:{};
  await f.initialize(o,{groups:[{id:'control',label:'Control',control:true,vars:{}}],seeds:[41]},options);
  await writeFile(join(f.project,'large-config.json'),JSON.stringify({padding:'x'.repeat(530*1024)}));
  await retain(f.storage,ownerKey('owner'),state=>{state.experiments[o.id].versions[0].config='large-config.json';});
  await execute(f,o);const d=(await f.read()).experiments[o.id],run=d.rounds[0].runs[0];
  assert.equal(run.state,'done',JSON.stringify(run.error));assert.equal(run.metrics.score,41);
  // Every formal run records its execution fingerprint (DESIGN §0.3 第 7 条), as hashes, never the config itself.
  assert.equal(run.parameters.format,3);assert.ok(JSON.stringify(run.parameters).length<600);
  assert.ok(Buffer.byteLength(JSON.stringify(d.rounds[0]))<32*1024);
 });
});

test('actual file or checkout changes are rejected at the normal submit boundary after readiness',async(t)=>{
 for(const change of ['file','live-revision','pinned-file']) await t.test(change,async(t)=>{
  const f=await fixture(t);git(f.project,'init','-q');git(f.project,'config','user.name','Fixture');git(f.project,'config','user.email','fixture@example.test');
  await writeFile(join(f.project,'base.json'),JSON.stringify({workload:'original'}));
  git(f.project,'add','simulate.mjs');if(change==='pinned-file')git(f.project,'add','base.json');git(f.project,'commit','-qm','Original implementation');
  const o=await f.create(),specification={tiers:[{id:'screen',label:'Screen',requireControl:false,seedPolicy:'fixed',requireCycleVars:false},{id:'full',label:'Full',requireControl:true,seedPolicy:'fresh',requireCycleVars:false,promoteFrom:'screen'}]};
  const made=await f.http('POST',{op:'hypothesis',objective:o.id,title:'Same workload and implementation'});
  const plan={tier:'screen',scenario:'mixed',hypothesisIds:[made.hypothesisId],skipControl:true,groups:[{id:'change',label:'Treatment',vars:{delta:1}}],seeds:[51]};
  await f.initialize(o,plan,{specification});
  await retain(f.storage,ownerKey('owner'),state=>{const v=state.experiments[o.id].versions[0];v.config='base.json';v.commit=change==='pinned-file'?git(f.project,'rev-parse','HEAD'):null;});
  const screened=await execute(f,o);assert.equal(screened.runs[0].state,'done',JSON.stringify(screened.runs[0].error));await report(f,o,'keep');
  assert.equal((await f.http('POST',{op:'expDecide',objective:o.id,n:1,pick:'same'})).status,200);
  assert.equal((await f.http('POST',{op:'initStepRefresh',objective:o.id,k:'design'})).status,200);
  await f.prepare(o,{...plan,tier:'full',skipControl:false},{specification});
  let d=(await f.read()).experiments[o.id];const cwd=d.rounds[0].runs[0].cwd;
  if(change==='live-revision') {await writeFile(join(cwd,'simulate.mjs'),script+'\n// New implementation\n');git(cwd,'add','simulate.mjs');git(cwd,'commit','-qm','Changed implementation');}
  else await writeFile(join(cwd,'base.json'),JSON.stringify({workload:'changed'}));
  const {progress}=await import('../dist/progress.js');assert.equal(progress(d,Date.now()).canRunCycle,true,JSON.stringify(progress(d,Date.now()).blockers));
  assert.equal((await f.http('POST',{op:'runCycle',objective:o.id})).status,200);
  const result=(await until(f.read,s=>s.experiments[o.id].rounds.at(-1).state==='aborted')).experiments[o.id];
  const round=result.rounds.at(-1),candidate=round.runs.find(run=>run.group==='change');
  assert.equal(result.objective.state,'paused');assert.equal(result.versionRequest,undefined);assert.equal(candidate.retries,0);assert.equal(candidate.error.kind,'evidence');
  const oldDefault=result.objective.currentVersion;await f.tool('task',{},'codex',o.thread);
  assert.notEqual((await f.tool('version',{change:'Must not repair evidence',config:{}},'codex',o.thread)).ok,true);
  assert.equal((await f.read()).experiments[o.id].objective.currentVersion,oldDefault);
  assert.equal(candidate.state,'failed');assert.match(candidate.error.raw,/Actual execution config or checkout/);
  assert.doesNotMatch(await readFile(join(cwd,'starts'),'utf8'),/\/2\/change-s/);
 });
});

test('async recovery uses the original config and executor contract, never new collection inputs',async(t)=>{
 for(const mode of ['recover','missing-config','changed-config','missing-context']) await t.test(mode,async(t)=>{
 const f=await fixture(t),o=await f.create();
 Object.assign(f.commands,{submit:'echo submit >> submits; echo saved-job',get:'test -f release-job && echo \'{"state":"done"}\' || echo \'{"state":"running"}\'',collect:`node -e 'const fs=require("fs");console.log(JSON.stringify({score:JSON.parse(fs.readFileSync(process.argv[1])).workload}))' {config}`,poll:1});
 const specification={tiers:[{id:'full',label:'Full',requireControl:true,seedPolicy:'fresh',requireCycleVars:false}]};
 await f.initialize(o,{groups:[{id:'control',label:'Control',vars:{},control:true}],seeds:[7]},{specification});
 await writeFile(join(f.project,'base.json'),JSON.stringify({workload:10}));
 await retain(f.storage,ownerKey('owner'),state=>{state.experiments[o.id].versions[0].config='base.json';});
 await f.http('POST',{op:'runCycle',objective:o.id});await until(f.read,s=>s.experiments[o.id].rounds[0].runs[0].jobId);
 await f.activation().stop();const before=(await f.read()).experiments[o.id].rounds[0].runs[0];
 await writeFile(join(f.project,'base.json'),JSON.stringify({workload:99}));
 await retain(f.storage,ownerKey('owner'),state=>{state.experiments[o.id].executor.commands.collect='echo \'{"score":777}\'';delete state.experiments[o.id].executor.commands.get;});
 if(mode==='missing-config') await rm(join(before.directory,'config.json'));
 if(mode==='changed-config') await writeFile(join(before.directory,'config.json'),JSON.stringify({workload:99}));
 if(mode==='missing-context') await rm(before.execution.context.path);
 await writeFile(join(f.project,'release-job'),'done');await f.start();
 const recovered=async()=>{const state=await f.read();assert.notEqual(state.experiments[o.id].rounds[0].state,'interrupted');return state;};
 if(mode!=='recover') {
  const d=(await until(recovered,s=>s.experiments[o.id].rounds[0].state==='aborted','missing async input blocks')).experiments[o.id],run=d.rounds[0].runs[0];
  assert.equal(run.evidence,false);assert.equal(run.error.kind,'evidence');assert.equal(run.retries,0);assert.equal(d.versionRequest,undefined);assert.equal(d.objective.state,'paused');return;
 }
 const d=(await until(recovered,s=>s.experiments[o.id].rounds[0].state==='evaluating','frozen async recovery')).experiments[o.id],run=d.rounds[0].runs[0];
 assert.equal(run.metrics.score,10);assert.equal(run.evidence,true);assert.deepEqual(run.parameters,before.parameters);
 assert.equal((await readFile(join(f.project,'submits'),'utf8')).trim(),'submit');
 assert.equal(JSON.parse(await readFile(join(run.directory,'config.json'),'utf8')).workload,10);
 });
});


test('measurement harness and executor contracts cannot change between screening and validation',async(t)=>{
 for(const change of ['harness','contract']) await t.test(change,async(t)=>{
  const f=await fixture(t);git(f.project,'init','-q');git(f.project,'config','user.name','Fixture');git(f.project,'config','user.email','fixture@example.test');
  git(f.project,'add','simulate.mjs');git(f.project,'commit','-qm','Base');const base=git(f.project,'rev-parse','HEAD');
  await writeFile(join(f.project,'simulate.mjs'),script+'\n// Target implementation\n');git(f.project,'add','simulate.mjs');git(f.project,'commit','-qm','Target');const target=git(f.project,'rev-parse','HEAD');
  await writeFile(join(f.project,'simulate.mjs'),script.replace('(config.delta||0)','(config.delta||0)+1000'));git(f.project,'add','simulate.mjs');git(f.project,'commit','-qm','Other measurement implementation');const auxiliary=git(f.project,'rev-parse','HEAD');
  const o=await f.create();f.commands.submit=`'${process.execPath}' {harness}/simulate.mjs {config} {run} {seed}`;
  const specification={tiers:[{id:'screen',label:'Screen',requireControl:true,seedPolicy:'fixed',requireCycleVars:false},{id:'full',label:'Full',requireControl:true,seedPolicy:'fresh',requireCycleVars:false,promoteFrom:'screen'}]};
  const made=await f.http('POST',{op:'hypothesis',objective:o.id,title:'Same measured candidate'});
  const selected={id:'target',label:'Target',version:'v2',vars:{delta:2}};
  const plan={tier:'screen',scenario:'mixed',hypothesisIds:[made.hypothesisId],groups:[{id:'control',label:'Control',version:'v1',vars:{delta:0},control:true},...(change==='harness'?[{id:'aux',label:'Auxiliary',version:'v3',vars:{delta:1}}]:[]),selected],seeds:[61]};
  // Register the code versions in the isolated Host before preparing their plan.
  await retain(f.storage,ownerKey('owner'),state=>{const d=state.experiments[o.id];d.versions[0].commit=base;d.versions.push({id:'v2',commit:target,config:{},vars:{}},{id:'v3',commit:auxiliary,config:{},vars:{}});});
  await f.initialize(o,plan,{specification});
  await retain(f.storage,ownerKey('owner'),state=>{state.experiments[o.id].versions[0].commit=base;});
  const screen=await execute(f,o);assert.ok(screen.runs.every(r=>r.state==='done'),JSON.stringify(screen.runs));await report(f,o,'keep');
  assert.equal((await f.http('POST',{op:'expDecide',objective:o.id,n:1,pick:'same'})).status,200);
  await f.http('POST',{op:'initStepRefresh',objective:o.id,k:'design'});
  await f.prepare(o,{...plan,tier:'full',groups:[selected]},{specification});
  if(change==='contract') await retain(f.storage,ownerKey('owner'),state=>{state.experiments[o.id].executor.resultMap=[{metric:'score',field:'different'}];});
  assert.equal((await f.http('POST',{op:'runCycle',objective:o.id})).status,200);
  const d=(await until(f.read,s=>s.experiments[o.id].rounds.at(-1).state==='aborted')).experiments[o.id],run=d.rounds.at(-1).runs.find(r=>r.group==='target');
  assert.equal(run.error.kind,'evidence');assert.equal(run.retries,0);assert.equal(d.versionRequest,undefined);assert.equal(d.objective.currentVersion,'v1');
  assert.doesNotMatch(await readFile(join(d.versions.find(v=>v.id==='v2').worktree,'starts'),'utf8'),/\/2\/target-s/);
 });
});

test('cleanup separates command inputs from evidence context and preserves unresolved job ownership',async(t)=>{
 for(const mode of ['changed-config','lost-context']) await t.test(mode,async(t)=>{
  const f=await fixture(t),o=await f.create();
  const warnings=[];f.host.log=(_level,message,fields)=>warnings.push({message,fields});
  Object.assign(f.commands,{submit:'echo fixture-job',get:'echo \'{"state":"running"}\'',poll:1,
   cancel: mode==='changed-config' ? `test -f cleanup-ready && node -e 'const fs=require("fs");fs.appendFileSync("cancelled",JSON.parse(fs.readFileSync(process.argv[1])).route+" "+process.argv[2]+"\\n")' {config} {job}` : 'test -f cleanup-ready && echo {job} >> cancelled',
   collect:'echo \'{"score":77}\''});
  if(mode==='changed-config') f.commands.get=`node -e 'const fs=require("fs");console.log(JSON.stringify({state:JSON.parse(fs.readFileSync(process.argv[1])).route==="changed"?"done":"running"}))' {config}`;
  const plan={groups:[{id:'control',label:'Control',vars:{route:'original'},control:true}],seeds:[71]};
  await f.initialize(o,plan);await f.http('POST',{op:'runCycle',objective:o.id});
  const before=(await until(f.read,s=>s.experiments[o.id].rounds[0].runs[0].jobId)).experiments[o.id].rounds[0].runs[0];
  await f.activation().stop();assert.ok(warnings.length);
  if(mode==='changed-config') {await writeFile(join(before.directory,'config.json'),JSON.stringify({route:'changed'}));await writeFile(join(f.project,'cleanup-ready'),'yes');}
  else await rm(before.execution.context.path);
  f.start();const blocked=(await until(f.read,s=>s.experiments[o.id].rounds[0].state==='aborted')).experiments[o.id];
  assert.equal(blocked.rounds[0].runs[0].jobId,'fixture-job');
  assert.equal(blocked.rounds[0].runs[0].evidence,false);await assert.rejects(access(join(f.project,'cancelled')));
  if(mode==='changed-config') {
   assert.equal(blocked.rounds[0].runs[0].cancelResult.status,'unconfirmed');
   await f.http('POST',{op:'initStepRefresh',objective:o.id,k:'design'});await f.prepare(o,plan);
   await f.http('POST',{op:'life',objective:o.id,action:'resume'});await f.http('POST',{op:'runCycle',objective:o.id});
   const again=(await until(f.read,s=>s.experiments[o.id].rounds.at(-1).state==='aborted')).experiments[o.id];
   assert.equal(again.rounds[0].runs[0].jobId,'fixture-job');await assert.rejects(access(join(f.project,'cancelled')));
   const confirmation={op:'confirmCleanup',objectiveId:o.id,n:1,runId:before.id,jobId:'fixture-job',note:'Remote operator receipt #42: original route job ended'};
   assert.equal((await f.tool('operate',confirmation,'codex',o.thread)).status,403);
   await retain(f.storage,ownerKey('owner'),state=>{state.experiments[o.id].policy.manager={catId:'codex',name:'砚砚'};});
   const old=await f.read();
   assert.equal((await f.tool('operate',{...confirmation,jobId:'wrong-job'},'codex',o.thread)).status,409);
   assert.equal((await f.tool('operate',{...confirmation,note:''},'codex',o.thread)).status,400);
   assert.deepEqual(await f.read(),old);
   const result=await f.tool('operate',confirmation,'codex',o.thread);assert.equal(result.ok,true,JSON.stringify(result));
   const after=(await f.read()).experiments[o.id],run=after.rounds[0].runs[0];
   assert.equal(run.jobId,undefined);assert.equal(run.evidence,false);assert.equal(after.objective.state,'paused');
   assert.deepEqual(run.cancelResult,{status:'externallyConfirmed',jobId:'fixture-job',by:'砚砚（受托）',at:result.cleanup.at,note:confirmation.note});
   assert.ok(after.rounds[0].events.some(e=>e.kind==='cleanup'&&e.text.includes('receipt #42')));
   assert.ok(f.sends.some(send=>textOf(send).includes('receipt #42')));
   assert.equal((await f.tool('operate',confirmation,'codex',o.thread)).status,409);
   await f.activation().stop();f.start();
   assert.equal((await f.read()).experiments[o.id].rounds[0].runs[0].cancelResult.jobId,'fixture-job');
  }
  if(mode==='lost-context') {
   await writeFile(join(f.project,'cleanup-ready'),'yes');
   await f.http('POST',{op:'initStepRefresh',objective:o.id,k:'design'});await f.prepare(o,plan);
   await retain(f.storage,ownerKey('owner'),state=>{state.experiments[o.id].executor.commands.get='echo \'{"state":"done"}\'';});
   await f.http('POST',{op:'life',objective:o.id,action:'resume'});await f.http('POST',{op:'runCycle',objective:o.id});
   const done=(await until(f.read,s=>['aborted','evaluating'].includes(s.experiments[o.id].rounds.at(-1).state))).experiments[o.id];
   assert.equal(done.rounds.at(-1).state,'evaluating');assert.equal(done.rounds[0].runs[0].jobId,undefined);
   assert.equal((await readFile(join(f.project,'cancelled'),'utf8')).trim(),'fixture-job');
  }
 });
});


test('active abort and plugin stop never cancel through a changed routing config',async(t)=>{
 for(const mode of ['abort','stop']) await t.test(mode,async(t)=>{
  const f=await fixture(t),o=await f.create();f.host.log=()=>{};
  Object.assign(f.commands,{submit:'echo held-job',get:'echo \'{"state":"running"}\'',poll:1,collect:'echo \'{"score":1}\'',
   cancel:`node -e 'const fs=require("fs");fs.appendFileSync("cancelled",JSON.parse(fs.readFileSync(process.argv[1])).route+" "+process.argv[2])' {config} {job}`});
  await f.initialize(o,{groups:[{id:'control',label:'Control',vars:{route:'original'},control:true}],seeds:[73]});
  await f.http('POST',{op:'runCycle',objective:o.id});const run=(await until(f.read,s=>s.experiments[o.id].rounds[0].runs[0].jobId)).experiments[o.id].rounds[0].runs[0];
  const activeConfirmation={op:'confirmCleanup',objective:o.id,n:1,runId:run.id,jobId:'held-job',note:'Cannot confirm an active job'};
  assert.equal((await f.http('POST',activeConfirmation)).status,409);
  await writeFile(join(run.directory,'config.json'),JSON.stringify({route:'changed'}));
  if(mode==='abort') {await f.http('POST',{op:'abortCycle',objective:o.id,reason:'manual'});await until(f.read,s=>s.experiments[o.id].rounds[0].state==='aborted');}
  else await f.activation().stop();
  const kept=(await f.read()).experiments[o.id].rounds[0].runs[0];assert.equal(kept.jobId,'held-job');assert.equal(kept.cancelResult.status,'unconfirmed');await assert.rejects(access(join(f.project,'cancelled')));
 });
});

test('each live poll verifies original routing inputs before accepting a terminal state',async(t)=>{
 const f=await fixture(t),o=await f.create();
 Object.assign(f.commands,{submit:'echo polling-job',poll:1,collect:'echo \'{"score":77}\'',get:`node -e 'const fs=require("fs"),r=JSON.parse(fs.readFileSync(process.argv[1])).route;fs.appendFileSync("polled",r+"\\n");console.log(JSON.stringify({state:r==="original"?"running":"done"}))' {config}`});
 await f.initialize(o,{groups:[{id:'control',label:'Control',vars:{route:'original'},control:true}],seeds:[81]});await f.http('POST',{op:'runCycle',objective:o.id});
 const run=(await until(f.read,s=>s.experiments[o.id].rounds[0].runs[0].jobId)).experiments[o.id].rounds[0].runs[0];
 await until(async()=>readFile(join(f.project,'polled'),'utf8').catch(()=>''),s=>s.includes('original'));
 await writeFile(join(run.directory,'config.json'),JSON.stringify({route:'changed'}));
 const d=(await until(f.read,s=>s.experiments[o.id].rounds[0].state!=='running')).experiments[o.id];
 assert.equal(d.rounds[0].runs[0].jobId,'polling-job');assert.equal(d.rounds[0].state,'aborted');assert.equal(d.rounds[0].runs[0].evidence,false);
 assert.equal((await readFile(join(f.project,'polled'),'utf8')).trim(),'original');
});

test('Git cleanup code identity protects polling abort stop and orphan paths independently of evidence artifacts',async(t)=>{
 for(const mode of ['poll','abort','stop','orphan']) await t.test(mode,async(t)=>{
  const f=await fixture(t);f.host.log=()=>{};
  await writeFile(join(f.project,'get.cjs'),'require("fs").writeFileSync("original-query","called");console.log(JSON.stringify({state:"running"}));');
  await writeFile(join(f.project,'cancel.cjs'),'const fs=require("fs");if(!fs.existsSync("cleanup-ready"))process.exit(1);fs.appendFileSync("cancelled","original "+process.argv[2]);');
  git(f.project,'init','-q');git(f.project,'config','user.name','Fixture');git(f.project,'config','user.email','fixture@example.test');git(f.project,'add','simulate.mjs','get.cjs','cancel.cjs');git(f.project,'commit','-qm','Frozen cleanup contract');
  const o=await f.create();Object.assign(f.commands,{submit:'echo git-job',poll:1,get:'node get.cjs {job}',cancel:'node cancel.cjs {job}',collect:'echo \'{"score":77}\''});
  const plan={groups:[{id:'control',label:'Control',vars:{},control:true}],seeds:[82]};await f.initialize(o,plan);await f.http('POST',{op:'runCycle',objective:o.id});
  const run=(await until(f.read,s=>s.experiments[o.id].rounds[0].runs[0].jobId)).experiments[o.id].rounds[0].runs[0],cwd=run.cwd;
  if(mode==='orphan') {
   await f.activation().stop();await rm(run.execution.context.path);f.start();await until(f.read,s=>s.experiments[o.id].rounds[0].state==='aborted');
  }
  if(mode==='poll') await until(async()=>access(join(cwd,'original-query')).then(()=>true,()=>false),s=>s);
  if(mode==='poll') await writeFile(join(cwd,'get.cjs'),'require("fs").writeFileSync("changed-query","called");console.log(JSON.stringify({state:"done"}));');
  else {await writeFile(join(cwd,'cleanup-ready'),'yes');await writeFile(join(cwd,'cancel.cjs'),'require("fs").writeFileSync("cancelled","changed "+process.argv[2]);');}
  if(mode==='abort') await f.http('POST',{op:'abortCycle',objective:o.id,reason:'manual'});
  else if(mode==='stop') await f.activation().stop();
  else if(mode==='orphan') {await f.http('POST',{op:'initStepRefresh',objective:o.id,k:'design'});await f.prepare(o,plan);await retain(f.storage,ownerKey('owner'),state=>{state.experiments[o.id].executor.commands.get='echo \'{"state":"done"}\'';});await f.http('POST',{op:'life',objective:o.id,action:'resume'});await f.http('POST',{op:'runCycle',objective:o.id});}
  const d= mode==='stop' ? (await f.read()).experiments[o.id] : (await until(f.read,s=>!['running','aborting'].includes(s.experiments[o.id].rounds.at(-1).state))).experiments[o.id];
  assert.equal(d.rounds[0].runs[0].jobId,'git-job');await assert.rejects(access(join(cwd,'cancelled')));await assert.rejects(access(join(cwd,'changed-query')));
  if(mode==='stop'||mode==='abort') assert.equal(d.rounds[0].runs[0].cancelResult.status,'unconfirmed');
  else assert.equal(d.rounds.at(-1).state,'aborted');
 });
});


test('terminal acknowledgements are rejected when command inputs change during get or cancel',async(t)=>{
 for(const mode of ['get','cancel']) await t.test(mode,async(t)=>{
  const f=await fixture(t),o=await f.create();f.host.log=()=>{};
  const mutate=`node -e 'const fs=require("fs");fs.writeFileSync(process.argv[1],JSON.stringify({route:"changed"}));console.log(JSON.stringify({state:"done"}));' {config}`;
  Object.assign(f.commands,{submit:'echo changing-job',poll:1,get:mode==='get'?mutate:'echo \'{"state":"running"}\'',collect:'echo \'{"score":77}\''});
  if(mode==='cancel')f.commands.cancel=mutate;
  await f.initialize(o,{groups:[{id:'control',label:'Control',vars:{route:'original'},control:true}],seeds:[83]});await f.http('POST',{op:'runCycle',objective:o.id});
  await until(f.read,s=>s.experiments[o.id].rounds[0].runs[0].jobId);
  if(mode==='cancel') await f.http('POST',{op:'abortCycle',objective:o.id,reason:'manual'});
  const d=(await until(f.read,s=>s.experiments[o.id].rounds[0].state==='aborted')).experiments[o.id];
  assert.equal(d.rounds[0].runs[0].jobId,'changing-job');
  if(mode==='get')assert.equal(d.rounds[0].runs[0].evidence,false);
  else assert.equal(d.rounds[0].runs[0].cancelResult.status,'unconfirmed');
 });
});

test('live polling accepts only protocol terminal states and never replaces an unconfirmed job',async(t)=>{
 for(const state of ['done','failed','cancelled','cancelling']) await t.test(state,async(t)=>{
  const f=await fixture(t),o=await f.create({repair:'0'});
  Object.assign(f.commands,{submit:'echo submit >> submits; echo protocol-job',poll:1,get:`echo '${JSON.stringify({state,retryable:false})}'`,collect:'echo \'{"score":77}\''});
  await f.initialize(o,{groups:[{id:'control',label:'Control',vars:{},control:true}],seeds:[91]});await f.http('POST',{op:'runCycle',objective:o.id});
  const run=(await until(f.read,s=>['done','failed'].includes(s.experiments[o.id].rounds[0].runs[0].state))).experiments[o.id].rounds[0].runs[0];
  assert.equal((await readFile(join(f.project,'submits'),'utf8')).trim(),'submit');
  if(state==='cancelling'){assert.equal(run.jobId,'protocol-job');assert.equal(run.evidence,false);assert.equal(run.retries,1);assert.match(run.error.raw,/unknown.*state/);}
  else {assert.equal(run.jobId,undefined);if(state==='done')assert.equal(run.metrics.score,77);else assert.match(run.error.raw,new RegExp(state));}
 });
});

test('orphan cleanup shares explicit terminal classification and requires cancellation for unknown states',async(t)=>{
 for(const state of ['done','failed','cancelled','cancelling','cancelling-with-cancel']) await t.test(state,async(t)=>{
  const f=await fixture(t),o=await f.create({repair:'0'});
  Object.assign(f.commands,{submit:'echo submit >> submits; echo new-job',get:'echo \'{"state":"done"}\'',collect:'echo \'{"score":77}\'',poll:1});
  const plan={groups:[{id:'control',label:'Control',vars:{},control:true}],seeds:[92]};await f.initialize(o,plan);
  await retain(f.storage,ownerKey('owner'),st=>{const d=st.experiments[o.id];d.rounds.push({n:1,state:'done',version:'v1',start:1,end:2,plan:{...plan,groups:[{...plan.groups[0],version:'v1'}]},runs:[{id:'old-run',group:'control',seed:90,state:'failed',retryable:false,jobId:'old-job',execution:{cwd:f.project,values:{job:'old-job'},get:`echo '${JSON.stringify({state:state.startsWith('cancelling')?'cancelling':state})}'`,...(state==='cancelling-with-cancel'?{cancel:'echo {job} >> cancellations'}:{})}}],report:{verdict:'insufficient'},decision:{pick:'same'},events:[]});});
  await f.http('POST',{op:'runCycle',objective:o.id});
  const d=(await until(f.read,s=>['aborted','evaluating'].includes(s.experiments[o.id].rounds.at(-1).state))).experiments[o.id];
  if(state==='cancelling') {assert.equal(d.rounds[0].runs[0].jobId,'old-job');assert.equal(d.rounds.at(-1).state,'aborted');await assert.rejects(access(join(f.project,'submits')));}
  else {assert.equal(d.rounds[0].runs[0].jobId,undefined);assert.equal(d.rounds.at(-1).runs[0].metrics.score,77);assert.equal((await readFile(join(f.project,'submits'),'utf8')).trim(),'submit');}
  if(state==='cancelling-with-cancel') assert.equal((await readFile(join(f.project,'cancellations'),'utf8')).trim(),'old-job');
 });
});

test('a manager can request an independent version while a settled cycle is waiting for lease binding', async (t) => {
  const f = await fixture(t), o = await f.create();
  await f.initialize(o, { groups: [{ id: 'control', label: 'Control', vars: {}, control: true }], seeds: [201] });
  await execute(f, o);
  await report(f, o, 'insufficient');
  await retain(f.storage, ownerKey('owner'), (st) => {
    const d = st.experiments[o.id];
    d.policy.manager = { catId: 'mgr', name: 'Manager', handle: '@gemini' };
    d.policy.requireCycleVars = true;
  });
  const read = async () => (await f.read()).experiments[o.id];
  const request = { op: 'requestVersion', objectiveId: o.id, title: 'Register audited change',
    baseVersion: 'v1', note: 'Verified engineering evidence' };
  const operate = (input) => f.tool('operate', { objectiveId: o.id, ...input }, 'mgr', 'infra');
  assert.equal((await f.tool('operate', request, 'codex', o.thread)).status, 403);
  assert.equal((await operate({ ...request, baseVersion: 'unknown' })).status, 400);
  assert.equal((await operate(request)).status, 409);
  await decide(f, o);
  const settled = await read();
  assert.equal((await operate(request)).ok, true);
  assert.equal((await operate(request)).status, 409);
  assert.equal((await operate({ op: 'expDecide', n: 1, pick: 'same' })).status, 409);
  assert.deepEqual((await read()).rounds, settled.rounds);
  assert.deepEqual((await read()).upcoming, settled.upcoming);
  assert.equal((await f.tool('task', {}, 'codex', o.thread)).version?.standalone.by, 'Manager（受托）');
  assert.equal((await f.tool('version', { cannot: 'Missing evidence' }, 'codex', o.thread)).ok, true);
  assert.deepEqual((await read()).rounds, settled.rounds);
  assert.deepEqual((await read()).upcoming, settled.upcoming);

  assert.equal((await operate(request)).ok, true);
  assert.equal((await f.tool('version', { change: 'not claimed', config: {} }, 'codex', o.thread)).status, 403);
  await f.tool('task', {}, 'codex', o.thread);
  const registered = await f.tool('version', { change: 'Audited change', commit: '1234567', config: {} }, 'codex', o.thread);
  assert.equal(registered.version, 'v2');
  const after = await read();
  assert.equal(after.versions.at(-1).parent, 'v1');
  assert.equal(after.versions.at(-1).status, 'proposed');
  assert.equal(after.versions.at(-1).registration.note, request.note);
  assert.equal(after.objective.currentVersion, 'v1');
  assert.deepEqual(after.rounds, settled.rounds);
  assert.deepEqual(after.upcoming.groups, settled.upcoming.groups);
  assert.equal(after.upcoming.requiresExplicitPlan, 'registeredVersion');
  await f.activation().actions['rsi.tick']();
  const status = await f.tool('status', { objectiveId: o.id }, 'codex', o.thread);
  assert.equal(status.active.canRunCycle, false);
  assert.ok(status.active.blockers.some(({ code }) => code === 'explicitPlan'));
  assert.equal(status.active.runningCycle, null);
  assert.equal(status.active.versionRequest, null);
  assert.equal(status.versions.at(-1).registration.note, request.note);

  const groups = [
    { id: 'reference', label: 'Same version reference', version: 'v2', vars: { delta: 0 } },
    { id: 'comparison', label: 'Same version comparison', version: 'v2', vars: { delta: 1 } },
  ];
  const plan = { groups, seeds: [301, 303], explicitSeeds: true, tier: 'explore', skipControl: true, order: 'balanced' };
  assert.equal((await operate({ op: 'initStepRefresh', k: 'design' })).ok, true);
  const designTask = (await f.tool('task', {}, 'codex', o.thread)).steps.find((step) => step.section === 'design');
  const submit = (upcoming) => f.tool('submit', { step: 'design', items: designTask.items.filter((item) => !item.userOwned)
    .map((item) => ({ id: item.id, value: item.value })), upcoming }, 'codex', o.thread);
  assert.match((await submit({ ...plan, seeds: [201, 303] })).error, /already used/);
  assert.equal((await submit(plan)).ok, true);
  assert.equal((await operate({ op: 'cycleVars', vars: { lease_id: 'fresh' } })).ok, true);
  const round = await execute(f, o);
  assert.deepEqual(round.plan.seeds, plan.seeds);
  assert.deepEqual(round.plan.groups.map((group) => group.version), ['v2', 'v2']);
  assert.deepEqual(round.runs.map((run) => [run.group, run.seed]),
    [['reference', 301], ['comparison', 301], ['comparison', 303], ['reference', 303]]);
  await report(f, o, 'insufficient');
  assert.equal((await read()).upcoming.requiresExplicitPlan, 'explicitSeeds');
  assert.equal((await operate({ op: 'expDecide', n: 2, pick: 'same' })).ok, true);
  assert.equal((await operate({ op: 'cycleVars', vars: { lease_id: 'another-lease' } })).ok, true);
  assert.equal((await read()).upcoming.requiresExplicitPlan, 'explicitSeeds');
  assert.match((await operate({ op: 'runCycle' })).error, /第 5 步/);
});


test('explicit seed cohorts hold the next cycle after candidate selection and confirmation', async (t) => {
  const f = await fixture(t), o = await f.create({ auto: 'execution' });
  await f.initialize(o, { groups: [
    { id: 'control', label: 'Control', vars: { delta: 0 }, control: true },
    { id: 'change', label: 'Candidate', vars: { delta: 10 } },
  ], seeds: [301, 303], explicitSeeds: true });
  t.mock.timers.enable({ apis: ['Date'], now: night });
  await execute(f, o);

  const read = async () => (await f.read()).experiments[o.id];
  const selection = await report(f, o, 'keep');
  assert.equal(selection.confirmation.status, 'candidate');
  await f.activation().actions['rsi.tick']();
  const selected = await read();
  assert.equal(selected.rounds.length, 1, 'candidate selection requires a new explicit plan');
  assert.equal(selected.upcoming.requiresExplicitPlan, 'explicitSeeds');
  assert.equal(selected.rounds[0].decision, null);
  assert.equal((await f.http('POST', { op: 'runCycle', objective: o.id })).status, 400);

  const next = { ...selected.upcoming, explicitSeeds: true, seeds: [311, 313], order: 'balanced' };
  delete next.requiresExplicitPlan;
  assert.equal((await f.http('POST', { op: 'initStepRefresh', objective: o.id, k: 'design' })).status, 200);
  await f.prepare(o, next);
  assert.equal((await read()).upcoming.requiresExplicitPlan, undefined);
  await decide(f, o);
  const validation = await execute(f, o);
  assert.deepEqual(validation.plan.seeds, [311, 313]);
  const checked = await report(f, o, 'keep');
  assert.equal(checked.confirmation.status, 'confirmed');
  await f.activation().actions['rsi.tick']();
  const confirmed = await read();
  assert.equal(confirmed.rounds.length, 2, 'confirmation also requires a new explicit plan');
  assert.equal(confirmed.upcoming.requiresExplicitPlan, 'explicitSeeds');
  await decide(f, o);
  assert.equal((await read()).upcoming.requiresExplicitPlan, 'explicitSeeds');
  assert.equal((await f.http('POST', { op: 'runCycle', objective: o.id })).status, 400);
});


test('version delivery after an explicit seed cohort still requires a new cycle plan', async (t) => {
  const f = await fixture(t), o = await f.create();
  await f.initialize(o, { groups: [{ id: 'control', label: 'Control', vars: {}, control: true }],
    seeds: [401, 403], explicitSeeds: true });
  await execute(f, o);
  await report(f, o, 'insufficient');
  await decide(f, o, 'direction');
  await f.tool('task', {}, 'codex', o.thread);
  assert.equal((await f.tool('version', { change: 'New candidate', config: {} }, 'codex', o.thread)).ok, true);
  assert.equal((await f.read()).experiments[o.id].upcoming.requiresExplicitPlan, 'explicitSeeds');
  assert.equal((await f.http('POST', { op: 'runCycle', objective: o.id })).status, 400);
});

test('alpha.140: proposed adoption needs note and real keep evidence; latest negative and control-only cannot qualify', async t => {
 const f=await fixture(t),o=await f.create({repair:'0'});await f.initialize(o);
 await retain(f.storage,ownerKey('owner'),st=>{const d=st.experiments[o.id];d.policy.manager={catId:'mgr',name:'Manager'};d.versions.push({...d.versions[0],id:'v22',status:'proposed',current:false});d.rounds=[{n:27,version:'v22',tier:'explore',state:'done',plan:{groups:[{id:'weighted',version:'v22'}],seeds:[20261342]},runs:[{group:'weighted',seed:20261342,state:'done',evidence:true,metrics:{score:78}}],report:{verdict:'keep',disposition:'advance'},events:[]}];d.upcoming.cycleVars={lease:'stale'};});
 const base=structuredClone((await f.read()).experiments[o.id]);const promote=(note)=>f.http('POST',{op:'promote',objective:o.id,version:'v22',note});
 assert.equal((await promote()).status,409);
 for(const patch of [{state:'aborted'},{aborted:{reason:'env'}},{report:{verdict:'rollback'}},{report:{verdict:'sunset'}},{report:{verdict:'keep',disposition:'dead_end'}},{runs:[]},{runs:[{group:'weighted',seed:20261342,state:'done',evidence:false}]},{runs:[{group:'weighted',seed:20261342,state:'failed',evidence:true,error:{kind:'real'}}]},{plan:{groups:[{id:'control',control:true,version:'v22'},{id:'other',version:'v2'}],seeds:[20261342]}}]){
  await retain(f.storage,ownerKey('owner'),st=>{st.experiments[o.id]=structuredClone(base);Object.assign(st.experiments[o.id].rounds[0],patch);});assert.equal((await promote('Approved')).status,409,JSON.stringify(patch));
 }
 await retain(f.storage,ownerKey('owner'),st=>{st.experiments[o.id]=structuredClone(base);const d=st.experiments[o.id];d.rounds.push({...structuredClone(d.rounds[0]),n:28,report:{verdict:'rollback'}});});assert.equal((await promote('Old keep')).status,409);
 await retain(f.storage,ownerKey('owner'),st=>{st.experiments[o.id]=structuredClone(base);});
 assert.equal((await f.tool('operate',{op:'promote',objectiveId:o.id,version:'v22',note:'Approved'},'codex',o.thread)).status,403);
 const result=await f.tool('operate',{op:'promote',objectiveId:o.id,version:'v22',note:'Owner approved C27 soak and C22–24 pairs'},'mgr',o.thread);assert.equal(result.ok,true,JSON.stringify(result));
 const d=(await f.read()).experiments[o.id];assert.notEqual(d.objective.currentVersion,'v22');assert.equal(d.versions.at(-1).parent,'v22');assert.equal(d.versions.find(v=>v.id==='v22').status,'proposed');assert.equal(d.versions.at(-1).status,'confirmed');assert.equal(d.upcoming.cycleVars,undefined);assert.match(d.versions.at(-1).promotedNote,/C27/);
});

test('alpha.140 same decision survives Step 5 plan replacement, explicit unlink remains possible',async(t)=>{
 const f=await fixture(t),o=await f.create({repair:'0'});
 const made=await f.http('POST',{op:'hypothesis',objective:o.id,title:'Validate this workload'});
 const plan={groups:[{id:'control',label:'Control',vars:{},control:true}],seeds:[11],hypothesisIds:[made.hypothesisId]};
 await f.initialize(o,plan);await execute(f,o);await f.tool('task',{},'cat-b5ddoo9l',o.thread);
 assert.equal((await f.tool('conclude',{cycle:1,verdict:'keep',findings:'Measured',options:[{k:'alt',title:'Another workload',why:'Alternative',kind:'variable'}]},'cat-b5ddoo9l',o.thread)).ok,true);
 assert.equal((await f.http('POST',{op:'expDecide',objective:o.id,n:1,pick:'same'})).status,200);
 const {hypothesisIds,...next}=plan;next.seeds=[21];
 assert.equal((await f.http('POST',{op:'initStepRefresh',objective:o.id,k:'design'})).status,200);await f.prepare(o,next);
 let d=(await f.read()).experiments[o.id];assert.deepEqual(d.upcoming.hypothesisIds,hypothesisIds);
 assert.equal(d.hypotheses.find(h=>h.source.kind==='direction').selection.state,'declined');
 assert.equal((await f.http('POST',{op:'initStepRefresh',objective:o.id,k:'design'})).status,200);await f.prepare(o,{...next,hypothesisIds:[]});
 d=(await f.read()).experiments[o.id];assert.deepEqual(d.upcoming.hypothesisIds,[]);assert.deepEqual(d.rounds[0].hypothesisIds,hypothesisIds);
 // A newly registered version's plan takes precedence over an older cycle decision.
 const nextHypothesis=await f.http('POST',{op:'hypothesis',objective:o.id,title:'New version question'});
 await retain(f.storage,ownerKey('owner'),s=>{s.experiments[o.id].upcoming.hypothesisIds=[nextHypothesis.hypothesisId]});
 assert.equal((await f.http('POST',{op:'initStepRefresh',objective:o.id,k:'design'})).status,200);await f.prepare(o,next);
 d=(await f.read()).experiments[o.id];assert.deepEqual(d.upcoming.hypothesisIds,[nextHypothesis.hypothesisId]);
});

test('alpha.140 choosing a typed direction while a candidate exists requests its own linked version',async(t)=>{
 const f=await fixture(t),o=await f.create({repair:'0'});await f.initialize(o);
 await retain(f.storage,ownerKey('owner'),s=>{const d=s.experiments[o.id];d.versions.push({...structuredClone(d.versions[0]),id:'v2',parent:'v1',current:false,status:'proposed'});d.upcoming.groups.find(g=>g.id==='change').version='v2'});
 await execute(f,o);await f.tool('task',{},'cat-b5ddoo9l',o.thread);
 assert.equal((await f.tool('conclude',{cycle:1,verdict:'keep',findings:'Candidate improves score',options:[{k:'branch',title:'Try another approach',kind:'code',why:'Explicit fork'},{k:'backup',title:'Alternative',kind:'variable',why:'Not selected'}]},'cat-b5ddoo9l',o.thread)).ok,true);
 assert.ok((await f.read()).experiments[o.id].candidate);
 assert.equal((await f.http('POST',{op:'expDecide',objective:o.id,n:1,pick:'direction',directionId:'branch'})).status,200);
 let d=(await f.read()).experiments[o.id];const chosen=d.hypotheses.find(h=>h.source.directionId==='branch');
 assert.equal(d.candidate,undefined);assert.equal(d.versions.find(v=>v.id==='v2').status,'proposed');assert.equal(d.versionRequest.hypothesisId,chosen.id);assert.equal(chosen.selection.state,'selected');assert.equal(d.hypotheses.find(h=>h.source.directionId==='backup').selection.state,'declined');
 await f.tool('task',{},'codex',o.thread,'branch-version');assert.equal((await f.tool('version',{change:'Explicit fork',config:{delta:2},tier:'explore'},'codex',o.thread,'branch-version')).ok,true);
 d=(await f.read()).experiments[o.id];assert.equal(d.versions.at(-1).hypothesisId,chosen.id);assert.deepEqual(d.upcoming.hypothesisIds,[chosen.id]);
});


test('alpha.140 manual adoption binds tested variables and whole-cycle evidence',async t=>{
 const f=await fixture(t),o=await f.create({repair:'0'});await f.initialize(o);
 await retain(f.storage,ownerKey('owner'),s=>{
  const d=s.experiments[o.id];d.policy.manager={catId:'mgr',name:'Manager'};
  d.versions.push({...structuredClone(d.versions[0]),id:'v22',status:'proposed',current:false,vars:{shared:true}});
  d.rounds=[{n:27,version:'v22',state:'done',tier:'explore',metrics:{version:'M1',items:[{id:'score',guard:true,dir:'up',threshold:70}],slices:[{id:'overload',stats:[{id:'p99',dir:'down',threshold:80}]}]},
   plan:{groups:[{id:'weighted',version:'v22',vars:{gateway:{routing:'least_inflight',port:8009},instances_per_card:2}}],seeds:[42]},
   runs:[{group:'weighted',seed:42,state:'done',evidence:true,metrics:{score:78}}],report:{verdict:'keep'},events:[]}];
 });
 const base=structuredClone((await f.read()).experiments[o.id]);
 const reset=async mutate=>retain(f.storage,ownerKey('owner'),s=>{s.experiments[o.id]=structuredClone(base);mutate?.(s.experiments[o.id]);});
 const adopt=(extra={})=>f.tool('operate',{op:'promote',objectiveId:o.id,version:'v22',note:'Approved weighted configuration',...extra},'mgr',o.thread);
 const deny=async(mutate,extra={})=>{await reset(mutate);const before=(await f.read()).experiments[o.id];const result=await adopt(extra);assert.equal(result.status,409,JSON.stringify(result));assert.deepEqual((await f.read()).experiments[o.id],before);};
 const peer=d=>{const r=d.rounds[0];r.plan.groups.push({id:'static',version:'v22',vars:{instances_per_card:1}});r.runs.push({...structuredClone(r.runs[0]),group:'static'});};
 await deny(peer);await deny(peer,{cycle:27,group:'static'});await deny(peer,{cycle:27,group:'weighted'});
 await deny(undefined,{cycle:99,group:'weighted'});await deny(undefined,{cycle:27,group:'unknown'});
 await deny(d=>{peer(d);d.rounds[0].report.compare={groups:[{group:'weighted',eligible:true,beatsControl:true}]};d.rounds[0].runs[1].state='failed';},{cycle:27,group:'weighted'});
 await deny(d=>{d.rounds[0].runs[0].metrics.score=60});await deny(d=>{delete d.rounds[0].runs[0].metrics.score});
 await deny(d=>{peer(d);d.rounds[0].runs.pop();d.rounds[0].report.compare={groups:[{group:'weighted',eligible:true,beatsControl:true}]};},{group:'weighted'});
 await deny(d=>{const r=d.rounds[0],v=d.versions.at(-1),g=r.plan.groups[0];r.runs[0].parameters=executionParameters(v,g,r.plan,{...v.config,...v.vars,...g.vars,instances_per_card:1},v.commit||null)});
 await deny(d=>{d.rounds[0].runs[0].parameters={format:2}});
 await deny(d=>{d.rounds[0].plan.cycleVars={instances_per_card:1}});
 await deny(d=>{d.rounds.push({...structuredClone(d.rounds[0]),n:28,report:{verdict:'rollback'}})},{cycle:27,group:'weighted'});
 await reset();let result=await adopt({cycle:27,group:'weighted'});assert.equal(result.ok,true,JSON.stringify(result));
 let d=(await f.read()).experiments[o.id],v=d.versions.find(v=>v.id===result.currentVersion);
 assert.equal(v.parent,'v22');assert.deepEqual(v.vars,{shared:true,...base.rounds[0].plan.groups[0].vars});
 assert.deepEqual(d.upcoming.groups.find(g=>g.control).vars,v.vars);assert.deepEqual(d.versions.find(v=>v.id==='v22'),base.versions.find(v=>v.id==='v22'));
 assert.deepEqual(v.promotedFrom,{version:'v22',cycle:27,group:'weighted',evidence:'plan'});
 await reset(d=>{peer(d);const r=d.rounds[0];r.report.compare={groups:[{group:'weighted',eligible:true,beatsControl:true}]};const v=d.versions.at(-1),g=r.plan.groups[0];r.runs[0].parameters=executionParameters(v,g,r.plan,{...v.config,...v.vars,...g.vars},v.commit||null)});
 // Key ordering has no scientific meaning in a frozen configuration.
 await retain(f.storage,ownerKey('owner'),s=>{s.experiments[o.id].rounds[0].plan.groups[0].vars.gateway={port:8009,routing:'least_inflight'};});
 result=await adopt({group:'weighted'});assert.equal(result.ok,true,JSON.stringify(result));d=(await f.read()).experiments[o.id];assert.equal(d.versions.at(-1).promotedFrom.evidence,'parameters');
});

test('requestVersion allows standalone registration after settled aborted cycle and rejects unsettled aborts', async (t) => {
  const f = await fixture(t), o = await f.create({ repair: '0' });
  const hyp = await f.http('POST', { op: 'hypothesis', objective: o.id, title: '6-card density exploration' });
  await f.initialize(o, {
    groups: [{ id: 'control', label: 'Control', vars: {}, control: true }],
    seeds: [201],
    explicitSeeds: true,
    hypothesisIds: [hyp.hypothesisId],
  });
  await retain(f.storage, ownerKey('owner'), (st) => {
    const d = st.experiments[o.id];
    d.policy.manager = { catId: 'mgr', name: 'Manager', handle: '@gemini' };
    d.policy.requireCycleVars = true;
    d.objective.state = 'paused';
    d.objective.resumeTo = 'ready';
    d.objective.round = 1;
    d.rounds = [{
      n: 1,
      version: 'v1',
      state: 'aborted',
      aborted: { reason: 'env', note: 'NPU 2 occupied by external workload', by: 'Manager（受托）', at: 1000 },
      start: 900,
      end: 1000,
      plan: structuredClone(d.upcoming),
      runs: [{ id: `${o.id}-1-control-s201`, group: 'control', seed: 201, state: 'cancelled', retryable: false, metrics: {} }],
      report: null,
      decision: null,
      analysis: null,
      events: [],
    }];
  });

  const read = async () => (await f.read()).experiments[o.id];
  const operate = (input) => f.tool('operate', { objectiveId: o.id, ...input }, 'mgr', 'infra');
  const request = {
    op: 'requestVersion',
    title: 'Register 6-card environment-adapted candidate',
    baseVersion: 'v1',
    note: 'NPU 2/3 external occupancy confirmed; audited 6-card patch ready',
  };

  // Unsettled abort states must stay rejected with 409.
  const baseAborted = structuredClone(await read());
  for (const mutate of [
    (d) => { d.rounds[0].state = 'aborting'; },
    (d) => { d.rounds[0].state = 'evaluating'; },
    (d) => { d.rounds[0].state = 'done'; d.rounds[0].report = { verdict: 'insufficient', directions: [] }; d.rounds[0].decision = null; },
    (d) => { d.rounds[0].state = 'aborted'; d.rounds[0].report = { verdict: 'insufficient', directions: [] }; },
  ]) {
    await retain(f.storage, ownerKey('owner'), (st) => {
      st.experiments[o.id] = structuredClone(baseAborted);
      mutate(st.experiments[o.id]);
    });
    assert.equal((await operate(request)).status, 409);
  }

  // Restore settled env-aborted state (no report, no decision, objective paused).
  await retain(f.storage, ownerKey('owner'), (st) => {
    st.experiments[o.id] = structuredClone(baseAborted);
  });

  const settled = await read();
  const reqRes = await operate(request);
  assert.equal(reqRes.ok, true, JSON.stringify(reqRes));
  assert.equal(reqRes.cycle, 1);
  assert.equal(reqRes.baseVersion, 'v1');
  assert.equal((await read()).objective.state, 'paused');

  // View projection and status must render cleanly while standalone request is in flight.
  const pendingView = await f.http('GET', undefined, { view: 'exp', project: f.project, pick: `obj:${o.id}` });
  assert.equal(pendingView.next.k, 'paused');
  const pendingStatus = await f.tool('status', { objectiveId: o.id }, 'codex', o.thread);
  assert.equal(pendingStatus.active.phase, 'version');
  assert.equal(pendingStatus.active.versionRequest.cycle, 1);

  // Claim + cannot rollback must leave the aborted round and paused state intact.
  const firstTask = await f.tool('task', {}, 'codex', o.thread, 'abort-ver-cannot');
  assert.equal(firstTask.version?.standalone?.by, 'Manager（受托）');
  assert.equal(firstTask.version?.cycle, 1);
  const cannotRes = await f.tool('version', { cannot: 'Need one more check' }, 'codex', o.thread, 'abort-ver-cannot');
  assert.equal(cannotRes.ok, true);
  assert.equal(cannotRes.returned, true);
  assert.deepEqual((await read()).rounds, settled.rounds);
  assert.equal((await read()).objective.state, 'paused');

  // Re-request + register candidate cleanly.
  assert.equal((await operate(request)).ok, true);
  await f.tool('task', {}, 'codex', o.thread, 'abort-ver-ok');
  const reg = await f.tool('version', {
    change: 'Support 6-card layout bypassing NPU 2/3',
    commit: 'b06220459636d5085ca254910815043e7685cca3',
    config: { cards: [0, 1, 4, 5, 6, 7] },
    hypothesisId: hyp.hypothesisId,
  }, 'codex', o.thread, 'abort-ver-ok');
  assert.equal(reg.ok, true, JSON.stringify(reg));
  assert.equal(reg.version, 'v2');

  const after = await read();
  assert.equal(after.versions.at(-1).parent, 'v1');
  assert.equal(after.versions.at(-1).status, 'proposed');
  assert.equal(after.versions.at(-1).hypothesisId, hyp.hypothesisId);
  assert.equal(after.versions.at(-1).registration.note, request.note);
  assert.equal(after.objective.currentVersion, 'v1');
  assert.equal(after.objective.state, 'paused');
  assert.deepEqual(after.rounds, settled.rounds);
  assert.equal(after.upcoming.requiresExplicitPlan, 'registeredVersion');
  assert.equal(after.versionRequest, undefined);

  const afterView = await f.http('GET', undefined, { view: 'exp', project: f.project, pick: `obj:${o.id}` });
  assert.equal(afterView.next.k, 'paused');
  const afterStatus = await f.tool('status', { objectiveId: o.id }, 'codex', o.thread);
  assert.equal(afterStatus.active.canRunCycle, false);
  assert.equal(afterStatus.active.versionRequest, null);
  assert.ok(afterStatus.active.blockers.some(({ code }) => code === 'explicitPlan'));
});

test('initial hypothesis intake and a claimed pool refresh preserve entries and consume the current sources', async (t) => {
  const f = await fixture(t), o = await f.create({ priorOptimizations: 'A previously tried method' });
  const seed = { key: 'cache-lookup', title: 'Reuse lookup', summary: 'Reuse the prior lookup.', category: 'Lookup' };
  const ctx = ['cat-b5ddoo9l', o.thread, 'goal-turn'];
  const goal = (await f.tool('task', {}, ...ctx)).steps.find(step => step.section === 'goal');
  assert.ok(goal.hypothesisIntake);
  const items = goal.items.filter(item => !item.userOwned).map(item => ({ id: item.id, value: 'Confirmed criteria' }));
  const bad = await f.tool('submit', { step: 'goal', items, hypotheses: [{ ...seed, summary: 'bad\nline' }] }, ...ctx);
  assert.match(bad.error, /one line/);
  assert.equal((await f.read()).experiments[o.id].hypotheses?.length || 0, 0);
  const submitted = await f.tool('submit', { step: 'goal', items, hypotheses: [seed],
    docs: [{ id: 'existing-run', kind: 'provided', title: 'Prior lookup evidence', body: 'Prior lookup was measured' }] }, ...ctx);
  assert.equal(submitted.ok, true, JSON.stringify(submitted));
  const original = (await f.read()).experiments[o.id].hypotheses[0];
  assert.equal(original.source.via, 'initialization');
  assert.equal(original.source.by, 'cat-b5ddoo9l');
  const detail = await f.http('GET', undefined, { view: 'exp', pick: `obj:${o.id}`, expSec: 'hypotheses', hypothesis: original.id });
  assert.equal(detail.hypothesis.source.by, '小狸');
  assert.equal((await f.http('POST', { op: 'hypothesis', objective: o.id, hypothesisId: original.id, title: 'Edited lookup', archived: true })).status, 200);

  const requestRefresh = () => f.http('POST', { op: 'refreshHypotheses', objective: o.id });
  const request = await requestRefresh();
  assert.equal(request.status, 200);
  assert.equal((await requestRefresh()).refreshId, request.refreshId);
  const wakeups = () => f.sends.filter(sent => sent.wake && sent.payload.elements[0].payload.text.includes('刷新假设池'));
  assert.equal(wakeups().length, 1);
  const turn = ['codex', o.thread, 'pool-turn'];
  const carry = { ...seed, refs: [{ kind: 'external', url: 'https://example.test/evidence' }] };
  const next = { key: 'queue-reuse', title: 'Reuse queue', summary: 'Keep one queue per target.' };
  const submit = (who, hypotheses, refreshId = request.refreshId) =>
    f.tool('submit', { step: 'hypotheses', refreshId, hypotheses }, ...who);
  assert.equal((await submit(turn, [carry])).status, 409);
  const work = (await f.tool('task', {}, ...turn)).hypothesisRefresh;
  assert.equal(work.id, request.refreshId);
  assert.equal(work.existing[0].key, 'cache-lookup');
  assert.equal(work.library[0].title, 'Prior lookup evidence');
  assert.equal((await submit(['cat-b5ddoo9l', o.thread, 'other'], [next])).status, 409);
  assert.equal((await submit(turn, [next], 'stale')).status, 409);
  assert.deepEqual(await submit(turn, [carry, next]), { ok: true, added: 1, updated: 1 });
  const view = await f.http('GET', undefined, { view: 'exp', pick: `obj:${o.id}`, expSec: 'hypotheses' });
  assert.equal(view.hypothesisRefresh.state, 'done');
  const stored = (await f.read()).experiments[o.id].hypotheses;
  assert.equal(stored.length, 2);
  assert.deepEqual([stored[0].id, stored[0].title, stored[0].archived], [original.id, 'Edited lookup', true]);
  assert.deepEqual(stored[0].refs, carry.refs);
  assert.equal(stored[1].source.via, 'refresh');
  assert.equal((await submit(turn, [next])).status, 409);

  const again = await requestRefresh();
  assert.notEqual(again.refreshId, request.refreshId);
  const event = { kind: 'execution_status', threadId: o.thread, executionId: 'refresh-cancelled' };
  await f.activation().deliver({ ...event, deliveryId: 'start-refresh-cancelled', state: 'started', replyTo: wakeups().at(-1).messageId });
  await f.activation().deliver({ ...event, deliveryId: 'finish-refresh-cancelled', state: 'settled', outcome: 'cancelled' });
  assert.equal((await f.read()).experiments[o.id].hypothesisRefresh.state, 'failed');
  const retry = await requestRefresh();
  const retryTurn = ['codex', o.thread, 'pool-retry'];
  await f.tool('task', {}, ...retryTurn);
  assert.deepEqual(await submit(retryTurn, [], retry.refreshId), { ok: true, added: 0, updated: 0 });

  const waiting = await requestRefresh();
  const staleTurn = ['codex', o.thread, 'pool-stale'];
  await f.tool('task', {}, ...staleTurn);
  await retain(f.storage, ownerKey('owner'), state => {
    state.experiments[o.id].hypothesisRefresh.requestedAt = Date.now() - 11 * 60_000;
  });
  const staleView = await f.http('GET', undefined, { view: 'exp', pick: `obj:${o.id}`, expSec: 'hypotheses' });
  assert.equal(staleView.hypothesisRefresh.state, 'stale');
  const replacement = await requestRefresh();
  assert.notEqual(replacement.refreshId, waiting.refreshId);
  assert.equal((await submit(staleTurn, [next], waiting.refreshId)).status, 409);
});

test('plan, collection, conclusion, discussion, and governance share project-defined cycle data blocks', async (t) => {
  const f = await fixture(t);
  const o = await f.create();
  assert.equal((await f.http('POST', { op: 'analystAdd', objective: o.id, catId: 'analyst', cats: [{ id: 'analyst', name: 'Analyst' }] })).status, 200);
  const blocks = name => ({ tables: [{ title: name, columns: [{ key: 'p', label: 'Point' }, { key: 'read', label: 'Observed', unit: 's' }], rows: [{ p: false, read: 0 }] }],
    kv: [{ label: 'Fixture', value: name }], refs: [{ label: 'Evidence', url: 'https://example.test/artifact' }] });
  const plan = { dataBlocks: blocks('Plan data'), seeds: [11], groups: [
    { id: 'control', label: 'Control', vars: { reportData: blocks('Collection data') }, control: true },
    { id: 'bad', label: 'Malformed display only', vars: { reportData: { refs: [{ label: 'Invalid URL', url: 'javascript:alert(1)' }] } } },
  ] };
  await f.initialize(o, plan);
  await execute(f, o);
  const ran = (await f.read()).experiments[o.id].rounds[0];
  assert.deepEqual(ran.runs[0].dataBlocks, blocks('Collection data'));
  assert.match(ran.runs[1].dataBlocksIssue, /HTTP/);
  assert.equal(ran.runs[1].error, null);
  assert.equal(ran.runs[1].metrics.score, 11);
  await f.tool('task', {}, 'cat-b5ddoo9l', o.thread);
  const badConclusion = await f.tool('conclude', { cycle: 1, verdict: 'tune', findings: ['Result'], dataBlocks: { bad: [] } }, 'cat-b5ddoo9l', o.thread);
  assert.match(badConclusion.error, /dataBlocks/);
  const conclusion = await f.tool('conclude', { cycle: 1, verdict: 'tune', findings: ['Result'], dataBlocks: blocks('Conclusion data') }, 'cat-b5ddoo9l', o.thread);
  assert.equal(conclusion.ok, true, JSON.stringify(conclusion));
  assert.ok((await f.tool('task', {}, 'analyst', o.thread)).analyze);
  const direction = await f.tool('propose', { cycle: 1, dataBlocks: { ...blocks('Discussion data'), refs: [{ label: 'Prior run', cycle: 1, group: 'control' }] },
    options: [{ k: 'queue', title: 'Tune queue', why: 'Reuse setup', kind: 'code', target: 'queue' }] }, 'analyst', o.thread);
  assert.equal(direction.ok, true, JSON.stringify(direction));
  assert.equal((await f.http('POST', { op: 'expDecide', objective: o.id, n: 1, pick: 'direction', directionId: 'queue' })).status, 200);
  await f.tool('task', {}, 'codex', o.thread);
  const version = await f.tool('version', { change: 'Tune queue', config: {}, dataBlocks: blocks('Governance data') }, 'codex', o.thread);
  assert.equal(version.ok, true, JSON.stringify(version));
  const status = await f.tool('status', { cycle: 1 }, 'codex', o.thread);
  const data = status.round.dataNodes;
  assert.deepEqual(Object.keys(data), ['prep', 'apply', 'collect', 'eval', 'discuss', 'gov']);
  assert.deepEqual(Object.values(data).filter(entries => entries.length).map(entries => entries[0].data.tables[0].title),
    ['Plan data', 'Collection data', 'Conclusion data', 'Discussion data', 'Governance data']);
  for (const [stage, expected] of [['prep', 'Plan data'], ['collect', 'Collection data'], ['eval', 'Conclusion data'], ['discuss', 'Discussion data'], ['gov', 'Governance data']]) {
    const view = await f.http('GET', undefined, { view: 'exp', pick: `obj:${o.id}`, selO: `${o.id}/v1>c1.${stage}`, expSec: 'execute' });
    assert.equal(view.nodeData[0]?.blocks?.tables[0].title, expected, stage);
    assert.equal(view.nodeData[0].blocks.tables[0].markdown, '| Point | Observed (s) |\n| :--- | :--- |\n| false | 0 |');
  }
});

async function queueBehindSlowRun(t) {
  const f = await fixture(t), blocker = await f.create({ repair: '0' });
  await f.initialize(blocker, { groups: [{ id: 'hold', label: 'Hold executor', vars: { holdForRelease: true } }], seeds: [1] });
  const hold = async () => {
    assert.equal((await f.http('POST', { op: 'runCycle', objective: blocker.id })).status, 200);
    await until(async () => (await readFile(join(f.project, 'starts'), 'utf8').catch(() => '')),
      x => x.split('\n').some(line => line.includes(blocker.id) && line.endsWith('hold-s1')), 'slow objective acquired global executor');
  };
  const release = () => writeFile(join(f.project, 'release-run'), 'ok');
  return { f, hold, release };
}

const skipTestPlan = {
  groups: [
    { id: 'control', label: 'Control', control: true, vars: { delta: 0 } },
    { id: 'change', label: 'Measured change', version: 'v2', vars: { delta: 8 } },
    { id: 'extra', label: 'Unmeasured change', vars: { delta: -4 } },
  ],
  order: 'balanced', seeds: [11, 23],
};

async function registerSkipTestVersion(f, o) {
  await retain(f.host.storage, ownerKey('owner'), state => {
    const d = state.experiments[o.id];
    d.versions.push({ ...d.versions[0], id: 'v2', parent: 'v1', current: false, status: 'proposed', vars: {} });
  });
}

test('group skip excludes unstarted arms and creates a separately confirmed rerun with fresh paired seeds', async (t) => {
  const { f, hold, release } = await queueBehindSlowRun(t), o = await f.create({ repair: '0' });
  await f.initialize(o, skipTestPlan);
  await registerSkipTestVersion(f, o);
  const { manualPromotionEvidence } = await import('../dist/promotion.js');
  const read = async () => (await f.read()).experiments[o.id];
  const post = (op, args = {}) => f.http('POST', { op, objective: o.id, ...args }, { project: f.project });
  const manager = { id: 'mgr', name: 'Manager' };
  assert.equal((await post('manager', { v: manager.id, cats: [manager] })).status, 200);
  await hold();
  assert.equal((await post('runCycle')).status, 200);
  const before = (await read()).rounds[0].plan;
  const input = { op: 'skipGroup', objectiveId: o.id, n: 1, group: 'extra', reason: 'Required fixture unavailable' };
  assert.equal((await f.tool('operate', input, 'codex', o.thread)).status, 403);
  assert.equal((await post('skipGroup', { n: 1, group: 'extra', reason: ' ' })).status, 400);
  const skipped = await f.tool('operate', input, manager.id, o.thread);
  assert.equal(skipped.ok, true);
  assert.equal(skipped.skipped.stage, 'manual');
  assert.equal(skipped.skipped.by, manager.name + '（受托）');
  assert.deepEqual((await f.tool('operate', input, manager.id, o.thread)).skipped, skipped.skipped);
  assert.equal((await post('rerunSkipped', { n: 1 })).status, 409);
  await release();
  let d = await until(read, x => x.rounds[0]?.state === 'evaluating');
  assert.deepEqual(d.rounds[0].plan, before);
  assert.deepEqual(d.rounds[0].runs.filter(r => r.group === 'extra').map(r => [r.state, r.attempts.length]), [['skipped', 0], ['skipped', 0]]);
  const outcome = await report(f, o, 'keep');
  assert.equal(outcome.comparison.groups.find(g => g.group === 'extra').eligible, false);
  assert.equal(outcome.comparison.groups.find(g => g.group === 'change').beatsControl, true);
  d = await read();
  assert.equal(manualPromotionEvidence(d, 'v2', 1, 'change')?.source.group, 'change');
  assert.equal(manualPromotionEvidence(d, 'v1', 1, 'extra'), null);
  await decide(f, o);
  const rerun = await f.tool('operate', { op: 'rerunSkipped', objectiveId: o.id, n: 1 }, manager.id, o.thread);
  assert.equal(rerun.ok, true, JSON.stringify(rerun));
  assert.deepEqual(rerun.plan.groups.map(g => g.id), ['control', 'extra']);
  assert.deepEqual(rerun.plan.seeds, [24, 25]);
  assert.equal(rerun.plan.explicitSeeds, true);
  assert.equal(rerun.plan.order, 'balanced');
  assert.ok(!rerun.plan.cycleVars);
  assert.deepEqual((await read()).rounds[0].plan, before);
  assert.equal((await post('runCycle')).status, 400);
  assert.equal((await read()).rounds.length, 1);
  assert.equal((await f.tool('operate', { op: 'prepConfirm', objectiveId: o.id, itemId: rerun.itemId }, manager.id, o.thread)).ok, true);
  assert.equal((await post('runCycle')).status, 200);
  d = await until(read, x => x.rounds[1]?.state === 'evaluating');
  assert.deepEqual(d.rounds[1].runs.map(r => [r.group, r.seed, r.state]), [
    ['control', 24, 'done'], ['extra', 24, 'done'], ['extra', 25, 'done'], ['control', 25, 'done'],
  ]);
  assert.deepEqual(d.rounds[0].plan, before);
});

test('group skip of control keeps only absolute evidence and renders experiment references unmeasured', async (t) => {
  const { f, hold, release } = await queueBehindSlowRun(t), o = await f.create({ repair: '0' });
  await f.initialize(o, skipTestPlan);
  await registerSkipTestVersion(f, o);
  const read = async () => (await f.read()).experiments[o.id];
  const post = (op, args = {}) => f.http('POST', { op, objective: o.id, ...args }, { project: f.project });
  await hold();
  assert.equal((await post('runCycle')).status, 200);
  assert.equal((await post('skipGroup', { n: 1, group: 'control', reason: 'Control unavailable' })).status, 200);
  await release();
  await until(read, x => x.rounds[0]?.state === 'evaluating');
  const task = await f.tool('task', {}, 'cat-b5ddoo9l', o.thread);
  assert.match(task.evaluate.next, /仅评估绝对读数/);
  const result = await report(f, o, 'keep');
  assert.equal(result.comparison.absoluteOnly, true);
  assert.equal(result.comparison.comparable, false);
  assert.ok(result.comparison.groups.every(g => !g.eligible && !g.beatsControl));
  assert.equal(result.confirmation, null);
  assert.equal((await post('promote', { version: 'v2', cycle: 1, group: 'change', note: 'Attempt without control' })).status, 409);
  const pool = await post('hypothesis', { title: 'Source group was skipped', refs: [{ kind: 'experiment', cycle: 1, group: 'control' }] });
  assert.equal(pool.status, 200);
  const status = await f.tool('status', { objectiveId: o.id }, 'codex', o.thread);
  const ref = status.hypotheses.find(h => h.title === 'Source group was skipped').referenceViews[0].conclusion;
  assert.equal(ref.state, 'skipped');
  assert.equal(ref.verdict, null); assert.equal(ref.rejectionReason, null); assert.deepEqual(ref.metrics, []);
  const view = await f.http('GET', undefined, { project: f.project, pick: 'obj:' + o.id, view: 'exp', expSec: 'hypotheses' });
  assert.equal(view.hypotheses.find(h => h.title === 'Source group was skipped').refLinks[0].unmeasured, true);
  assert.match(view.hypothesisMatrix.args[0], /Source group was skipped · 未测/);
  assert.match(view.hypothesisMatrix.args[1], /Source group was skipped · Unmeasured/);
});

test('group skip of every arm closes the cycle without dispatch, evaluation, or budget use', async (t) => {
  const { f, hold, release } = await queueBehindSlowRun(t), o = await f.create();
  await f.initialize(o, plan({ delta: 4 }));
  const post = (op, args = {}) => f.http('POST', { op, objective: o.id, ...args }, { project: f.project });
  await hold();
  assert.equal((await post('runCycle')).status, 200);
  for (const group of ['control', 'change']) assert.equal((await post('skipGroup', { n: 1, group, reason: 'No lease' })).status, 200);
  const d = (await f.read()).experiments[o.id];
  assert.equal(d.rounds[0].state, 'aborted');
  assert.equal(d.rounds[0].aborted.allSkipped, true);
  assert.equal(d.objective.state, 'paused');
  assert.equal(d.objective.budget.used, 0);
  assert.equal(d.rounds[0].evalAskedAt, undefined);
  assert.equal((await post('rerunSkipped', { n: 1 })).status, 200);
  await release();
  assert.doesNotMatch(await readFile(join(f.project, 'starts'), 'utf8'), new RegExp(o.id));
});

test('group skip rejects formal attempts in progress, pending retry, or already failed', async (t) => {
  const f = await fixture(t), o = await f.create({ repair: '0' });
  await f.initialize(o, plan({ fail: 'always' }));
  const post = (op, args = {}) => f.http('POST', { op, objective: o.id, ...args }, { project: f.project });
  const { canSkipGroup } = await import('../dist/groups.js');
  const retry = { state: 'queued', group: 'change', start: null, attempts: [{ error: { kind: 'env' } }] };
  assert.equal(canSkipGroup({ state: 'running', runs: [retry] }, 'change'), false);
  const round = await execute(f, o);
  assert.ok(round.runs.some(r => r.group === 'change' && r.state === 'failed'));
  assert.equal((await post('skipGroup', { n: 1, group: 'change', reason: 'After formal failure' })).status, 409);
  const slow = await f.create({ repair: '0' });
  await f.initialize(slow, { groups: [{ id: 'hold', label: 'Hold executor', vars: { holdForRelease: true } }], seeds: [1] });
  assert.equal((await post('abortCycle', { reason: 'manual' })).status, 409);
  assert.equal((await f.http('POST', { op: 'runCycle', objective: slow.id })).status, 200);
  await until(async () => await readFile(join(f.project, 'starts'), 'utf8'), x => x.split('\n').some(line => line.includes(slow.id) && line.endsWith('hold-s1')));
  assert.equal((await f.http('POST', { op: 'skipGroup', objective: slow.id, n: 1, group: 'hold', reason: 'During an attempt' })).status, 409);
  await writeFile(join(f.project, 'release-run'), 'ok');
});

test('a repaired execution can qualify for a higher tier while historical adoption uses the measured revision', async t => {
  const f = await fixture(t), o = await f.create({ repair: '0' });
  const commit = (name) => {
    git(f.project, 'add', name);
    git(f.project, 'commit', '-m', name);
    return git(f.project, 'rev-parse', 'HEAD');
  };
  await writeFile(join(f.project, '.gitignore'), 'runs/\nplugin-data/\nstarts\nactive-run/\n');
  git(f.project, 'init', '-b', 'main');
  git(f.project, 'config', 'user.name', 'Fixture');
  git(f.project, 'config', 'user.email', 'fixture@example.invalid');
  git(f.project, 'add', '.');
  git(f.project, 'commit', '-m', 'Baseline fixture');
  const original = git(f.project, 'rev-parse', 'HEAD');
  await writeFile(join(f.project, 'instrument-v1.txt'), 'first instrument repair');
  const repaired = commit('instrument-v1.txt');
  const specification = { tiers: [
    { id: 'screen', label: 'Screen', requireControl: false, seedPolicy: 'fixed', requireCycleVars: false },
    { id: 'confirm', label: 'Confirm', requireControl: true, seedPolicy: 'fresh', requireCycleVars: false, promoteFrom: 'screen' },
  ] };
  const made = await f.http('POST', { op: 'hypothesis', objective: o.id, title: 'Delta improves score' });
  const screened = { tier: 'screen', hypothesisIds: [made.hypothesisId], skipControl: true,
    groups: [{ id: 'change', label: 'Treatment', vars: { delta: 1 } }], seeds: [91] };
  await f.initialize(o, screened, { specification });
  await retain(f.storage, ownerKey('owner'), state => Object.assign(state.experiments[o.id].versions[0], {
    commit: original,
    revisions: [{ rev: 1, kind: 'execution', commit: repaired }],
  }));
  const round = await execute(f, o);
  assert.deepEqual(round.executionRevisions, { v1: 1 });
  assert.equal(round.runs[0].env.commit, repaired);
  await report(f, o, 'keep');
  const confirm = { ...screened, tier: 'confirm', skipControl: false, seeds: [92] };
  assert.equal((await f.http('POST', { op: 'expDecide', objective: o.id, n: 1, pick: 'same' })).status, 200);
  assert.equal((await f.http('POST', { op: 'initStepRefresh', objective: o.id, k: 'design' })).status, 200);
  await f.prepare(o, confirm, { specification });
  const confirmation = await execute(f, o);
  assert.ok(confirmation.runs.every(run => run.state === 'done' && run.env.commit === repaired));
  await report(f, o, 'keep');

  const state = await f.read(), d = state.experiments[o.id], version = d.versions[0];
  const { tierEvidence } = await import('../dist/tiers.js');
  const { manualPromotionEvidence } = await import('../dist/promotion.js');
  const { act } = await import('../dist/actions.js');
  delete d.candidate;
  version.status = 'proposed';
  await writeFile(join(f.project, 'instrument-v2.txt'), 'second instrument repair');
  version.revisions.push({ rev: 2, kind: 'execution', commit: commit('instrument-v2.txt') });
  assert.deepEqual(tierEvidence(d, d.rounds[1].plan, 'screen'), []);
  assert.equal(manualPromotionEvidence(d, 'v1', 2, 'change')?.source.cycle, 2);
  const result = act(state, { op: 'promote', objective: o.id, version: 'v1', cycle: 2, group: 'change', note: 'Adopt the measured treatment' }, { project: f.project }, Date.now());
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(d.versions.at(-1).executionBaseCommit, repaired);
  assert.equal(d.rounds[1].runs.find(run => run.group === 'change').env.commit, repaired);
});

test('group skip tier evidence requires a measured control and all remaining runs, including slice guards', async () => {
  const { tierEvidence } = await import('../dist/tiers.js');
  const screening = { id: 'screen', label: 'Screen', requireControl: false, seedPolicy: 'fresh', requireCycleVars: false };
  const adoption = { ...screening, id: 'adopt', label: 'Adopt', requireControl: true, promoteFrom: 'screen' };
  const metrics = { version: 'E1', items: [], slices: [{ id: 'series', stats: [{ id: 'guard', dir: 'up', threshold: 1 }] }] };
  const version = { id: 'v1', config: {}, vars: {} };
  const groups = [{ id: 'control', control: true, version: 'v1', vars: {} }, { id: 'treatment', version: 'v1', vars: { delta: 1 } }, { id: 'extra', version: 'v1', vars: { delta: 2 } }];
  const plan = { tier: 'screen', groups, seeds: [1], tierRule: screening, hypothesisIds: ['h1'] };
  const target = { ...plan, tier: 'adopt', groups: [groups[1]] };
  const passed = (group) => ({ group: group.id, seed: 1, state: 'done', evidence: true,
    parameters: executionParameters(version, group, plan, group.vars, null), slices: { series: [{ at: 1, values: { guard: 2 } }] } });
  const skipped = { stage: 'manual', reason: 'Missing fixture', by: 'owner', at: 1 };
  const round = { n: 1, tier: 'screen', plan, hypothesisIds: ['h1'], metrics, state: 'done',
    skipped: { extra: skipped }, runs: [passed(groups[0]), passed(groups[1]), { state: 'skipped', group: 'extra', seed: 1 }],
    report: { verdict: 'keep', compare: { groups: [{ group: 'treatment', eligible: true, beatsControl: true }] } } };
  const d = { rounds: [round], versions: [version], metrics, objective: { currentVersion: 'v1' }, policy: { tiers: [screening, adoption] } };
  assert.deepEqual(tierEvidence(d, target, 'screen'), [1]);
  round.skipped.control = skipped;
  assert.deepEqual(tierEvidence(d, target, 'screen'), []);
  delete round.skipped.control;
  round.runs[0].state = 'failed';
  assert.deepEqual(tierEvidence(d, target, 'screen'), []);
});

test('group skip settles interrupted cycles with no remaining work, including snapshots already skipped', async (t) => {
  const { f, hold } = await queueBehindSlowRun(t);
  const pending = await f.create({ repair: '0' });
  const previouslySkipped = await f.create({ repair: '0' });
  const post = (o, op, args = {}) => f.http('POST', { op, objective: o.id, ...args }, { project: f.project });
  for (const o of [pending, previouslySkipped]) {
    await f.initialize(o, { groups: [{ id: 'extra', label: 'Extra', vars: {} }], seeds: [1] });
  }
  await hold();
  for (const o of [pending, previouslySkipped]) assert.equal((await post(o, 'runCycle')).status, 200);
  // Persist the boundary where the control result was saved before the executor claimed the next arm.
  await retain(f.storage, ownerKey('owner'), state => {
    const now = Date.now();
    for (const o of [pending, previouslySkipped]) {
      const round = state.experiments[o.id].rounds[0];
      const [control, extra] = round.runs;
      Object.assign(control, { state: 'done', start: now - 100, end: now, evidence: true, metrics: { score: 1 } });
      if (o === previouslySkipped) {
        round.skipped = { extra: { stage: 'manual', reason: 'No lease', by: 'Owner', at: now } };
        Object.assign(extra, { state: 'skipped', end: now, retryable: false, evidence: false });
      }
    }
  });
  await f.activation().stop();
  f.start();
  await f.http('GET', undefined, { view: 'exp', project: f.project, pick: `obj:${pending.id}` });
  const read = async (o) => (await f.read()).experiments[o.id];
  const before = (await read(pending)).rounds[0];
  assert.equal(before.state, 'interrupted');
  assert.deepEqual(before.runs.map(run => run.state), ['done', 'failed']);
  assert.equal(before.runs[1].retryable, true);
  assert.equal(before.runs[1].error.step, 'restart');
  assert.equal((await read(previouslySkipped)).rounds[0].state, 'interrupted');

  const skipped = await post(pending, 'skipGroup', { n: 1, group: 'extra', reason: 'No lease' });
  assert.equal(skipped.status, 200);
  assert.equal(skipped.state, 'evaluating');
  assert.equal((await post(previouslySkipped, 'runCycle')).status, 200);
  for (const o of [pending, previouslySkipped]) {
    const d = await read(o);
    assert.equal(d.rounds.length, 1);
    assert.equal(d.rounds[0].state, 'evaluating');
    assert.deepEqual(d.rounds[0].runs.map(run => run.state), ['done', 'skipped']);
    assert.equal(d.objective.budget.used, 1);
    assert.equal(f.sends.filter(send => send.threadId === o.thread && send.wake && textOf(send).includes('第 1 周期跑完')).length, 1);
    const view = await f.http('GET', undefined, { view: 'exp', project: f.project, pick: `obj:${o.id}`, expSec: 'execute', selO: `${o.id}/v1>c1.collect` });
    assert.equal(view.cycle.collectSummary.progressText, '1/1');
    assert.equal(view.cycle.collectSummary.skipped, 1);
  }
});

test('group skip preserves a later negative veto from absolute measurements of the same version', async () => {
  const { manualPromotionEvidence } = await import('../dist/promotion.js');
  const groups = [{ id: 'control', control: true, version: 'v1', vars: {} }, { id: 'change', version: 'v2', vars: {} }];
  const first = { n: 1, state: 'done', plan: { groups, seeds: [1] }, report: { verdict: 'keep' },
    runs: groups.map(group => ({ group: group.id, seed: 1, state: 'done', evidence: true })) };
  const skipped = { stage: 'manual', reason: 'Control unavailable', by: 'Owner', at: 1 };
  const later = { n: 2, state: 'done', plan: { groups, seeds: [2] }, skipped: { control: skipped },
    runs: [{ group: 'control', seed: 2, state: 'skipped' }, { group: 'change', seed: 2, state: 'done', evidence: true }] };
  const d = { versions: [{ id: 'v2', config: {}, vars: {} }], metrics: { version: 'E1', items: [] }, rounds: [first, later] };
  later.report = { verdict: 'keep' };
  assert.equal(manualPromotionEvidence(d, 'v2', 1, 'change')?.source.cycle, 1);
  assert.equal(manualPromotionEvidence(d, 'v2', 2, 'change'), null);
  for (const report of [{ verdict: 'rollback' }, { verdict: 'sunset' }, { verdict: 'keep', disposition: 'dead_end' }]) {
    later.report = report;
    assert.equal(manualPromotionEvidence(d, 'v2', 1, 'change'), null, JSON.stringify(report));
  }
});

test('quick checks validate the plan timeout and reject Host-managed overrides', async () => {
  const { validPlan } = await import('../dist/cycles.js');
  const base = plan();
  for (const timeoutSec of [30, 900]) assert.equal(validPlan({ ...base, quick: { vars: {}, timeoutSec } }), true);
  for (const quick of [null, { timeoutSec: 60 }, { vars: [], timeoutSec: 60 }, ...[29, 901, 30.1, '30'].map(timeoutSec => ({ vars: {}, timeoutSec }))]) {
    assert.equal(validPlan({ ...base, quick }), false);
  }
  for (const key of ['seed', 'tier', 'reservedSeeds', 'pairedPlan']) {
    assert.equal(validPlan({ ...base, quick: { vars: { [key]: 1 }, timeoutSec: 60 } }), false);
  }
  assert.equal(validPlan(base), true);
});

test('quick checks run all groups before formal work and never enter the comparison or attachments', async t => {
  const f = await fixture(t), o = await f.create();
  const groups = [
    { id: 'control', label: 'Control', control: true, vars: {} },
    { id: 'change', label: 'Change', vars: { delta: 10 } },
    { id: 'bad', label: 'Broken quick check', vars: { failQuick: true } },
  ];
  await writeFile(join(f.project, 'quick-scenario.mjs'), `
import {readFile,writeFile,appendFile} from 'node:fs/promises';
const [configPath,run]=process.argv.slice(2), config=JSON.parse(await readFile(configPath,'utf8'));
await appendFile('trace.jsonl',JSON.stringify({run,config})+'\\n');
if(config.quickOnly && config.failQuick) await writeFile(run+'/metrics.json','{"metrics":{}}');
else await writeFile(run+'/metrics.json',JSON.stringify({metrics:{score:config.delta||1},...(config.quickOnly ? {dataBlocks:{kv:[{label:'Smoke only',value:500}]}} : {})}));
`);
  f.commands.submit = 'node quick-scenario.mjs {config} {run}';
  const declaration = { vars: { quickOnly: true, delta: 500, lease: 'quick' }, timeoutSec: 30 };
  await f.initialize(o, { groups, order: 'balanced', seeds: [11, 23], quick: declaration });
  assert.equal((await f.http('POST', { op: 'cycleVars', objective: o.id, vars: { lease: 'bound' } })).ok, true);
  const r = await execute(f, o);
  const trace = (await readFile(join(f.project, 'trace.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);
  assert.deepEqual(trace.map(({ run }) => basename(run)), ['control', 'change', 'bad', 'control-s11', 'change-s11', 'change-s23', 'control-s23']);
  assert.ok(trace.every(({ config }) => config.lease === 'bound'));
  assert.ok(trace.slice(0, 3).every(({ run, config }) => run.includes('/quick/') && config.delta === 500 && config.seed === 11 && !config.pairedPlan));
  assert.ok(trace.slice(3).every(({ config }) => !config.quickOnly && config.pairedPlan?.every(run => run.group !== 'bad')));
  assert.deepEqual(Object.values(r.quick).map(run => run.state), ['done', 'done', 'failed']);
  assert.match(r.skipped.bad.reason, /missing metrics/);
  assert.equal(r.skipped.bad.stage, 'quick');
  assert.ok(Object.values(r.quick).every(run => !run.metrics && !run.parameters && !run.dataBlocks && !run.evidence));
  assert.ok(r.runs.filter(run => run.group === 'bad').every(run => run.state === 'skipped' && run.attempts.length === 0));
  assert.deepEqual(r.plan.quick, declaration);
  const result = await report(f, o, 'keep');
  assert.deepEqual(result.comparison.groups.map(g => [g.group, g.mean]), [['control', 1], ['change', 10], ['bad', null]]);
  const status = await f.tool('status', { cycle: 1 }, 'codex', o.thread);
  assert.equal(status.round.quick.bad.state, 'failed');
  assert.equal(status.round.skipped.bad.stage, 'quick');
  assert.deepEqual(status.round.dataNodes.collect, []);
});

test('quick checks that all fail end the cycle without formal attempts, repair, evaluation or budget', async t => {
  const f = await fixture(t), o = await f.create();
  await f.initialize(o, { ...plan(), quick: { vars: { fail: 'always' }, timeoutSec: 30 } });
  assert.equal((await f.http('POST', { op: 'runCycle', objective: o.id })).status, 200);
  const d = (await until(f.read, s => s.experiments[o.id].rounds[0]?.state === 'aborted')).experiments[o.id];
  const r = d.rounds[0];
  assert.equal(r.aborted.allSkipped, true);
  assert.equal(d.objective.budget.used, 0);
  assert.equal(d.versionRequest, undefined);
  assert.equal(r.evalAskedAt, undefined);
  assert.ok(r.runs.every(run => run.state === 'skipped' && run.attempts.length === 0));
  assert.ok(Object.values(r.quick).every(run => run.state === 'failed'));
  assert.equal((await readFile(join(f.project, 'starts'), 'utf8')).trim().split('\n').length, 2);
});

test('quick check abort cancels its remote job and leaves all formal runs unstarted', async t => {
  const f = await fixture(t), o = await f.create();
  Object.assign(f.commands, asyncExecutor, { get: 'printf \'{"state":"running"}\\n\'' });
  await f.initialize(o, { ...plan(), quick: { vars: {}, timeoutSec: 30 } });
  const post = (op, args = {}) => f.http('POST', { op, objective: o.id, ...args });
  assert.equal((await post('runCycle')).status, 200);
  const active = (await until(f.read, s => s.experiments[o.id].rounds[0]?.quick.control.jobId)).experiments[o.id].rounds[0];
  assert.ok(active.runs.every(run => run.state === 'waitingQuick'));
  assert.equal((await post('abortCycle', { reason: 'manual' })).ok, true);
  const r = (await until(f.read, s => s.experiments[o.id].rounds[0]?.state === 'aborted')).experiments[o.id].rounds[0];
  assert.equal(r.quick.control.cancelResult.status, 'cancelled');
  assert.equal(r.quick.control.jobId, undefined);
  assert.equal((await readFile(join(r.quick.control.directory, 'cancelled'), 'utf8')).trim(), active.quick.control.jobId);
  assert.equal(r.quick.change.state, 'cancelled');
  assert.ok(r.runs.every(run => run.state === 'cancelled' && run.start === null && !run.evidence));
  assert.equal(r.evalAskedAt, undefined);
});

test('quick check restart preserves a job acknowledged during stop and resumes without resubmitting', async t => {
  const f = await fixture(t), o = await f.create();
  Object.assign(f.commands, asyncExecutor, { submit: 'touch {run}/submitting; sleep 0.4; ' + asyncExecutor.submit });
  delete f.commands.cancel;
  await f.initialize(o, {
    groups: [{ id: 'control', label: 'Control', control: true, vars: {} }], seeds: [1], quick: { vars: {}, timeoutSec: 30 },
  });
  assert.equal((await f.http('POST', { op: 'runCycle', objective: o.id })).status, 200);
  const directory = join(f.project, 'runs', o.id, '1', 'quick', 'control');
  await until(() => access(join(directory, 'submitting')).then(() => true, () => false), Boolean, 'quick submit awaiting acknowledgement');
  assert.equal((await f.read()).experiments[o.id].rounds[0].quick.control.jobId, undefined);
  await f.activation().stop();
  const stopped = (await f.read()).experiments[o.id].rounds[0];
  assert.equal(stopped.quick.control.jobId, 'job with spaces;literal');
  assert.equal(stopped.runs[0].state, 'waitingQuick');
  f.start();
  const r = (await until(f.read, s => s.experiments[o.id].rounds[0]?.state === 'evaluating')).experiments[o.id].rounds[0];
  assert.equal(r.quick.control.state, 'done');
  assert.equal(r.quick.control.jobId, undefined);
  assert.equal((await readFile(join(directory, 'submits'), 'utf8')).trim(), '1');
  assert.equal(r.runs[0].state, 'done');
  assert.equal((await readFile(join(r.runs[0].directory, 'submits'), 'utf8')).trim(), '1');
});

test('quick check timeout cancels or retains the exact remote job before another submission', async t => {
  for (const unconfirmed of [false, true]) await t.test(unconfirmed ? 'retain, pause and confirm' : 'cancel and continue', async t => {
    const f = await fixture(t), o = await f.create();
    const realNow = Date.now.bind(Date);
    let offset = 0;
    t.mock.method(Date, 'now', () => realNow() + offset);
    // Only the control quick check stays active. Formal and other quick jobs use the normal collector.
    Object.assign(f.commands, asyncExecutor, {
      get: `case {run} in */quick/control) printf '{"state":"running"}\\n' ;; *) ${asyncExecutor.get} ;; esac`,
      ...(unconfirmed ? { cancel: 'exit 1' } : {}),
    });
    await f.initialize(o, { ...plan(), quick: { vars: {}, timeoutSec: 30 } });
    const post = (op, args = {}) => f.http('POST', { op, objective: o.id, ...args });
    assert.equal((await post('runCycle')).status, 200);
    const started = (await until(f.read, s => s.experiments[o.id].rounds[0]?.quick.control.jobId)).experiments[o.id].rounds[0];
    offset = 31_000;
    let d = (await until(f.read, s => s.experiments[o.id].rounds[0]?.state === (unconfirmed ? 'interrupted' : 'evaluating'))).experiments[o.id];
    const control = d.rounds[0].quick.control;
    assert.equal(d.rounds[0].skipped.control.stage, 'quick');
    assert.match(d.rounds[0].skipped.control.reason, /30 seconds/);
    assert.equal(control.cancelResult.status, unconfirmed ? 'failed' : 'cancelled');
    if (unconfirmed) {
      assert.equal(d.objective.state, 'paused');
      assert.equal(control.jobId, started.quick.control.jobId);
      await assert.rejects(access(join(f.project, 'runs', o.id, '1', 'quick', 'change', 'submits')), { code: 'ENOENT' });
      assert.ok(d.rounds[0].runs.every(run => run.start === null));
      assert.equal((await post('confirmCleanup', { n: 1, runId: control.id, jobId: control.jobId, note: 'Scheduler confirmed the job stopped' })).ok, true);
      assert.equal((await post('life', { action: 'resume' })).ok, true);
      assert.equal((await post('runCycle')).ok, true);
      d = (await until(f.read, s => s.experiments[o.id].rounds[0]?.state === 'evaluating')).experiments[o.id];
    }
    assert.equal(d.rounds[0].quick.control.jobId, undefined);
    assert.equal(d.rounds[0].quick.change.state, 'done');
    assert.ok(d.rounds[0].runs.some(run => run.group === 'change' && run.state === 'done'));
    assert.ok(d.rounds[0].runs.filter(run => run.group === 'control').every(run => run.state === 'skipped'));
    assert.equal((await report(f, o, 'keep')).comparison.absoluteOnly, true);
  });
});

test('quick check cancels after four retryable polling failures without orphan cleanup on the next group', async t => {
  const f = await fixture(t), o = await f.create();
  Object.assign(f.commands, asyncExecutor, {
    get: `case {run} in */quick/control) printf 'poll\\n' >> {run}/poll-errors; printf '{"retryable":true}\\n'; exit 255 ;; *) ${asyncExecutor.get} ;; esac`,
  });
  await f.initialize(o, { ...plan({ delta: 1 }), seeds: [11], quick: { vars: {}, timeoutSec: 30 } });
  const r = await execute(f, o);
  const control = r.quick.control;
  assert.equal(control.state, 'failed');
  assert.match(control.error.raw, /4 consecutive poll failures/);
  assert.ok(control.end - control.start < 30_000);
  assert.deepEqual((await readFile(join(control.directory, 'poll-errors'), 'utf8')).trim().split('\n'), Array(4).fill('poll'));
  assert.equal(control.cancelResult?.status, 'cancelled');
  assert.equal(control.jobId, undefined);
  assert.equal((await readFile(join(control.directory, 'cancelled'), 'utf8')).trim(), 'job with spaces;literal');
  assert.equal(r.skipped.control.stage, 'quick');
  assert.equal(r.quick.change.state, 'done');
  assert.deepEqual(r.runs.map(run => [run.group, run.state]), [['control', 'skipped'], ['change', 'done']]);
});

test('thread rebinding blocks in-flight hypothesis refreshes and undelivered agent requests', async t => {
  const f = await fixture(t), o = await f.create();
  f.threads.push({ id: 'target', projectRef: f.project, lastActiveAt: 200, title: 'Target' });
  await f.initialize(o);
  const post = (op, args = {}) => f.http('POST', { op, objective: o.id, ...args });
  const move = () => post('rebindThread', { threadMode: 'thread:target' });
  const panel = () => f.http('GET', undefined, { view: 'exp', pick: `obj:${o.id}`, thread: o.thread });
  assert.ok((await panel()).threadPicker.options.length);
  const refresh = await post('refreshHypotheses');
  assert.equal(refresh.status, 200);
  assert.ok(f.sends.some(send => send.threadId === o.thread && send.wake && textOf(send).includes('刷新假设池')));
  // An already delivered wake without a host lifecycle acknowledgement is still pending.
  assert.equal((await panel()).threadPicker, undefined);
  assert.equal((await move()).status, 409);
  assert.equal((await f.read()).experiments[o.id].objective.thread, o.thread);

  const member = (await f.read()).experiments[o.id].hypothesisRefresh.member;
  const turn = 'refresh-before-thread-move';
  assert.equal((await f.tool('task', {}, member, o.thread, turn)).hypothesisRefresh.id, refresh.refreshId);
  assert.equal((await f.tool('submit', { step: 'hypotheses', refreshId: refresh.refreshId, hypotheses: [] }, member, o.thread, turn)).ok, true);

  await retain(f.storage, ownerKey('owner'), state => {
    state.outbox.push({ id: 'undelivered-agent', kind: 'agent', objective: o.id, thread: o.thread, member, action: 'direction' });
  });
  assert.equal((await panel()).threadPicker, undefined);
  assert.equal((await move()).status, 409);
  assert.deepEqual(f.unsubscriptions, []);
  await retain(f.storage, ownerKey('owner'), state => {
    state.outbox = state.outbox.filter(entry => entry.id !== 'undelivered-agent');
  });
  assert.ok((await panel()).threadPicker.options.length);
  assert.equal((await move()).status, 200);
  assert.equal((await f.read()).experiments[o.id].objective.thread, 'target');
});

test('experiment preparation is visible while quick checks run and routes blockers to governance after cleanup', async t => {
  const f = await fixture(t), o = await f.create();
  Object.assign(f.commands, asyncExecutor, { get: 'printf \'{"state":"running"}\\n\'' });
  await f.initialize(o, { ...plan(), quick: { vars: {}, timeoutSec: 30 } });
  const post = (op, args = {}) => f.http('POST', { op, objective: o.id, ...args });
  const page = async (stage) => f.http('GET', undefined, { view: 'exp', pick: `obj:${o.id}`, expSec: 'execute',
    ...(stage ? { selO: `${o.id}/v1>c1.${stage}` } : {}) });
  const upcoming = await page();
  assert.match(upcoming.nextPreparation.table.args[1], /Group \| Role \| Version/);
  assert.equal(upcoming.nextPreparation.quick, 30);
  assert.equal((await post('runCycle')).ok, true);
  const active = (await until(f.read, s => s.experiments[o.id].rounds[0]?.quick.control.jobId)).experiments[o.id].rounds[0];
  const prep = await page();
  assert.equal(prep.step, 'prep');
  assert.equal(prep.detailStage, 'prep');
  assert.equal(prep.cycle.stage.role, 'prepare');
  assert.equal(prep.cycle.stage.state, 'running');
  assert.deepEqual(prep.cycle.stage.owners.map(owner => owner.id), ['codex']);
  assert.equal(prep.cycle.preparation.canGovern, true);
  assert.equal(prep.cycle.quickRows[0].state, 'running');
  assert.deepEqual(prep.versions[0].steps.map(step => step.k), ['cyclePrep', 'apply', 'collect', 'eval', 'discuss', 'gov']);
  assert.equal((await post('governPreparation', { n: 1, fixKind: 'execution', note: '' })).status, 400);
  assert.equal((await post('governPreparation', { n: 1, fixKind: 'execution', note: 'Quick service cannot start' })).ok, true);
  const d = (await until(f.read, s => s.experiments[o.id].versionRequest?.repair?.preparation)).experiments[o.id];
  const round = d.rounds[0];
  assert.equal(round.state, 'repairing');
  assert.equal(round.prepGovernance.note, 'Quick service cannot start');
  assert.equal(d.objective.budget.used, 0);
  assert.equal(round.evalAskedAt, undefined);
  assert.equal(round.quick.control.jobId, undefined);
  assert.equal((await readFile(join(round.quick.control.directory, 'cancelled'), 'utf8')).trim(), active.quick.control.jobId);
  assert.ok(round.runs.every(run => run.state === 'cancelled' && run.start === null));
  const buffered = await page('prep');
  assert.equal(buffered.cycle.preparation.governance.note, 'Quick service cannot start');
  assert.equal(buffered.versions[0].steps.find(step => step.k === 'apply').result, 'skipped');
  assert.equal(buffered.versions[0].steps.find(step => step.k === 'collect').result, 'skipped');
  assert.equal((await post('governPreparation', { n: 1, fixKind: 'execution', note: 'Again' })).status, 409);
  const task = await f.tool('task', {}, 'codex', o.thread);
  assert.equal(task.version.repair.preparation, true);
  assert.equal(task.version.direct, true);
  assert.deepEqual(await f.tool('version', { cannot: 'Needs a different executor' }, 'codex', o.thread), { ok: true, returned: true });
  const ended = (await f.read()).experiments[o.id];
  assert.equal(ended.rounds[0].state, 'aborted');
  assert.equal(ended.rounds[0].evalAskedAt, undefined);
  assert.equal(ended.objective.budget.used, 0);
  assert.equal(ended.objective.state, 'paused');
});

test('preparation execution repair follows the failed control checkout instead of the tested version', async t => {
  const f = await fixture(t);
  await writeFile(join(f.project, '.gitignore'), 'runs/\nplugin-data/\nstarts\nactive-run/\nattempts-*\n');
  git(f.project, 'init', '-b', 'main');
  git(f.project, 'config', 'user.name', 'Fixture');
  git(f.project, 'config', 'user.email', 'fixture@example.invalid');
  const commitAll = (message) => {
    git(f.project, 'add', '.');
    git(f.project, 'commit', '-m', message);
    return git(f.project, 'rev-parse', 'HEAD');
  };
  const control = commitAll('Baseline fixture');
  await writeFile(join(f.project, 'candidate.txt'), 'Candidate');
  const candidate = commitAll('Candidate');
  const o = await f.create();
  f.commands.submit = 'if [ {version} = v1 ] && [ ! -f probe-fix.txt ]; then exit 7; fi; ' + f.commands.submit;
  await f.initialize(o, { ...plan({ delta: 1 }), seeds: [11], quick: { vars: {}, timeoutSec: 30 } });
  await retain(f.storage, ownerKey('owner'), state => {
    const d = state.experiments[o.id];
    d.versions[0].commit = control;
    d.versions.push({ id: 'v2', parent: 'v1', commit: candidate, config: {}, status: 'proposed', change: 'Candidate' });
    d.upcoming.groups = d.upcoming.groups.map(group => group.control
      ? group : { ...group, version: 'v2', vars: { ...group.vars, holdForRelease: true } });
  });
  const post = (op, args = {}) => f.http('POST', { op, objective: o.id, ...args });
  assert.equal((await post('runCycle')).ok, true);
  const failed = (await until(f.read, state => state.experiments[o.id].rounds[0]?.quick?.control?.state === 'failed')).experiments[o.id].rounds[0];
  assert.equal(failed.version, 'v2');
  assert.equal((await post('governPreparation', { n: 1, fixKind: 'execution', note: 'Control checkout probe is broken' })).ok, true);
  await until(f.read, state => state.experiments[o.id].versionRequest?.repair?.preparation);
  const task = await f.tool('task', {}, 'codex', o.thread);
  assert.deepEqual(task.version.repair.failures.map(failure => failure.group), ['control']);
  assert.equal(task.version.executionBase.version, 'v1');
  assert.equal(task.version.executionBase.commit, control);
  git(f.project, 'checkout', '--detach', control);
  await writeFile(join(f.project, 'probe-fix.txt'), 'Fix');
  const fix = commitAll('Fix control probe');
  assert.deepEqual(await f.tool('version', { change: 'Fix control probe', commit: fix, config: {} }, 'codex', o.thread),
    { ok: true, version: 'v1', revision: 1 });
  const d = (await f.read()).experiments[o.id];
  assert.equal(d.versions[0].revisions[0].commit, fix);
  assert.equal(d.versions[1].revisions, undefined);
  assert.deepEqual(d.upcoming.groups.map(group => group.version), ['v1', 'v2']);
});

test('preparation governance waits for a tracked quick job and can resume without a job ID', async t => {
  for (const tracked of [true, false]) await t.test(tracked ? 'requires exact cleanup confirmation' : 'keeps the receipt and resumes', async t => {
    const f = await fixture(t), o = await f.create();
    Object.assign(f.commands, asyncExecutor, { get: 'printf \'{"state":"running"}\\n\'', cancel: 'false' });
    await f.initialize(o, { ...plan(), quick: { vars: {}, timeoutSec: 30 } });
    const post = (op, args = {}) => f.http('POST', { op, objective: o.id, n: 1, ...args });
    const govern = () => post('governPreparation', { fixKind: 'execution', note: 'Quick service cannot start' });
    assert.equal((await post('runCycle')).ok, true);
    await until(f.read, state => state.experiments[o.id].rounds[0]?.quick.control.jobId);
    assert.equal((await govern()).ok, true);
    const held = (await until(f.read, state => state.experiments[o.id].rounds[0].state === 'aborted')).experiments[o.id];
    const run = held.rounds[0].quick.control;
    assert.ok(run.jobId);
    assert.equal(held.versionRequest, undefined);
    assert.equal((await govern()).status, 409);
    if (!tracked) await retain(f.storage, ownerKey('owner'), state => {
      const saved = state.experiments[o.id].rounds[0].quick.control;
      delete saved.jobId;
      saved.cancelResult = { status: 'unconfirmed', at: Date.now() };
    });
    const confirmed = await post('confirmCleanup', { runId: run.id, jobId: run.jobId, note: 'Remote operator checked the worker' });
    assert.equal(confirmed.status, tracked ? 200 : 409);
    assert.equal((await govern()).state, 'repairing');
    const d = (await f.read()).experiments[o.id];
    assert.equal(d.versionRequest.repair.preparation, true);
    assert.equal(d.objective.budget.used, 0);
    assert.equal(d.rounds[0].quick.control.cancelResult.status, tracked ? 'externallyConfirmed' : 'unconfirmed');
  });
});

test('failed quick checks can transfer to a code change that records a new scientific version', async t => {
  const f = await fixture(t);
  await writeFile(join(f.project, '.gitignore'), 'runs/\nplugin-data/\nstarts\nactive-run/\n');
  git(f.project, 'init', '-b', 'main');
  git(f.project, 'config', 'user.name', 'Fixture');
  git(f.project, 'config', 'user.email', 'fixture@example.invalid');
  git(f.project, 'add', '.'); git(f.project, 'commit', '-m', 'Baseline fixture');
  const o = await f.create();
  await f.initialize(o, { ...plan(), quick: { vars: { fail: 'always' }, timeoutSec: 30 } });
  assert.equal((await f.http('POST', { op: 'runCycle', objective: o.id })).ok, true);
  await until(f.read, s => s.experiments[o.id].rounds[0]?.aborted?.allSkipped);
  assert.equal((await f.http('POST', { op: 'governPreparation', objective: o.id, n: 1, fixKind: 'code', note: 'Change tested code' })).state, 'repairing');
  const task = await f.tool('task', {}, 'codex', o.thread);
  assert.equal(task.version.direct, false);
  assert.equal(task.version.baseVersion, 'v1');
  const governance = () => f.http('GET', undefined, { view: 'exp', pick: `obj:${o.id}`, selO: `${o.id}/v1>c1.gov` });
  const active = await governance();
  assert.equal(active.versions[0].steps.at(-1).result, 'prepCode');
  assert.equal(active.cycle.decision.pick, 'prepCode');
  assert.match(active.cycle.decision.note, /实验准备受阻：Change tested code/);
  await writeFile(join(f.project, 'new-experiment.txt'), 'New code fixture');
  git(f.project, 'add', 'new-experiment.txt'); git(f.project, 'commit', '-m', 'Experiment code');
  const commit = git(f.project, 'rev-parse', 'HEAD');
  const version = await f.tool('version', { change: 'Change tested code', commit, config: {} }, 'codex', o.thread);
  assert.equal(version.version, 'v2');
  const d = (await f.read()).experiments[o.id];
  assert.equal(d.rounds[0].state, 'repaired');
  assert.equal(d.rounds[0].repairedBy, 'v2');
  assert.equal(d.rounds[0].evalAskedAt, undefined);
  assert.equal(d.versions[0].revisions, undefined);
  assert.equal(d.versions[1].parent, 'v1');
  assert.equal(d.versions[1].commit, commit);
  assert.ok(d.upcoming.groups.some(group => group.version === 'v2'));
  const settled = await governance();
  assert.equal(settled.versions[0].steps.at(-1).result, 'prepCode');
  assert.equal(settled.cycle.decision.pick, 'prepCode');
  assert.match(settled.cycle.decision.note, /实验准备受阻：Change tested code.*v2/);
});

test('historical plans, measured groups, guardrails and hypothesis categories project native Markdown tables', async t => {
  const f = await fixture(t), o = await f.create();
  f.commands.submit = 'printf \'{"metrics":{"score":0,"cost":50}}\\n\' > {run}/metrics.json';
  await f.initialize(o, {
    seeds: [1], comparison: { dataset: 'Reference data', spec: 'Shared spec' },
    groups: [{ id: 'control', label: 'Control', control: true, vars: { setting: 0 } },
      { id: 'change', label: 'Change | alternate', vars: { setting: 'A|B\nnext' }, comparison: { spec: 'Larger spec' } }],
  }, { metrics: { version: 'E1', items: [{ id: 'score', name: 'Score', how: 'metrics.score', dir: 'up' },
    { id: 'cost', name: 'Cost', how: 'metrics.cost', dir: 'down', guard: true, threshold: 10 }] } });
  const page = (stage, expSec = 'execute') => f.http('GET', undefined,
    { view: 'exp', pick: `obj:${o.id}`, selO: `${o.id}/v1>c1.${stage}`, expSec });
  await execute(f, o);
  assert.equal((await f.http('POST', { op: 'governPreparation', objective: o.id, n: 1, fixKind: 'execution', note: 'Too late' })).status, 409);
  const prep = await page('prep');
  assert.match(prep.cycle.preparation.table.args[1], /Change ｜ alternate/);
  assert.match(prep.cycle.preparation.table.args[1], /A｜B ↵ next/);
  assert.match(prep.cycle.preparation.table.args[1], /\| Version \| Dataset \| Specification \|/);
  assert.match(prep.cycle.preparation.table.args[1], /\| Reference data \| Shared spec \|/);
  assert.match(prep.cycle.preparation.table.args[1], /\| Reference data \| Larger spec \|/);
  assert.deepEqual(prep.cycle.quickRows, []);
  const collect = await page('collect');
  assert.match(collect.cycle.measurements.primary.args[1], /\| Score \| 0 \| 0 \|/);
  assert.match(collect.cycle.measurements.guards.args[1], /\| Cost \| 50 \| 50 \|/);
  assert.doesNotMatch(collect.cycle.measurements.guards.args[0], /越线|≤ 10/);
  assert.doesNotMatch(collect.cycle.measurements.guards.args[1], /Outside limit|≤ 10/);
  const evaluation = await report(f, o, 'tune');
  assert.deepEqual(evaluation.comparison.groups.map(g => g.guardrails.map(check => [check.value, check.threshold, check.pass])),
    [[[50, 10, false]], [[50, 10, false]]]);
  assert.deepEqual((await page('collect')).cycle.measurements, collect.cycle.measurements);
  const version = await page('eval');
  assert.match(version.versions[0].cycleResult.readings, /Score 0/);
  assert.match(version.versions[0].cycleResult.headline, /Measured/);
  assert.equal((await f.http('POST', { op: 'hypothesis', objective: o.id, title: 'Adjust scheduler', category: 'Queue', method: 'Tune queue', summary: 'Keep the plan comparable' })).ok, true);
  const fullSummary = 'Keep the worker topology comparable. '.repeat(5).trim();
  assert.equal((await f.http('POST', { op: 'hypothesis', objective: o.id, title: 'Queue trials', category: 'Queue trials', method: 'Test queue sizes', summary: fullSummary })).ok, true);
  const hypotheses = await page('eval', 'hypotheses');
  assert.match(hypotheses.hypothesisMatrix.args[1], /\| Queue \| — \| Tune queue · Keep the plan comparable \|/);
  assert.ok(!hypotheses.hypothesisMatrix.args[1].includes(fullSummary));
});

// alpha.144-b: a resource pool runs the groups of one cycle side by side.
const laneExecutor = `
import { appendFile, readFile, writeFile } from 'node:fs/promises';
const [configFile, run, seed] = process.argv.slice(2);
const config = JSON.parse(await readFile(configFile, 'utf8'));
await writeFile(run + '/pid', String(process.pid));
const measuredFrom = Date.now();
await appendFile('timeline.ndjson', JSON.stringify({ run, card: config.card ?? null, event: 'start', at: measuredFrom }) + '\\n');
await new Promise(done => setTimeout(done, config.holdMs ?? 300));
const measuredTo = Date.now();
await appendFile('timeline.ndjson', JSON.stringify({ run, card: config.card ?? null, event: 'end', at: measuredTo }) + '\\n');
if (config.fail === 'always') process.exit(7);
const penalty = config.slowCard === config.card ? 10 : 0;
await writeFile(run + '/metrics.json', JSON.stringify({ metrics: { score: (config.base ?? Number(seed)) + (config.delta || 0) - penalty }, window: { start: measuredFrom, end: measuredTo } }));
`;
async function laneCommands(f) {
  await writeFile(join(f.project, 'lane-executor.mjs'), laneExecutor);
  f.commands.submit = `'${process.execPath}' lane-executor.mjs {config} {run} {seed}`;
}
async function laneSpans(f) {
  const events = (await readFile(join(f.project, 'timeline.ndjson'), 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
  return Object.values(events.reduce((spans, event) => {
    spans[event.run] ||= { run: event.run, card: event.card };
    spans[event.run][event.event] = event.at;
    return spans;
  }, {}));
}
const busiest = (spans) => {
  const marks = spans.flatMap((span) => [[span.start, 1], [span.end, -1]]).sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  let current = 0, most = 0;
  for (const [, step] of marks) { current += step; most = Math.max(most, current); }
  return most;
};
const passedAA = (f, o) => retain(f.storage, ownerKey('owner'), (state) => { state.experiments[o.id].policy.slots.aa = { pass: true, key: 'card', pool: [4, 5] }; });

test('a resource pool runs quick checks side by side, skips a failing group and keeps formal runs one at a time until A/A passes', async (t) => {
  const f = await fixture(t), o = await f.create();
  await laneCommands(f);
  await f.initialize(o, { groups: [
    { id: 'control', label: 'Control', vars: { delta: 0 }, control: true },
    { id: 'faster', label: 'Faster', vars: { delta: 1 } },
    { id: 'broken', label: 'Broken', vars: { delta: 2, fail: 'always' } },
  ], seeds: [11, 23], quick: { vars: { holdMs: 400 }, timeoutSec: 30 } }, { specification: { slots: { key: 'card', pool: [4, 5] } } });
  const round = await execute(f, o);
  assert.deepEqual(round.plan.slotPolicy, { key: 'card', pool: [4, 5], formal: 'serial', declared: 'serial', aa: false });
  assert.equal(round.skipped.broken.stage, 'quick');
  const spans = await laneSpans(f), quick = spans.filter((span) => span.run.includes('/quick/')), formal = spans.filter((span) => !span.run.includes('/quick/'));
  assert.equal(quick.length, 3);
  assert.equal(busiest(quick), 2);
  assert.ok(quick.every((span) => [4, 5].includes(span.card)));
  assert.deepEqual(Object.values(round.quick).map((run) => run.slot.length), [1, 1, 1]);
  assert.equal(formal.length, 4);
  assert.equal(busiest(formal), 1);
  assert.ok(formal.every((span) => span.card === 4));
  const measured = round.runs.filter((run) => run.group !== 'broken');
  assert.ok(measured.every((run) => JSON.stringify(run.slot) === '[4]' && JSON.stringify(run.env.slot) === '[4]'), JSON.stringify(measured.map((run) => run.slot)));
  assert.equal(JSON.parse(await readFile(join(measured[0].directory, 'config.json'), 'utf8')).card, 4);
  const page = (stage) => f.http('GET', undefined, { view: 'exp', pick: `obj:${o.id}`, expSec: 'execute', selO: `${o.id}/v1>c1.${stage}` });
  const prep = await page('prep'), collect = await page('collect');
  assert.equal(prep.cycle.preparation.pool.args[0], 'card ← 4, 5 · 正式运行逐个');
  assert.ok(prep.cycle.quickRows.every((row) => /^card=[45]( · |$)/.test(row.detail) && /^card=[45]$/.test(row.slotText)), JSON.stringify(prep.cycle.quickRows));
  assert.ok(collect.cycle.runs.every((run) => run.group === 'broken' || run.slotText === 'card=4'));
});

test('after a valid A/A record formal runs fill freed cards in plan order, and a paired order stays one at a time', async (t) => {
  for (const order of [undefined, 'interleaved']) await t.test(order ? 'paired order' : 'grouped order', async (t) => {
    const f = await fixture(t), o = await f.create();
    await laneCommands(f);
    await f.initialize(o, { groups: [
      { id: 'control', label: 'Control', vars: { delta: 0, holdMs: 300 }, control: true },
      { id: 'long', label: 'Long', vars: { delta: 1, holdMs: 1500 } },
      { id: 'short', label: 'Short', vars: { delta: 2, holdMs: 300 } },
    ], seeds: [11], ...(order ? { order } : {}) }, { specification: { slots: { key: 'card', pool: [4, 5], formal: 'parallel' } } });
    await passedAA(f, o);
    const round = await execute(f, o);
    const spans = await laneSpans(f), of = (group) => spans.find((span) => span.run.endsWith(`/${group}-s11`));
    if (order) {
      assert.equal(round.plan.slotPolicy.formal, 'serial');
      assert.equal(round.plan.slotPolicy.paired, true);
      assert.equal(busiest(spans), 1);
      return;
    }
    assert.equal(round.plan.slotPolicy.formal, 'parallel');
    assert.equal(busiest(spans), 2);
    assert.deepEqual(['control', 'long', 'short'].map((group) => of(group).card), [4, 5, 4]);
    assert.ok(of('short').start >= of('control').end && of('short').start < of('long').end, JSON.stringify(spans));
  });
});

test('aborting a cycle stops every lane that runs at once', async (t) => {
  const f = await fixture(t), o = await f.create();
  await laneCommands(f);
  await f.initialize(o, { groups: [
    { id: 'control', label: 'Control', vars: { delta: 0, holdMs: 30000 }, control: true },
    { id: 'change', label: 'Change', vars: { delta: 1, holdMs: 30000 } },
  ], seeds: [11] }, { specification: { slots: { key: 'card', pool: [4, 5], formal: 'parallel' } } });
  await passedAA(f, o);
  assert.equal((await f.http('POST', { op: 'runCycle', objective: o.id })).ok, true);
  const running = (await until(f.read, (s) => s.experiments[o.id].rounds[0]?.runs.filter((run) => run.state === 'running').length === 2, 'two lanes')).experiments[o.id].rounds[0];
  assert.deepEqual(running.runs.map((run) => run.slot[0]).sort(), [4, 5]);
  const pids = [];
  for (const run of running.runs) pids.push(await until(() => readFile(join(run.directory, 'pid'), 'utf8').then(Number, () => null), (pid) => pid !== null, 'lane process'));
  assert.equal((await f.http('POST', { op: 'abortCycle', objective: o.id, reason: 'manual' })).ok, true);
  const ended = (await until(f.read, (s) => s.experiments[o.id].rounds[0].state === 'aborted', 'aborted cycle')).experiments[o.id].rounds[0];
  assert.ok(ended.runs.every((run) => run.state === 'cancelled'), JSON.stringify(ended.runs.map((run) => run.state)));
  for (const pid of pids) await until(async () => { try { process.kill(pid, 0); return false; } catch (error) { return error.code === 'ESRCH'; } }, (gone) => gone, 'stopped lane process');
});

test('after a restart, remote jobs left running resume on the resources they were submitted to', async (t) => {
  const f = await fixture(t), o = await f.create();
  // Without a cancel command a stopped plugin leaves the remote jobs running, as a crash would.
  Object.assign(f.commands, asyncExecutor, { get: 'if test -f release-jobs; then sh async-executor.sh get {run} {job}; else printf \'{"state":"running"}\\n\'; fi' });
  delete f.commands.cancel;
  await f.initialize(o, { ...plan(), seeds: [11] }, { specification: { slots: { key: 'card', pool: [4, 5], formal: 'parallel' } } });
  await passedAA(f, o);
  assert.equal((await f.http('POST', { op: 'runCycle', objective: o.id })).ok, true);
  const submitted = (await until(f.read, (s) => s.experiments[o.id].rounds[0]?.runs.every((run) => run.jobId), 'both jobs submitted')).experiments[o.id].rounds[0];
  const cards = Object.fromEntries(submitted.runs.map((run) => [run.id, run.slot]));
  assert.deepEqual(Object.values(cards).map((slot) => slot[0]).sort(), [4, 5]);
  await f.activation().stop();
  assert.ok((await f.read()).experiments[o.id].rounds[0].runs.every((run) => run.jobId && run.state === 'running'));
  f.start();
  await writeFile(join(f.project, 'release-jobs'), '1');
  const round = (await until(f.read, (s) => s.experiments[o.id].rounds[0].state === 'evaluating', 'resumed jobs completed')).experiments[o.id].rounds[0];
  assert.deepEqual(Object.fromEntries(round.runs.map((run) => [run.id, run.slot])), cards);
  for (const run of round.runs) assert.equal((await readFile(join(run.directory, 'submits'), 'utf8')).trim(), '1');
});

test('the pool status names the formal mode and whether the A/A record still applies', async () => {
  const { poolStatusText } = await import('../dist/slots.js');
  const text = (slots) => poolStatusText(slots).args[0];
  const pool = { key: 'card', pool: [4, 5], formal: 'parallel' };
  assert.equal(text(pool), 'card ← 4, 5 · 正式运行逐个，待 A/A 通过 · A/A 未登记');
  assert.equal(text({ ...pool, aa: { pass: true, key: 'card', pool: [5, 4], soloCycle: 1, parallelCycle: 2 } }), 'card ← 4, 5 · 正式运行并发 · A/A 通过（第 1、2 周期）');
  assert.equal(text({ ...pool, key: 'device', aa: { pass: true, key: 'card', pool: [4, 5], soloCycle: 1, parallelCycle: 2 } }), 'device ← 4, 5 · 正式运行逐个，待 A/A 通过 · A/A 已失效：资源池、资源键或机器已变');
  assert.equal(text({ ...pool, pool: [4, 5, 6], aa: { pass: true, key: 'card', pool: [4, 5], soloCycle: 1, parallelCycle: 2 } }), 'card ← 4, 5, 6 · 正式运行逐个，待 A/A 通过 · A/A 已失效：资源池、资源键或机器已变');
  assert.equal(text({ ...pool, machine: 'A5-200', aa: { pass: true, key: 'card', pool: [4, 5], soloCycle: 1, parallelCycle: 2 } }), 'card ← 4, 5 @ A5-200 · 正式运行逐个，待 A/A 通过 · A/A 已失效：资源池、资源键或机器已变');
  assert.equal(text({ ...pool, aa: { pass: false, key: 'card', pool: [4, 5], soloCycle: 3, parallelCycle: 4 } }), 'card ← 4, 5 · 正式运行逐个，待 A/A 通过 · A/A 未通过（第 3、4 周期）');
  assert.equal(poolStatusText(undefined), null);
});

test('the pool key is a resource: a run on another card keeps the same execution fingerprint', () => {
  const version = { id: 'v1', commit: null, config: { lr: 1 }, vars: {} }, group = { id: 'change', vars: { lr: 2 } };
  const on = (plan, card) => executionParameters(version, group, plan, { lr: 2, card, seed: 11 }, 'revision');
  assert.deepEqual(on({ slotPolicy: { key: 'card' } }, 4), on({ slotPolicy: { key: 'card' } }, 5));
  assert.notDeepEqual(on({}, 4), on({}, 5));
});

test('the A/A record is computed from a solo and a parallel cycle, flags a slow card and lapses when the pool changes', async (t) => {
  for (const slowCard of [9, 5]) await t.test(slowCard === 5 ? 'slow card' : 'even cards', async (t) => {
    const f = await fixture(t), o = await f.create();
    await laneCommands(f);
    const champion = { base: 100, slowCard, holdMs: 300 };
    const copies = { groups: [{ id: 'control', label: 'Champion', vars: champion, control: true }, { id: 'copy', label: 'Champion copy', vars: champion }] };
    await f.initialize(o, { ...copies, seeds: [11], slotsAA: 'solo' }, { specification: { slots: { key: 'card', pool: [4, 5], formal: 'parallel' } } });
    const solo = await execute(f, o);
    assert.equal(solo.plan.slotPolicy.formal, 'serial');
    assert.equal(solo.plan.slotPolicy.calibration, 'solo');
    await report(f, o, 'keep');
    assert.equal((await f.http('POST', { op: 'expDecide', objective: o.id, n: 1, pick: 'same' })).status, 200);
    assert.equal((await f.http('POST', { op: 'initStepRefresh', objective: o.id, k: 'design' })).status, 200);
    await f.prepare(o, { ...copies, seeds: [23], slotsAA: 'parallel' });
    const parallel = await execute(f, o);
    assert.equal(parallel.plan.slotPolicy.formal, 'parallel');
    await report(f, o, 'keep');
    const recorded = await f.http('POST', { op: 'slotsAA', objective: o.id, soloCycle: 1, parallelCycle: 2 });
    assert.equal(recorded.ok, true, JSON.stringify(recorded));
    const { aaValid } = await import('../dist/slots.js');
    let d = (await f.read()).experiments[o.id];
    assert.equal(d.policy.slots.aa.pass, slowCard !== 5);
    assert.equal(d.policy.slots.aa.threshold, 3);
    assert.deepEqual(d.policy.slots.aa.cards.map((card) => [card.slot[0], card.within]).sort(), [[4, true], [5, slowCard !== 5]]);
    assert.equal(aaValid(d.policy.slots), slowCard !== 5);
    if (slowCard === 5) return;
    assert.equal((await f.http('POST', { op: 'slots', objective: o.id, slots: { key: 'card', pool: [4, 5, 6], formal: 'parallel' } })).ok, true);
    d = (await f.read()).experiments[o.id];
    assert.equal(d.policy.slots.aa.pass, true);
    assert.equal(aaValid(d.policy.slots), false);
    assert.equal((await f.http('POST', { op: 'slotsAA', objective: o.id, soloCycle: 2, parallelCycle: 1 })).status, 409);
  });
});

test('lanes of one cycle clean an earlier orphaned job once instead of racing on it', async (t) => {
  const f = await fixture(t), o = await f.create();
  // An old job can be cancelled once; a second cancel of the same job fails, as many schedulers do.
  Object.assign(f.commands, asyncExecutor, {
    get: 'if test -f done-jobs; then sh async-executor.sh get {run} {job}; else printf \'{"state":"running"}\\n\'; fi',
    cancel: 'test -f allow-cancel && ! test -f {run}/cancelled && sh async-executor.sh cancel {run} {job}',
  });
  await f.initialize(o, { ...plan(), seeds: [11], quick: { vars: {}, timeoutSec: 60 } }, { specification: { slots: { key: 'card', pool: [4, 5] } } });
  assert.equal((await f.http('POST', { op: 'runCycle', objective: o.id })).ok, true);
  await until(f.read, (s) => Object.values(s.experiments[o.id].rounds[0]?.quick || {}).every((run) => run.jobId), 'first quick jobs submitted');
  assert.equal((await f.http('POST', { op: 'abortCycle', objective: o.id, reason: 'manual' })).ok, true);
  const first = (await until(f.read, (s) => s.experiments[o.id].rounds[0].state === 'aborted', 'first cycle aborted')).experiments[o.id].rounds[0];
  const orphans = Object.values(first.quick).filter((run) => run.jobId);
  assert.equal(orphans.length, 2);
  await writeFile(join(f.project, 'allow-cancel'), '1');
  assert.equal((await f.http('POST', { op: 'life', action: 'resume', objective: o.id })).status, 200);
  assert.equal((await f.http('POST', { op: 'runCycle', objective: o.id })).ok, true);
  const second = (await until(f.read, (s) => {
    const round = s.experiments[o.id].rounds[1];
    return round && (round.state === 'interrupted' || Object.values(round.quick || {}).every((run) => run.jobId));
  }, 'second quick jobs submitted or blocked')).experiments[o.id].rounds[1];
  assert.notEqual(second.state, 'interrupted', JSON.stringify(Object.values(second.quick).map((run) => run.error?.raw)));
  await writeFile(join(f.project, 'done-jobs'), '1');
  const d = (await until(f.read, (s) => ['evaluating', 'interrupted'].includes(s.experiments[o.id].rounds[1]?.state), 'second cycle settled')).experiments[o.id];
  assert.equal(d.rounds[1].state, 'evaluating', JSON.stringify(Object.values(d.rounds[1].quick).map((run) => run.error)));
  assert.ok(Object.values(d.rounds[1].quick).every((run) => run.state === 'done'));
  assert.ok(d.rounds[0].runs.concat(Object.values(d.rounds[0].quick)).every((run) => !run.jobId));
  for (const orphan of orphans) assert.equal((await readFile(join(orphan.directory, 'cancelled'), 'utf8')).trim(), orphan.jobId);
});

test('a probe of another objective runs between the lanes of a running cycle instead of waiting for the whole cycle', async (t) => {
  const f = await fixture(t), a = await f.create(), b = await f.create();
  await laneCommands(f);
  await f.initialize(a, { groups: [
    { id: 'control', label: 'Control', vars: { delta: 0, holdMs: 1000 }, control: true },
    { id: 'change', label: 'Change', vars: { delta: 1, holdMs: 1000 } },
  ], seeds: [11, 23, 37, 41, 53, 67, 71, 83] }, { specification: { slots: { key: 'card', pool: [4, 5], formal: 'parallel' } } });
  await passedAA(f, a);
  // The second objective's preflight marks the moment its probe runs.
  f.commands.preflight = `'${process.execPath}' -e "require('fs').appendFileSync('timeline.ndjson', JSON.stringify({ run: process.argv[1] || 'probe', event: 'probe', at: Date.now() }) + '\\n')" {run} && test -f simulate.mjs`;
  assert.equal((await f.http('POST', { op: 'runCycle', objective: a.id })).ok, true);
  await until(f.read, (s) => s.experiments[a.id].rounds[0]?.runs.filter((run) => run.state === 'running').length === 2, 'two lanes');
  await f.initialize(b, plan());
  await until(f.read, (s) => s.experiments[a.id].rounds[0].state === 'evaluating', 'first objective finished');
  const probe = (await readFile(join(f.project, 'timeline.ndjson'), 'utf8')).trim().split('\n').map((line) => JSON.parse(line)).find((event) => event.event === 'probe');
  const spans = (await laneSpans(f)).filter((span) => span.run.includes(a.id));
  assert.ok(probe, 'probe ran');
  assert.equal(spans.length, 16);
  assert.ok(spans.every((span) => span.end <= probe.at || span.start >= probe.at), 'the probe shared the machine with a lane');
  assert.ok(spans.some((span) => span.start >= probe.at), 'the probe waited for the whole cycle');
});

test('lanes that need the same cold checkout create it once, including a shared measurement harness', async (t) => {
  for (const layout of ['pinned', 'harness']) for (let trial = 1; trial <= 3; trial++) await t.test(`${layout} ${trial}`, async (t) => {
    const f = await fixture(t), o = await f.create();
    await laneCommands(f);
    await writeFile(join(f.project, '.gitignore'), 'runs/\nplugin-data/\nstarts\nactive-run/\ntimeline.ndjson\nattempts-*\n');
    git(f.project, 'init', '-b', 'main');
    git(f.project, 'config', 'user.name', 'Fixture');
    git(f.project, 'config', 'user.email', 'fixture@example.invalid');
    git(f.project, 'add', '.'); git(f.project, 'commit', '-m', 'Pinned baseline');
    const baseline = git(f.project, 'rev-parse', 'HEAD');
    let candidate;
    if (layout === 'harness') {
      await writeFile(join(f.project, 'candidate.txt'), 'candidate');
      git(f.project, 'add', 'candidate.txt'); git(f.project, 'commit', '-m', 'Candidate');
      candidate = git(f.project, 'rev-parse', 'HEAD');
    }
    await f.initialize(o, { groups: [
      { id: 'control', label: 'Control', vars: { delta: 0 }, control: true },
      { id: 'first', label: 'First', vars: { delta: 1 } },
      { id: 'second', label: 'Second', vars: { delta: 2 } },
    ], seeds: [11], quick: { vars: { holdMs: 300 }, timeoutSec: 30 } }, { specification: { slots: { key: 'card', pool: [4, 5] } } });
    await retain(f.storage, ownerKey('owner'), (state) => {
      const d = state.experiments[o.id];
      d.versions[0].commit = baseline;
      if (!candidate) return;
      // The candidate version is the cycle's tested version, so every lane also needs its checkout as the harness.
      d.versions.push({ ...structuredClone(d.versions[0]), id: 'v2', parent: 'v1', commit: candidate, current: false, status: 'proposed', change: 'Candidate' });
      d.upcoming.groups = d.upcoming.groups.map((group) => group.control || group.id === 'control' ? group : { ...group, version: 'v2' });
    });
    const round = await execute(f, o);
    assert.deepEqual(round.skipped || {}, {}, JSON.stringify(Object.values(round.quick).map((run) => run.error?.raw)));
    assert.ok(Object.values(round.quick).every((run) => run.state === 'done'));
    assert.ok(round.runs.every((run) => run.state === 'done'));
    if (candidate) assert.equal(round.version, 'v2');
  });
});

test('the A/A record accepts only same-machine, same-fingerprint calibration cycles with one device per measurement', async (t) => {
  const f = await fixture(t), o = await f.create();
  await laneCommands(f);
  const champion = { base: 100, holdMs: 400 };
  const copies = { groups: [{ id: 'control', label: 'Champion', vars: champion, control: true }, { id: 'copy', label: 'Champion copy', vars: champion }] };
  await f.initialize(o, { ...copies, seeds: [11], slotsAA: 'solo' }, { specification: { slots: { key: 'card', pool: [4, 5], formal: 'parallel', machine: 'A' } } });
  await execute(f, o);
  await report(f, o, 'keep');
  assert.equal((await f.http('POST', { op: 'expDecide', objective: o.id, n: 1, pick: 'same' })).status, 200);
  assert.equal((await f.http('POST', { op: 'initStepRefresh', objective: o.id, k: 'design' })).status, 200);
  await f.prepare(o, { ...copies, seeds: [23], slotsAA: 'parallel' });
  await execute(f, o);
  await report(f, o, 'keep');
  const { recordAA, slotPlanIssue } = await import('../dist/slots.js');
  const base = (await f.read()).experiments[o.id];
  assert.ok([...base.rounds[0].runs, ...base.rounds[1].runs].every((run) => run.parameters?.format === 3), 'calibration runs record what ran');
  assert.deepEqual(base.rounds.map((round) => round.plan.slotPolicy.machine), ['A', 'A']);
  const attempt = (change) => { const d = structuredClone(base); change(d); return recordAA(d, { soloCycle: 1, parallelCycle: 2 }, 'manager', Date.now()); };
  assert.equal(attempt(() => {}).aa.pass, true);
  assert.equal(attempt(() => {}).aa.machine, 'A');
  assert.match(attempt((d) => { d.policy.slots.machine = 'B'; }).error, /another machine/);
  assert.match(attempt((d) => { d.policy.slots.key = 'device'; }).error, /resource key/);
  assert.match(attempt((d) => { d.rounds[1].runs[0].parameters.effective = 'another config'; }).error, /same recorded configuration/);
  assert.match(attempt((d) => { d.rounds[0].runs[0].parameters.revision = 'another checkout'; }).error, /same recorded configuration/);
  assert.match(attempt((d) => { d.rounds[1].runs[0].parameters.measurement = 'another harness'; }).error, /same recorded configuration/);
  assert.match(attempt((d) => { const [only] = d.rounds[1].runs; only.slot = [4, 5]; d.rounds[1].runs = [only]; }).error, /exactly one device/);
  assert.match(attempt((d) => { d.rounds[1].runs = d.rounds[1].runs.filter((run) => run.slot[0] === 4); }).error, /Every device of the pool/);
  assert.match(attempt((d) => { const [a, b] = d.rounds[1].runs; b.window = { start: a.window.end + 1, end: a.window.end + 1000 }; }).error, /half of its window/);
  assert.match(attempt((d) => { delete d.rounds[1].runs[0].window; }).error, /measurement window/);
  assert.match(attempt((d) => { d.rounds[0].runs[1].window = { ...d.rounds[0].runs[0].window }; }).error, /one run at a time on one device/);
  assert.match(attempt((d) => { d.rounds[0].runs[0].slot = [4, 5]; }).error, /one run at a time on one device/);
  assert.match(attempt((d) => { d.rounds[0].runs[1].slot = [5]; }).error, /one run at a time on one device/);
  assert.equal(slotPlanIssue(base, { slotsAA: 'parallel', groups: [{ id: 'control', version: 'v1', vars: champion }, { id: 'wide', version: 'v1', vars: champion, slots: 2 }] }), 'Each A/A group uses exactly one device');
  // The same two cycles cannot certify another machine.
  assert.equal((await f.http('POST', { op: 'slots', objective: o.id, slots: { key: 'card', pool: [4, 5], formal: 'parallel', machine: 'B' } })).ok, true);
  const relabeled = await f.http('POST', { op: 'slotsAA', objective: o.id, soloCycle: 1, parallelCycle: 2 });
  assert.equal(relabeled.status, 409);
  assert.match(relabeled.error, /another machine/);
  assert.equal((await f.read()).experiments[o.id].policy.slots.aa, undefined);
});

test('an A/A calibration applies to its own cycle only: the following cycle runs as an ordinary cycle', async (t) => {
  const f = await fixture(t), o = await f.create();
  await laneCommands(f);
  const vars = { base: 100, holdMs: 250 };
  await f.initialize(o, { groups: [{ id: 'control', label: 'Champion', vars, control: true }, { id: 'copy', label: 'Champion copy', vars }], seeds: [11], slotsAA: 'parallel' },
    { specification: { slots: { key: 'card', pool: [4, 5], formal: 'serial' } } });
  const calibration = await execute(f, o);
  assert.equal(calibration.plan.slotPolicy.calibration, 'parallel');
  await report(f, o, 'keep');
  let d = (await f.read()).experiments[o.id];
  assert.equal(d.upcoming.slotsAA, undefined);
  assert.equal(d.upcoming.slotPolicy, undefined);
  assert.equal((await f.http('POST', { op: 'expDecide', objective: o.id, n: 1, pick: 'same' })).status, 200);
  d = (await f.read()).experiments[o.id];
  assert.equal(d.upcoming.slotsAA, undefined);
  const next = await execute(f, o);
  assert.equal(next.plan.slotPolicy.calibration, undefined);
  assert.equal(next.plan.slotPolicy.formal, 'serial');
  assert.ok(next.runs.every((run) => run.state === 'done'));
});

test('simultaneous requests for cold checkouts of one repository create each worktree once', async (t) => {
  const f = await fixture(t);
  await writeFile(join(f.project, '.gitignore'), 'runs/\nplugin-data/\n');
  git(f.project, 'init', '-b', 'main');
  git(f.project, 'config', 'user.name', 'Fixture');
  git(f.project, 'config', 'user.email', 'fixture@example.invalid');
  git(f.project, 'add', '.'); git(f.project, 'commit', '-m', 'Pinned baseline');
  const pinned = { id: 'v1', commit: git(f.project, 'rev-parse', 'HEAD') };
  await writeFile(join(f.project, 'harness.txt'), 'measurement harness');
  git(f.project, 'add', 'harness.txt'); git(f.project, 'commit', '-m', 'Harness');
  const harness = { id: 'v2', commit: git(f.project, 'rev-parse', 'HEAD') };
  const { versionDirectory } = await import('../dist/versions.js');
  const host = { dataPath: await mkdtemp(join(tmpdir(), 'rsi-worktrees-')) }, d = { objective: { id: 'obj-worktrees', projectPath: f.project } };
  t.after(() => rm(host.dataPath, { recursive: true, force: true }));
  const results = await Promise.allSettled(Array.from({ length: 6 }, (_, i) => versionDirectory(host, 'owner', d, i % 2 ? harness : pinned)));
  assert.deepEqual(results.filter((result) => result.status === 'rejected').map((result) => String(result.reason).split('\n')[0]), []);
  assert.equal(new Set(results.map((result) => result.value.cwd)).size, 2);
  assert.ok(await access(join(results[1].value.cwd, 'harness.txt')).then(() => true, () => false));
});

test('A/A judges simultaneity by the windows the executor measured, not by overlapping lanes', async (t) => {
  for (const reports of [false, true]) await t.test(reports ? 'serial measurements reported' : 'no measurement windows', async (t) => {
    const f = await fixture(t), o = await f.create();
    // Lanes overlap, but the executor measures one run at a time behind a lock, as a shared instrument would.
    await writeFile(join(f.project, 'serial-measurement.mjs'), `
import { mkdir, rmdir, readFile, writeFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
const [configFile, run] = process.argv.slice(2);
JSON.parse(await readFile(configFile, 'utf8'));
for (;;) { try { await mkdir('measure.lock'); break; } catch (error) { if (error.code !== 'EEXIST') throw error; await delay(30); } }
try {
  const start = Date.now();
  await delay(300);
  await writeFile(run + '/metrics.json', JSON.stringify({ metrics: { score: 100 }, ${reports ? 'window: { start, end: Date.now() }' : ''} }));
} finally { await rmdir('measure.lock'); }
`);
    f.commands.submit = `'${process.execPath}' serial-measurement.mjs {config} {run}`;
    const copies = { groups: [{ id: 'control', label: 'Champion', vars: {}, control: true }, { id: 'copy', label: 'Copy', vars: {} }] };
    await f.initialize(o, { ...copies, seeds: [11], slotsAA: 'solo' }, { specification: { slots: { key: 'card', pool: [4, 5], formal: 'parallel', machine: 'A' } } });
    await execute(f, o);
    await report(f, o, 'keep');
    assert.equal((await f.http('POST', { op: 'expDecide', objective: o.id, n: 1, pick: 'same' })).status, 200);
    assert.equal((await f.http('POST', { op: 'initStepRefresh', objective: o.id, k: 'design' })).status, 200);
    await f.prepare(o, { ...copies, seeds: [23], slotsAA: 'parallel' });
    const parallel = await execute(f, o);
    await report(f, o, 'keep');
    const { maxConcurrency } = await import('../dist/slots.js');
    assert.equal(maxConcurrency(parallel.runs), 2, 'the lanes did overlap');
    if (reports) assert.equal(maxConcurrency(parallel.runs.map((run) => run.window)), 1, 'the measurements did not');
    const recorded = await f.http('POST', { op: 'slotsAA', objective: o.id, soloCycle: 1, parallelCycle: 2 });
    assert.equal(recorded.status, 409);
    assert.match(recorded.error, reports ? /half of its window/ : /measurement window/);
    const d = (await f.read()).experiments[o.id];
    assert.equal(d.policy.slots.aa, undefined);
    assert.equal((await import('../dist/slots.js')).slotPolicy(d, {}).formal, 'serial');
  });
});

test('a passed A/A record stops applying when the injected resource key changes, and the next cycle runs one at a time', async (t) => {
  const f = await fixture(t), o = await f.create();
  await laneCommands(f);
  const champion = { base: 100, holdMs: 300 };
  const copies = { groups: [{ id: 'control', label: 'Champion', vars: champion, control: true }, { id: 'copy', label: 'Champion copy', vars: champion }] };
  await f.initialize(o, { ...copies, seeds: [11], slotsAA: 'solo' }, { specification: { slots: { key: 'card', pool: [4, 5], formal: 'parallel' } } });
  await execute(f, o);
  await report(f, o, 'keep');
  assert.equal((await f.http('POST', { op: 'expDecide', objective: o.id, n: 1, pick: 'same' })).status, 200);
  assert.equal((await f.http('POST', { op: 'initStepRefresh', objective: o.id, k: 'design' })).status, 200);
  await f.prepare(o, { ...copies, seeds: [23], slotsAA: 'parallel' });
  await execute(f, o);
  await report(f, o, 'keep');
  const recorded = await f.http('POST', { op: 'slotsAA', objective: o.id, soloCycle: 1, parallelCycle: 2 });
  assert.equal(recorded.aa?.pass, true, JSON.stringify(recorded));
  assert.equal(recorded.aa.key, 'card');
  assert.equal((await f.http('POST', { op: 'slots', objective: o.id, slots: { key: 'device', pool: [4, 5], formal: 'parallel' } })).ok, true);
  assert.equal((await f.http('POST', { op: 'expDecide', objective: o.id, n: 2, pick: 'same' })).status, 200);
  const next = await execute(f, o);
  assert.equal(next.plan.slotPolicy.key, 'device');
  assert.equal(next.plan.slotPolicy.aa, false);
  assert.equal(next.plan.slotPolicy.formal, 'serial');
  assert.ok(next.runs.every((run) => run.state === 'done' && JSON.stringify(run.slot) === '[4]'));
});

test('with three or more devices, A/A requires measuring while the whole pool measures, not stitched pairwise overlaps', async () => {
  const { recordAA, slotPolicy, fullPoolPeriods } = await import('../dist/slots.js');
  const pool = [4, 5, 6], key = 'card', machine = 'same-host';
  const parameters = { format: 3, definition: 'same', resources: 'same', effective: 'same', revision: 'same', measurement: 'same' };
  const round = (n, calibration, windows) => {
    const groups = windows.map((_, index) => ({ id: `g${index}`, version: 'v1', vars: {} }));
    return { n, state: 'done', metrics: { version: 'E1', items: [{ id: 'score', dir: 'up' }] }, plan: { groups, seeds: [1], slotPolicy: { calibration, pool, key, machine } },
      runs: windows.map(([card, start, end], index) => ({ group: groups[index].id, seed: 1, slot: [card], state: 'done', metrics: { score: 100 }, window: { start, end }, parameters })) };
  };
  const objective = (parallel) => ({ policy: { slots: { pool, key, machine, formal: 'parallel' } }, versions: [{ id: 'v1', vars: {} }],
    rounds: [round(1, 'solo', [[4, 1000, 1100], [4, 1200, 1300]]), round(2, 'parallel', parallel)] });
  // Card 6 at [2020,2040] meets card 5 first and card 4 later, but never both at once.
  const staggered = objective([[4, 2000, 2020], [4, 2030, 2060], [5, 2000, 2030], [5, 2040, 2060], [6, 2000, 2010], [6, 2020, 2040], [6, 2050, 2060]]);
  assert.deepEqual(fullPoolPeriods(staggered.rounds[1].runs.map((run) => ({ card: JSON.stringify(run.slot[0]), ...run.window })), pool.map((card) => JSON.stringify(card))), [[2000, 2010], [2050, 2060]]);
  const refused = recordAA(staggered, { soloCycle: 1, parallelCycle: 2 }, 'manager', Date.now());
  assert.equal(refused.status, 409);
  assert.match(refused.error, /every device of the pool is measuring/);
  assert.equal(slotPolicy(staggered, {}).formal, 'serial');
  const together = objective([[4, 2000, 2100], [5, 2002, 2101], [6, 2001, 2099], [4, 2100, 2200], [5, 2101, 2203], [6, 2099, 2198]]);
  const passed = recordAA(together, { soloCycle: 1, parallelCycle: 2 }, 'manager', Date.now());
  assert.equal(passed.aa?.pass, true, JSON.stringify(passed));
  assert.equal(slotPolicy(together, {}).formal, 'parallel');
});

// S1 (DESIGN §0.3 第 8 条): groups measured on different workloads are never compared. The shared
// check gates the comparison, candidate election, stored reports, hypotheses and both adoption paths.
const workloadPlan = (dataset) => ({
  comparison: { dataset: 'LoCoMo' },
  groups: [
    { id: 'control', label: 'Control', control: true, vars: { delta: 0 } },
    { id: 'change', label: 'Change', version: 'v2', vars: { delta: 8 }, comparison: { dataset } },
  ],
  seeds: [11, 23],
});

test('a group measured on another test set gets no difference, no win, no candidate and no adoption, even from a report written before the check', async (t) => {
  const f = await fixture(t), o = await f.create({ repair: '0' });
  await f.initialize(o, workloadPlan('64 token'));
  await registerSkipTestVersion(f, o);
  const { manualPromotionEvidence } = await import('../dist/promotion.js');
  const { experimentConclusion, hypothesisViews } = await import('../dist/hypotheses.js');
  await execute(f, o);
  const outcome = await report(f, o, 'keep');
  const change = outcome.comparison.groups.find(g => g.group === 'change');
  assert.deepEqual([change.delta, change.eligible, change.beatsControl], [null, false, false]);
  assert.equal(change.workload, '不同负载，不比较（测试集：64 token 对 LoCoMo）');
  assert.equal(typeof change.mean, 'number', 'the absolute reading stays');
  let d = (await f.read()).experiments[o.id];
  assert.equal(d.candidate, undefined);
  // The only arm of the cycle: before the check, a keep verdict alone made it adoptable.
  assert.equal(manualPromotionEvidence(d, 'v2', 1, 'change'), null);
  assert.equal(manualPromotionEvidence(d, 'v2'), null);
  const manual = await f.http('POST', { op: 'promote', objective: o.id, version: 'v2', cycle: 1, group: 'change', note: 'adopt the measured arm' });
  assert.equal(manual.status, 409, JSON.stringify(manual));
  // A report and candidate recorded before the check existed: the record stays, its evidence does not count.
  await retain(f.host.storage, ownerKey('owner'), state => {
    const x = state.experiments[o.id], round = x.rounds[0];
    const entry = round.report.compare.groups.find(g => g.group === 'change');
    Object.assign(entry, { delta: 8, eligible: true, beatsControl: true });
    delete entry.workload;
    round.hypothesisIds = ['h-workload'];
    x.hypotheses = [...(x.hypotheses || []), { id: 'h-workload', key: 'workload', title: 'Shorter inputs', summary: 'Fixture' }];
    x.candidate = { ...round.plan.groups.find(g => g.id === 'change'), cycle: 1, seeds: [...round.plan.seeds] };
  });
  d = (await f.read()).experiments[o.id];
  assert.equal(d.rounds[0].report.compare.groups.find(g => g.group === 'change').beatsControl, true, 'the stored report is not rewritten');
  assert.equal(manualPromotionEvidence(d, 'v2', 1, 'change'), null);
  assert.deepEqual(experimentConclusion(d.rounds[0], 'change').groupResult, { eligible: false, beatsControl: false });
  assert.equal(hypothesisViews(d).find(h => h.id === 'h-workload').status, 'tested');
  const candidate = await f.http('POST', { op: 'promote', objective: o.id, note: 'adopt the candidate' });
  assert.equal(candidate.status, 409, JSON.stringify(candidate));
  assert.match(candidate.error, /不同负载，不比较（测试集：64 token 对 LoCoMo）/);
  assert.equal((await f.read()).experiments[o.id].objective.currentVersion, 'v1');
});

test('a group on the same test set, written out or inherited from the plan, is still compared, elected and adoptable', async (t) => {
  const f = await fixture(t), o = await f.create({ repair: '0' });
  await f.initialize(o, workloadPlan('LoCoMo'));
  await registerSkipTestVersion(f, o);
  const { manualPromotionEvidence } = await import('../dist/promotion.js');
  await execute(f, o);
  const outcome = await report(f, o, 'keep');
  const change = outcome.comparison.groups.find(g => g.group === 'change');
  assert.deepEqual([change.delta, change.eligible, change.beatsControl, change.workload], [8, true, true, undefined]);
  const d = (await f.read()).experiments[o.id];
  assert.equal(d.candidate?.version, 'v2');
  assert.equal(manualPromotionEvidence(d, 'v2', 1, 'change')?.source.group, 'change');
  const promoted = await f.http('POST', { op: 'promote', objective: o.id, note: 'adopt the candidate' });
  assert.equal(promoted.ok, true, JSON.stringify(promoted));
  assert.equal((await f.read()).experiments[o.id].objective.currentVersion, 'v2');
});

test('a candidate elected across workloads is voided, not confirmed, and the next valid win starts over', async (t) => {
  const f = await fixture(t), o = await f.create({ repair: '0' });
  await f.initialize(o, workloadPlan('64 token'));
  await registerSkipTestVersion(f, o);
  await execute(f, o); await report(f, o, 'keep');
  // A candidate recorded before the workload check existed.
  await retain(f.host.storage, ownerKey('owner'), state => {
    const d = state.experiments[o.id], prior = d.rounds[0];
    const entry = prior.report.compare.groups.find(g => g.group === 'change');
    Object.assign(entry, { delta: 8, eligible: true, beatsControl: true });
    delete entry.workload;
    d.candidate = { ...prior.plan.groups.find(g => g.id === 'change'), cycle: 1, seeds: [...prior.plan.seeds], against: 'v1' };
    d.versions.find(v => v.id === 'v2').status = 'candidate';
    d.upcoming = { ...d.upcoming, comparison: { dataset: 'LoCoMo' }, tier: 'confirm',
      groups: workloadPlan('LoCoMo').groups.map(g => g.control ? g : { ...g, confirm: true }) };
  });
  await decide(f, o);
  await execute(f, o);
  const outcome = await report(f, o, 'keep');
  assert.equal(outcome.confirmation.status, 'candidate', JSON.stringify(outcome.confirmation));
  assert.deepEqual(outcome.confirmation.voided, { version: 'v2', cycle: 1, reason: '不同负载，不比较（测试集：64 token 对 LoCoMo）' });
  const d = (await f.read()).experiments[o.id];
  assert.equal(d.objective.currentVersion, 'v1');
  assert.equal(d.candidate.cycle, 2, 'the same-workload win of cycle 2 is the new candidate');
  assert.equal(d.versions.find(v => v.id === 'v2').status, 'candidate');
  assert.match(d.rounds[1].report.outcome || JSON.stringify(d.rounds[1].report), /原候选 v2（第 1 周期）作废、不判淘汰/);
});

test('a re-test on another workload is insufficient evidence: the candidate stays and is re-tested on its own workload', async (t) => {
  const f = await fixture(t), o = await f.create({ repair: '0' });
  await f.initialize(o, workloadPlan('LoCoMo'));
  await registerSkipTestVersion(f, o);
  await execute(f, o); await report(f, o, 'keep');
  assert.equal((await f.read()).experiments[o.id].candidate?.cycle, 1);
  await retain(f.host.storage, ownerKey('owner'), state => {
    state.experiments[o.id].upcoming.groups.find(g => g.confirm).comparison = { dataset: '64 token' };
  });
  await decide(f, o);
  await execute(f, o);
  const outcome = await report(f, o, 'keep');
  assert.equal(outcome.confirmation.status, 'insufficient', JSON.stringify(outcome.confirmation));
  assert.equal(outcome.confirmation.reason, '不同负载，不比较（测试集：64 token 对 LoCoMo）');
  let d = (await f.read()).experiments[o.id];
  assert.equal(d.candidate?.cycle, 1);
  assert.equal(d.versions.find(v => v.id === 'v2').status, 'candidate', 'an incomparable re-test rejects nothing');
  assert.deepEqual(d.upcoming.comparison, { dataset: 'LoCoMo' }, 'the next re-test uses the candidate’s own workload');
  assert.ok(d.upcoming.groups.every(g => g.comparison === undefined), 'both groups inherit it');
  await decide(f, o);
  await execute(f, o);
  assert.equal((await report(f, o, 'keep')).confirmation.status, 'confirmed');
  d = (await f.read()).experiments[o.id];
  assert.equal(d.objective.currentVersion, 'v2');
});

test('a lower tier’s win counts only for a target on the same workload', async () => {
  const { tierEvidence } = await import('../dist/tiers.js');
  const metrics = { version: 'E1', items: [{ id: 'score', dir: 'up' }] };
  const screen = { id: 'screen', requireControl: true, seedPolicy: 'fresh', requireCycleVars: false }, confirm = { ...screen, id: 'confirm', promoteFrom: 'screen' };
  const version = { id: 'v1', commit: null, config: {}, vars: {} };
  const target = { id: 'target', version: 'v1', vars: { delta: 8 } }, control = { id: 'control', control: true, version: 'v1', vars: { delta: 0 } };
  const plan = { tier: 'screen', tierRule: screen, comparison: { dataset: 'LoCoMo' }, hypothesisIds: ['h'], groups: [control, target], seeds: [1] };
  const parameters = executionParameters(version, target, plan, { delta: 8, seed: 1 }, null);
  const d = { policy: { tiers: [screen, confirm] }, metrics, versions: [version], objective: { currentVersion: 'v1' },
    rounds: [{ n: 1, tier: 'screen', state: 'done', hypothesisIds: ['h'], metrics, plan,
      runs: [control, target].map(g => ({ group: g.id, state: 'done', seed: 1, evidence: true, parameters })),
      report: { verdict: 'keep', compare: { against: 'control', groups: [{ group: 'target', eligible: true, beatsControl: true }] } } }] };
  const evidence = (comparison) => tierEvidence(d, { ...plan, tier: 'confirm', comparison }, 'screen');
  assert.deepEqual(evidence({ dataset: 'LoCoMo' }), [1]);
  assert.deepEqual(evidence({ dataset: '64 token' }), []);
  assert.deepEqual(evidence({ dataset: 'LoCoMo', spec: '512 token' }), []);
});

// The re-test plan freezes the source cycle's effective workload (DESIGN §0.3 第 8 条): later cycle plans
// and per-group overrides cannot move it, and a field the source left unwritten stays unwritten.
async function strandedCandidate(t, sourceComparison) {
  const f = await fixture(t), o = await f.create({ repair: '0' });
  const { workloadOf } = await import('../dist/workload.js');
  const plan = workloadPlan('LoCoMo');
  plan.comparison = sourceComparison;
  delete plan.groups[1].comparison;
  await f.initialize(o, plan);
  await registerSkipTestVersion(f, o);
  await execute(f, o); await report(f, o, 'keep');
  assert.equal((await f.read()).experiments[o.id].candidate?.cycle, 1);
  await retain(f.host.storage, ownerKey('owner'), state => { state.experiments[o.id].upcoming.comparison = { dataset: '64 token', spec: '64 token' }; });
  await decide(f, o); await execute(f, o);
  assert.equal((await report(f, o, 'keep')).confirmation.status, 'insufficient');
  const d = (await f.read()).experiments[o.id];
  assert.deepEqual(d.upcoming.comparison, sourceComparison);
  assert.ok(d.upcoming.groups.every(g => g.comparison === undefined), JSON.stringify(d.upcoming.groups));
  await decide(f, o);
  const third = await execute(f, o);
  const expected = { dataset: sourceComparison.dataset ?? null, spec: sourceComparison.spec ?? null };
  assert.deepEqual(third.plan.groups.map(g => workloadOf(third, g)), [expected, expected]);
  assert.equal((await report(f, o, 'keep')).confirmation.status, 'confirmed');
  assert.equal((await f.read()).experiments[o.id].objective.currentVersion, 'v2');
}

test('after the cycle plan moves to another workload, the candidate is re-tested and confirmed on the workload it was elected on', t =>
  strandedCandidate(t, { dataset: 'LoCoMo', spec: '128 token' }));

test('a workload field the source cycle left unwritten stays unwritten in the re-test', t => strandedCandidate(t, { dataset: 'LoCoMo' }));

test('a candidate whose groups got the same workload from their own overrides keeps it at the first re-test', async (t) => {
  const f = await fixture(t), o = await f.create({ repair: '0' });
  const { workloadOf } = await import('../dist/workload.js');
  const plan = workloadPlan('LoCoMo');
  delete plan.comparison;
  plan.groups[0].comparison = { dataset: 'LoCoMo' };
  await f.initialize(o, plan);
  await registerSkipTestVersion(f, o);
  await execute(f, o);
  assert.equal((await report(f, o, 'keep')).confirmation.status, 'candidate');
  assert.deepEqual((await f.read()).experiments[o.id].upcoming.comparison, { dataset: 'LoCoMo' });
  await decide(f, o);
  const second = await execute(f, o);
  assert.deepEqual(second.plan.groups.map(g => workloadOf(second, g).dataset), ['LoCoMo', 'LoCoMo']);
  assert.equal((await report(f, o, 'keep')).confirmation.status, 'confirmed');
});

// skippedRerunGroups already carries the original control; this guards that its own test set survives plan rebuilding.
test('a rerun of skipped groups keeps the original control’s own test set', async (t) => {
  const { f, hold, release } = await queueBehindSlowRun(t), o = await f.create({ repair: '0' });
  const plan = structuredClone(skipTestPlan);
  for (const g of plan.groups) g.comparison = { dataset: 'LoCoMo' };
  await f.initialize(o, plan);
  await registerSkipTestVersion(f, o);
  const post = (op, args = {}) => f.http('POST', { op, objective: o.id, ...args }, { project: f.project });
  const manager = { id: 'mgr', name: 'Manager' };
  assert.equal((await post('manager', { v: manager.id, cats: [manager] })).status, 200);
  await hold();
  assert.equal((await post('runCycle')).status, 200);
  const skipped = await f.tool('operate', { op: 'skipGroup', objectiveId: o.id, n: 1, group: 'extra', reason: 'Fixture unavailable' }, manager.id, o.thread);
  assert.equal(skipped.ok, true, JSON.stringify(skipped));
  await release();
  await until(async () => (await f.read()).experiments[o.id], x => x.rounds[0]?.state === 'evaluating');
  await report(f, o, 'keep');
  await decide(f, o);
  const rerun = await f.tool('operate', { op: 'rerunSkipped', objectiveId: o.id, n: 1 }, manager.id, o.thread);
  assert.equal(rerun.ok, true, JSON.stringify(rerun));
  assert.deepEqual(rerun.plan.groups.map(g => [g.id, g.comparison]), [['control', { dataset: 'LoCoMo' }], ['extra', { dataset: 'LoCoMo' }]]);
});

test('a control declared on an earlier version keeps its own test set when the current version changes before the run', async (t) => {
  const f = await fixture(t), o = await f.create({ repair: '0' });
  const plan = workloadPlan('LoCoMo');
  delete plan.comparison;
  plan.groups[0] = { ...plan.groups[0], version: 'v1', comparison: { dataset: 'LoCoMo' } };
  await f.initialize(o, plan);
  await registerSkipTestVersion(f, o);
  await retain(f.host.storage, ownerKey('owner'), state => {
    const d = state.experiments[o.id];
    d.versions.push({ ...d.versions[0], id: 'v3', parent: 'v1', status: 'confirmed', vars: {} });
    for (const v of d.versions) v.current = v.id === 'v3';
    d.objective.currentVersion = 'v3';
  });
  const round = await execute(f, o);
  const control = round.plan.groups.find(g => g.control);
  assert.deepEqual([control.version, control.comparison], ['v3', { dataset: 'LoCoMo' }]);
  const change = (await report(f, o, 'keep')).comparison.groups.find(g => g.group === 'change');
  assert.deepEqual([change.workload, change.delta], [undefined, 8]);
});

// S2 (DESIGN §0.3 第 1–3、7 条): experiments 1…N. A group's number is fixed when its first cycle starts and follows its
// identity (version code and config, effective variables, workload, measurement and its label), never its name.
test('experiments are numbered from 1 when a cycle starts, keep their number across cycles and relabels, and take a new one for any other condition', async (t) => {
  const f = await fixture(t), o = await f.create({ repair: '0' });
  const control = { id: 'control', label: 'Control', control: true, vars: { delta: 0, tokens: 64 } };
  const change = { id: 'change', label: 'Change', vars: { delta: -1, tokens: 64 } };
  await f.initialize(o, { groups: [control, change, { ...change, id: 'twin', label: 'Twin' }], seeds: [11] });
  // v2 repeats v1's commit and config; v3 has its own config.
  await retain(f.storage, ownerKey('owner'), state => {
    const d = state.experiments[o.id];
    d.versions.push({ ...d.versions[0], id: 'v2', parent: 'v1', current: false, status: 'proposed', vars: {} },
      { ...d.versions[0], id: 'v3', parent: 'v1', current: false, status: 'proposed', vars: {}, config: { variant: 'b' } });
  });
  const read = async () => (await f.read()).experiments[o.id];
  const next = async (groups, edit = () => {}) => {
    await report(f, o); await decide(f, o);
    await retain(f.storage, ownerKey('owner'), state => { const d = state.experiments[o.id]; d.upcoming = { ...d.upcoming, groups }; edit(d); });
    return execute(f, o);
  };
  const first = await execute(f, o);
  assert.deepEqual(first.plan.frozen.arms, { control: 1, change: 2, twin: 2 }, 'a replica with the same conditions is the same experiment');
  assert.deepEqual(first.plan.frozen.workloads.change, { dataset: null, spec: null, vars: {} });
  assert.deepEqual([first.plan.frozen.workloadVars, first.plan.frozen.method], [[], null]);
  assert.match(first.plan.frozen.measurement, /^[0-9a-f]{64}$/);
  let d = await read();
  assert.deepEqual(d.arms.map(a => [a.no, a.name, a.seen]), [[1, '当前版本对照', [{ cycle: 1, group: 'control' }]],
    [2, 'Change', [{ cycle: 1, group: 'change' }, { cycle: 1, group: 'twin' }]]]);
  assert.deepEqual([d.arms[1].labels, d.arms[1].notes, d.arms[1].created], [{ delta: -1, tokens: 64, version: 'v1' }, {}, { cycle: 1, at: first.start, by: '你' }]);
  // A new label is a new name only. A version with the same code and config is the same experiment (§0.3 第 3 条).
  const second = await next([control, { ...change, label: 'Renamed change' }, { ...change, id: 'derived', version: 'v2' },
    { ...change, id: 'vars', vars: { delta: -2, tokens: 64 } }, { ...change, id: 'tested', comparison: { dataset: 'LoCoMo' } },
    { ...change, id: 'method', method: 'Open loop at a fixed rate' }, { ...change, id: 'version', version: 'v3' }]);
  assert.deepEqual(second.plan.frozen.arms, { control: 1, change: 2, derived: 2, vars: 3, tested: 4, method: 5, version: 6 });
  // Registering a workload variable changes every group's workload, even with the same values.
  const third = await next([control, change], x => { x.executor.workloadVars = ['tokens']; });
  assert.deepEqual(third.plan.frozen.arms, { control: 7, change: 8 });
  assert.deepEqual([third.plan.frozen.workloadVars, third.plan.frozen.workloads.change], [['tokens'], { dataset: null, spec: null, vars: { tokens: 64 } }]);
  // So does another measurement chain.
  const fourth = await next([control, change], x => { x.executor.resultMap = [{ metric: 'score', field: 'metrics.score' }]; });
  assert.deepEqual(fourth.plan.frozen.arms, { control: 9, change: 10 });
  assert.notEqual(fourth.plan.frozen.measurement, third.plan.frozen.measurement);
  d = await read();
  assert.deepEqual(d.arms.map(a => a.no), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  assert.equal(d.arms[1].name, 'Change');
  assert.deepEqual(d.arms[1].seen, [{ cycle: 1, group: 'change' }, { cycle: 1, group: 'twin' }, { cycle: 2, group: 'change' }, { cycle: 2, group: 'derived' }]);
  assert.deepEqual(d.arms[3].labels, { delta: -1, tokens: 64, version: 'v1', dataset: 'LoCoMo' });
  assert.equal(new Set(d.arms.map(a => a.identity)).size, 10);
});

test('a successor plan never carries the start-time freeze of the cycle it came from', async (t) => {
  const f = await fixture(t), o = await f.create({ repair: '0' });
  const groups = [{ id: 'control', label: 'Control', control: true, vars: { delta: 0 } }, { id: 'change', label: 'Change', vars: { delta: -1 } }];
  await f.initialize(o, { groups, seeds: [11] });
  const read = async () => (await f.read()).experiments[o.id];
  const first = await execute(f, o);
  assert.ok(first.plan.frozen?.arms);
  await report(f, o);
  assert.equal((await read()).upcoming.frozen, undefined, 'the plan a conclusion prepares');
  await decide(f, o);
  assert.equal((await read()).upcoming.frozen, undefined, 'the plan a same decision prepares');
  // One handed in with a plan is never trusted: the start writes its own.
  await retain(f.storage, ownerKey('owner'), state => {
    state.experiments[o.id].upcoming.frozen = { arms: { control: 99 }, workloads: {}, workloadVars: ['stale'], measurement: 'stale', method: 'stale' };
  });
  const second = await execute(f, o);
  assert.deepEqual([second.plan.frozen.arms, second.plan.frozen.measurement, second.plan.frozen.method], [{ control: 1 }, first.plan.frozen.measurement, null]);
  const task = await f.tool('task', {}, 'cat-b5ddoo9l', o.thread);
  assert.equal((await f.tool('conclude', { cycle: second.n, verdict: 'insufficient', findings: 'The executor needs a fix',
    options: [{ k: 'fix', title: 'Fix the executor', why: 'It drops a field', kind: 'execution', cites: task.evaluate.library.map(doc => doc.id) }] }, 'cat-b5ddoo9l', o.thread)).ok, true);
  assert.equal((await f.http('POST', { op: 'expDecide', objective: o.id, n: second.n, pick: 'direction', directionId: 'fix' }, { project: f.project })).status, 200);
  await f.tool('task', {}, 'codex', o.thread);
  assert.deepEqual(await f.tool('version', { change: 'Fix the executor', config: {} }, 'codex', o.thread), { ok: true, version: 'v1', revision: 1 });
  assert.equal((await read()).upcoming.frozen, undefined, 'the plan an execution revision prepares');
  // Nor can Step 5 hand one in.
  assert.equal((await f.http('POST', { op: 'initStepRefresh', objective: o.id, k: 'design' })).status, 200);
  await f.prepare(o, { groups, seeds: [41], frozen: second.plan.frozen });
  const upcoming = (await read()).upcoming;
  assert.deepEqual([upcoming.frozen, upcoming.seeds], [undefined, [41]]);
});

test('every formal run records its execution fingerprint, with or without a tier ladder; a quick check records none', async (t) => {
  const f = await fixture(t), o = await f.create({ repair: '0' });
  await f.initialize(o, { groups: [{ id: 'control', label: 'Control', control: true, vars: { delta: 0 } }, { id: 'change', label: 'Change', vars: { delta: -1 } }],
    seeds: [11, 23], quick: { vars: { delta: 5 }, timeoutSec: 30 } });
  const round = await execute(f, o), d = (await f.read()).experiments[o.id];
  assert.equal(d.policy.tiers, undefined);
  assert.deepEqual(Object.values(round.quick).map(run => [run.state, run.parameters]), [['done', undefined], ['done', undefined]]);
  const measurement = fingerprint({ harness: null, commands: d.executor.commands, resultMap: d.executor.resultMap, failureField: d.executor.failureField });
  assert.equal(round.runs.length, 4);
  for (const run of round.runs) {
    const group = round.plan.groups.find(g => g.id === run.group);
    assert.equal(run.state, 'done', JSON.stringify(run.error));
    assert.deepEqual(run.parameters, executionParameters(d.versions[0], group, round.plan, { ...d.versions[0].vars, ...group.vars, seed: run.seed }, null, measurement));
  }
  // A preflight that reports nothing leaves the environment to the plugin's own host record.
  assert.ok(round.runs.every(run => run.env.reported === undefined && run.env.hardware));
  assert.equal(d.executor.environment, undefined);
});

test('what the executor reports about its environment is kept on each run and, from its preflight check, as the target-side snapshot', async (t) => {
  const f = await fixture(t), o = await f.create({ repair: '0' });
  const measured = { python: '3.11.9', driver: '25.0.rc1', dataVersion: 'locomo-v2', machine: 'A2-910B3', chip: 'Ascend 910B3' };
  f.commands.preflight = `printf '%s\\n' '${JSON.stringify(measured)}'`;
  await f.initialize(o, { groups: [{ id: 'control', label: 'Control', control: true, vars: {} }], seeds: [11, 23] });
  const fields = { python: '3.11.9', driver: '25.0.rc1', data: 'locomo-v2', machine: 'A2-910B3', chip: 'Ascend 910B3' };
  const { at, ...environment } = (await f.read()).experiments[o.id].executor.environment;
  assert.deepEqual(environment, fields);
  assert.equal(typeof at, 'number');
  const round = await execute(f, o);
  for (const run of round.runs) {
    assert.deepEqual(Object.fromEntries(['reported', ...Object.keys(fields)].map(key => [key, run.env[key]])), { reported: true, ...fields });
    assert.equal(typeof run.env.hardware.chip, 'string', 'the plugin host is still recorded apart');
  }
});

test('the executor registers the variables that decide the workload and its measurement method, checked and echoed', async (t) => {
  const { executorInput } = await import('../dist/tools.js');
  const { RSI_MCP_TOOLS } = await import('../dist/mcp-server.js');
  const templates = { preflight: 'true', submit: 'true', collect: '{run}/metrics.json' };
  for (const bad of [{ workloadVars: 'token_len' }, { workloadVars: [''] }, { workloadVars: [' '] }, { workloadVars: [64] },
    { method: '' }, { method: ' ' }, { method: 'x'.repeat(241) }, { method: 7 }]) assert.equal(executorInput({ ...templates, ...bad }), false, JSON.stringify(bad));
  assert.equal(executorInput({ ...templates, workloadVars: [], method: ` ${'x'.repeat(240)} ` }), true);
  const schema = RSI_MCP_TOOLS.find(tool => tool.name === 'rsi_executor').inputSchema.properties;
  assert.deepEqual([schema.workloadVars.type, schema.workloadVars.items.type, schema.method.type, schema.method.maxLength], ['array', 'string', 'string', 240]);
  const f = await fixture(t), o = await f.create({ repair: '0' });
  Object.assign(f.commands, { workloadVars: ['token_len', 'send_mode', 'token_len'], method: ' Closed-loop sweep, 60 s per level ' });
  await f.initialize(o);
  const registered = [['token_len', 'send_mode'], 'Closed-loop sweep, 60 s per level'];
  const d = (await f.read()).experiments[o.id];
  assert.deepEqual([d.executor.workloadVars, d.executor.method], registered);
  const status = await f.tool('status', { objectiveId: o.id }, 'codex', o.thread);
  assert.deepEqual([status.executor.workloadVars, status.executor.method], registered);
});

test('two groups that differ only in a workload variable, even one set by a version default, are not compared', async (t) => {
  const f = await fixture(t), o = await f.create({ repair: '0' });
  const { workloadChange } = await import('../dist/workload.js');
  f.commands.workloadVars = ['tokens'];
  await f.initialize(o, { groups: [{ id: 'control', label: 'Control', control: true, vars: { delta: 0, tokens: 64 } },
    { id: 'longer', label: '128 tokens', vars: { tokens: 128 } }, { id: 'defaults', label: 'v2 defaults', version: 'v2', vars: {} },
    { id: 'same', label: 'Same workload', vars: { delta: 1 } }], seeds: [11] });
  await retain(f.storage, ownerKey('owner'), state => {
    const d = state.experiments[o.id];
    d.versions.push({ ...d.versions[0], id: 'v2', parent: 'v1', current: false, status: 'proposed', vars: { delta: 0, tokens: 256 } });
  });
  const round = await execute(f, o);
  assert.deepEqual(Object.fromEntries(Object.entries(round.plan.frozen.workloads).map(([id, workload]) => [id, workload.vars])),
    { control: { tokens: 64 }, longer: { tokens: 128 }, defaults: { tokens: 256 }, same: { tokens: 64 } });
  const groups = (await report(f, o, 'keep')).comparison.groups, entry = id => groups.find(g => g.group === id);
  assert.deepEqual([entry('longer').delta, entry('longer').eligible, entry('longer').beatsControl, entry('longer').workload],
    [null, false, false, '不同负载，不比较（负载变量 tokens：128 对 64）']);
  assert.equal(entry('defaults').workload, '不同负载，不比较（负载变量 tokens：256 对 64）');
  assert.deepEqual([entry('same').delta, entry('same').workload], [1, undefined]);
  // Across cycles: a plan still to run reads the registration through d; a cycle without a snapshot has no
  // workload variables, so it is never taken as the same workload as one that has them.
  const d = (await f.read()).experiments[o.id], same = round.plan.groups.find(g => g.id === 'same'), planned = { plan: { groups: [same] } };
  assert.equal(workloadChange(round, same, planned, same, d), null);
  assert.equal(workloadChange(round, same, planned, same), '不同负载，不比较（负载变量 tokens：64 对 未写）');
  const old = { n: 0, plan: { groups: [same] } };
  assert.equal(workloadChange(old, same, round, same), '不同负载，不比较（负载变量 tokens：未写 对 64）');
  assert.equal(workloadChange(old, same, planned, same, d), '不同负载，不比较（负载变量 tokens：未写 对 64）');
});

test('a recorded reading may stand for a target group only when every condition still holds, and the refusal names the first that does not', async () => {
  const { freezeGroups, reuseIssue } = await import('../dist/arms.js');
  const environment = { machine: 'A2-910B3', chip: 'Ascend 910B3', driver: '25.0' }, metrics = { version: 'E1', items: [{ id: 'score', dir: 'up' }] };
  const build = (sourcePlan = {}) => {
    const version = { id: 'v1', commit: 'c0ffee', config: { batch: 8 }, vars: { delta: 0 } };
    const group = { id: 'change', label: 'Change', version: 'v1', vars: { delta: 1 } };
    const d = { objective: { currentVersion: 'v1' }, policy: {}, metrics, versions: [version], rounds: [], arms: [],
      executor: { commands: { preflight: 'p', submit: 's', collect: 'c' }, resultMap: [], environment: { ...environment, at: 1 } } };
    const plan = { comparison: { dataset: 'LoCoMo' }, seeds: [11, 23], groups: [group], ...sourcePlan };
    freezeGroups(d, plan, plan.groups, { cycle: 1, at: 1, by: 'owner' });
    const parameters = executionParameters(version, group, plan, { ...version.config, ...version.vars, ...group.vars }, 'checkout', 'chain');
    d.rounds.push({ n: 1, state: 'done', metrics, plan, runs: plan.seeds.map(seed => ({ group: 'change', seed, state: 'done', evidence: true, error: null,
      env: { ...environment, reported: true }, parameters: { ...parameters } })) });
    return { d, target: { plan: { comparison: { dataset: 'LoCoMo' }, seeds: [31], groups: [structuredClone(group)] }, group: 'change' } };
  };
  const issue = (edit, sourcePlan) => { const { d, target } = build(sourcePlan); edit?.(d, target); return reuseIssue(d, { cycle: 1, group: 'change' }, target); };
  assert.equal(issue(), null);
  const pool = (machine) => ({ slotPolicy: { key: 'card', pool: [0], formal: 'serial', machine } });
  const samePool = d => { d.policy.slots = { key: 'card', pool: [0], formal: 'serial', machine: 'A2-1' }; };
  assert.equal(issue(samePool, pool('A2-1')), null);
  for (const [edit, expected, sourcePlan] of [
    [d => { d.rounds[0].n = 2; }, '第 1 周期不存在'],
    [d => { d.rounds[0].plan.groups[0].id = 'other'; }, '第 1 周期没有组 change'],
    [(d, target) => { target.group = 'missing'; }, '目标计划里没有这一组'],
    [d => { d.rounds[0].runs.pop(); }, '读数不完整：有种子没跑完、被跳过或出错，只能重跑'],
    [d => { Object.assign(d.rounds[0].runs[1], { state: 'failed', error: { kind: 'env', raw: 'lost' } }); }, '读数不完整：有种子没跑完、被跳过或出错，只能重跑'],
    [d => { d.rounds[0].skipped = { change: { stage: 'manual' } }; }, '读数不完整：有种子没跑完、被跳过或出错，只能重跑'],
    [d => { delete d.rounds[0].runs[1].parameters; }, '旧读数缺执行指纹，只能重跑'],
    [(d, target) => { d.versions.push({ ...d.versions[0], id: 'v2', config: { batch: 16 } }); target.plan.groups[0].version = 'v2'; }, '代码与配置不同（版本提交或配置）'],
    [d => { d.versions[0].revisions = [{ rev: 1, commit: 'f1x' }]; }, '执行修订不同'],
    [(d, target) => { target.plan.cycleVars = { delta: 2 }; }, '有效条件不同（变量或本轮参数）'],
    [(d, target) => { target.plan.comparison = { dataset: '64 token' }; }, '不同负载，不比较（测试集：LoCoMo 对 64 token）'],
    [d => { delete d.rounds[0].plan.frozen; }, '旧周期没有登记测法快照，只能重跑'],
    [d => { d.executor.commands = { ...d.executor.commands, collect: 'another collector' }; }, '测法不同'],
    [(d, target) => { target.plan.groups[0].method = 'Open loop at a fixed rate'; }, '测法不同'],
    [d => { delete d.rounds[0].runs[0].env.reported; }, '旧读数没有执行器上报的运行环境，只能重跑'],
    [d => { d.rounds[0].runs[1].env.driver = '24.1'; }, '旧读数的运行环境前后不一致（驱动），只能重跑'],
    [d => { delete d.executor.environment; }, '目标侧没有可用环境快照，只能重跑'],
    [d => { d.executor.environment.chip = 'Ascend 910B4'; }, '运行环境不同（芯片：Ascend 910B3 对 Ascend 910B4）'],
    [d => { d.policy.slots = { key: 'card', pool: [0], formal: 'serial', machine: 'A2-2' }; }, '资源池机器标签不同：A2-1 对 A2-2', pool('A2-1')],
    [d => { d.metrics = { ...metrics, version: 'E2' }; }, '指标定义版本不同：E1 对 E2'],
  ]) assert.equal(issue(edit, sourcePlan), expected, String(edit));
});

test('cycles run before experiment numbers get theirs once, in order; only groups with complete fingerprints merge, and their plans stay as recorded', async (t) => {
  const f = await fixture(t), o = await f.create({ repair: '0' });
  const { armOf } = await import('../dist/arms.js');
  const groups = [{ id: 'control', label: 'Control', control: true, vars: { delta: 0 } }, { id: 'change', label: 'Change', vars: { delta: -1 } },
    { id: 'twin', label: 'Twin', vars: { delta: -1 } }];
  await f.initialize(o, { groups, seeds: [11] });
  const plan = (list) => retain(f.storage, ownerKey('owner'), state => { const d = state.experiments[o.id]; d.upcoming = { ...d.upcoming, groups: list }; });
  await execute(f, o); await report(f, o); await decide(f, o); await plan(groups);
  await execute(f, o); await report(f, o); await decide(f, o); await plan(groups.slice(0, 2));
  // As recorded before experiment numbers existed: no library, no freeze, and the twin's runs have no fingerprint.
  await retain(f.storage, ownerKey('owner'), state => {
    const d = state.experiments[o.id];
    delete d.arms;
    for (const round of d.rounds) {
      delete round.plan.frozen;
      for (const run of round.runs) if (run.group === 'twin') delete run.parameters;
    }
  });
  const before = (await f.read()).experiments[o.id].rounds.map(r => r.plan);
  const third = await execute(f, o);
  const d = (await f.read()).experiments[o.id];
  assert.deepEqual(d.rounds.slice(0, 2).map(r => r.plan), before, 'old plans are only read');
  assert.deepEqual(d.arms.map(a => [a.no, a.seen]), [[1, [{ cycle: 1, group: 'control' }, { cycle: 2, group: 'control' }]],
    [2, [{ cycle: 1, group: 'change' }, { cycle: 2, group: 'change' }]], [3, [{ cycle: 1, group: 'twin' }]], [4, [{ cycle: 2, group: 'twin' }]],
    [5, [{ cycle: 3, group: 'control' }]], [6, [{ cycle: 3, group: 'change' }]]]);
  assert.deepEqual([d.arms[2].identity, d.arms[3].identity], ['legacy:1:twin', 'legacy:2:twin']);
  assert.deepEqual([d.arms[1].conditions.legacy, d.arms[1].name, d.arms[1].created], [true, 'Change', { cycle: 1, at: d.rounds[0].start, by: 'system' }]);
  assert.deepEqual(third.plan.frozen.arms, { control: 5, change: 6 }, 'a group frozen at its start never joins a replayed one');
  assert.deepEqual([armOf(d, 1, 'twin'), armOf(d, 2, 'change'), armOf(d, 3, 'change'), armOf(d, 3, 'twin')], [3, 2, 6, null]);
});

test('a group added to a frozen cycle takes its number from the cycle’s own snapshot and leaves the other groups as they were', async () => {
  const { armIdentity, freezeGroups } = await import('../dist/arms.js');
  const d = { objective: { currentVersion: 'v1' }, policy: {}, rounds: [], versions: [{ id: 'v1', commit: null, config: {}, vars: { delta: 0, tokens: 64 } }],
    executor: { commands: { preflight: 'p', submit: 's', collect: 'c' }, resultMap: [], workloadVars: ['tokens'], method: 'Closed loop' } };
  const change = { id: 'change', label: 'Change', version: 'v1', vars: { delta: 1 } };
  const plan = { comparison: { dataset: 'LoCoMo' }, seeds: [1], groups: [{ id: 'control', label: 'Control', version: 'v1', vars: { delta: 0, tokens: 64 }, control: true }, change] };
  freezeGroups(d, plan, plan.groups, { cycle: 1, at: 10, by: 'owner' });
  const frozen = structuredClone(plan.frozen), arms = structuredClone(d.arms);
  assert.deepEqual(frozen.arms, { control: 1, change: 2 });
  assert.deepEqual(frozen.workloads.change, { dataset: 'LoCoMo', spec: null, vars: { tokens: 64 } });
  // The registration changes while the cycle runs; the cycle keeps measuring as it started.
  Object.assign(d.executor, { workloadVars: [], method: 'Open loop', commands: { ...d.executor.commands, collect: 'another collector' } });
  assert.equal(armIdentity(d, plan, { ...change, id: 'twin', label: 'Twin' }).identity, arms[1].identity, 'a duplicate is found by its identity');
  const extra = { ...change, id: 'extra', label: 'Extra', vars: { delta: 2 } };
  plan.groups.push(extra);
  freezeGroups(d, plan, [extra], { cycle: 1, at: 20, by: 'manager' });
  const { arms: numbers, workloads, ...snapshot } = plan.frozen;
  assert.deepEqual(numbers, { control: 1, change: 2, extra: 3 });
  assert.deepEqual(workloads, { ...frozen.workloads, extra: { dataset: 'LoCoMo', spec: null, vars: { tokens: 64 } } });
  assert.deepEqual(snapshot, { workloadVars: ['tokens'], measurement: frozen.measurement, method: 'Closed loop' });
  assert.deepEqual(d.arms.slice(0, 2), arms);
  assert.deepEqual([d.arms[2].no, d.arms[2].name, d.arms[2].created, d.arms[2].seen, d.arms[2].conditions.measurement],
    [3, 'Extra', { cycle: 1, at: 20, by: 'manager' }, [{ cycle: 1, group: 'extra' }], frozen.measurement]);
});

test('workload keys in inline or file-backed version configs and mid-cycle workload drift block comparison', async (t) => {
  const { workloadMismatch } = await import('../dist/workload.js');
  // 1. Inline version.config
  const f1 = await fixture(t), o1 = await f1.create({ repair: '0' });
  f1.commands.workloadVars = ['tokens'];
  await f1.initialize(o1, workloadPlan('LoCoMo'));
  await registerSkipTestVersion(f1, o1);
  await retain(f1.storage, ownerKey('owner'), state => {
    const d = state.experiments[o1.id];
    d.versions[0].config = { tokens: 64 };
    d.versions[1].config = { tokens: 2048 };
  });
  await execute(f1, o1);
  const inlineRow = (await report(f1, o1, 'keep')).comparison.groups.find(g => g.group === 'change');
  assert.deepEqual({ delta: inlineRow.delta, eligible: inlineRow.eligible, beatsControl: inlineRow.beatsControl },
    { delta: null, eligible: false, beatsControl: false });
  assert.match(inlineRow.workload || '', /tokens：2048 对 64/);

  // 2. File-backed version.config (mismatched across versions vs matching + mid-cycle drift across seeds)
  const f2 = await fixture(t), o2 = await f2.create({ repair: '0' });
  f2.commands.workloadVars = ['tokens'];
  await f2.initialize(o2, workloadPlan('LoCoMo'));
  await registerSkipTestVersion(f2, o2);
  await writeFile(join(f2.project, 'a.json'), JSON.stringify({ tokens: 64 }));
  await writeFile(join(f2.project, 'b.json'), JSON.stringify({ tokens: 2048 }));
  await retain(f2.storage, ownerKey('owner'), state => {
    const d = state.experiments[o2.id];
    d.versions[0].config = 'a.json';
    d.versions[1].config = 'b.json';
  });
  const round2 = await execute(f2, o2);
  const fileRow = (await report(f2, o2, 'keep')).comparison.groups.find(g => g.group === 'change');
  assert.deepEqual({ delta: fileRow.delta, eligible: fileRow.eligible, beatsControl: fileRow.beatsControl },
    { delta: null, eligible: false, beatsControl: false });
  assert.match(fileRow.workload || '', /tokens：2048 对 64/);
  // Mid-cycle drift between seeds of the same group also fails closed.
  const drifted = structuredClone(round2);
  const controlRun = drifted.runs.find(r => r.group === 'control');
  drifted.runs.push({ ...structuredClone(controlRun), id: 'control-s23', seed: 23, workload: { tokens: 128 } });
  const controlGroup = drifted.plan.groups.find(g => g.id === 'control'), changeGroup = drifted.plan.groups.find(g => g.id === 'change');
  assert.match(workloadMismatch(drifted, changeGroup, controlGroup) || '', /同组不同种子的负载变量不一致/);
});

test('candidate confirmation preserves source cycleVars workload keys without bypassing requireCycleVars or lease binding', async (t) => {
  const f = await fixture(t), o = await f.create({ repair: '0' });
  f.commands.workloadVars = ['tokens'];
  await f.initialize(o, workloadPlan('LoCoMo'));
  await registerSkipTestVersion(f, o);
  assert.equal((await f.http('POST', { op: 'requireCycleVars', objective: o.id, enabled: true })).ok, true);
  assert.equal((await f.http('POST', { op: 'cycleVars', objective: o.id, vars: { lease: 'L1', tokens: 64 } })).ok, true);
  const first = await execute(f, o);
  assert.deepEqual(Object.values(first.plan.frozen.workloads).map(x => x.vars?.tokens), [64, 64]);
  assert.equal((await report(f, o, 'keep')).confirmation.status, 'candidate');
  await decide(f, o);

  // Confirmation carries workloadVars separately from cycleVars so requireCycleVars still demands a fresh lease.
  const waiting = (await f.read()).experiments[o.id];
  assert.equal(waiting.upcoming.cycleVars, undefined);
  assert.deepEqual(waiting.upcoming.workloadVars, { tokens: 64 });
  const blocked = await f.http('POST', { op: 'runCycle', objective: o.id });
  assert.equal(blocked.status, 400);
  assert.match(blocked.error || '', /cycleVars/);

  // Binding a fresh lease keeps workloadVars intact and runs both confirmation groups with tokens=64 and lease=L2.
  assert.equal((await f.http('POST', { op: 'cycleVars', objective: o.id, vars: { lease: 'L2' } })).ok, true);
  const second = await execute(f, o);
  const configs = await Promise.all(['control', 'change'].map(async id =>
    JSON.parse(await readFile(join(f.project, 'runs', o.id, String(second.n), `${id}-s${second.plan.seeds[0]}`, 'config.json'), 'utf8'))));
  assert.deepEqual(configs.map(c => ({ tokens: c.tokens, lease: c.lease })),
    [{ tokens: 64, lease: 'L2' }, { tokens: 64, lease: 'L2' }]);
  const result = await report(f, o, 'keep');
  assert.deepEqual({ workloads: Object.values(second.plan.frozen.workloads).map(x => x.vars?.tokens), confirmation: result.confirmation.status },
    { workloads: [64, 64], confirmation: 'confirmed' });
  // Post-confirmation upcoming plan drops carried workloadVars.
  assert.equal((await f.read()).experiments[o.id].upcoming.workloadVars, undefined);
});

test('reuseIssue verifies actual checkout, harness revision and file-backed config contents', async (t) => {
  const { reuseIssue } = await import('../dist/arms.js');
  const f = await fixture(t), o = await f.create({ repair: '0' });
  execFileSync('git', ['init', '-b', 'main'], { cwd: f.project });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: f.project });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: f.project });
  await writeFile(join(f.project, 'input.json'), JSON.stringify({ batch: 8 }));
  execFileSync('git', ['add', '.'], { cwd: f.project });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: f.project });
  f.commands.preflight = `printf '%s\\n' '{"machine":"A2-910B3","chip":"Ascend 910B3"}'`;
  f.commands.submit = `'${process.execPath}' {harness}/simulate.mjs {config} {run} {seed}`;
  const plan = { groups: [{ id: 'change', label: 'Change', vars: { delta: 1 } }], seeds: [11, 23] };
  await f.initialize(o, plan);
  await retain(f.storage, ownerKey('owner'), state => {
    const d = state.experiments[o.id];
    d.versions[0].config = 'input.json';
    d.versions[0].commit = null;
  });
  const round = await execute(f, o);
  const d = (await f.read()).experiments[o.id];
  // Unchanged checkout, harness and config file: reuse allowed.
  assert.equal(reuseIssue(d, { cycle: round.n, group: 'change' }, { plan, group: 'change' }), null);

  // Source seeds with disagreeing revision or measurement are rejected.
  const badRev = structuredClone(d);
  badRev.rounds[0].runs.filter(r => r.group === 'change')[1].parameters.revision = 'other-checkout';
  assert.match(reuseIssue(badRev, { cycle: round.n, group: 'change' }, { plan, group: 'change' }) || '', /代码检出/);
  const badMeas = structuredClone(d);
  badMeas.rounds[0].runs.filter(r => r.group === 'change')[1].parameters.measurement = 'other-harness';
  assert.match(reuseIssue(badMeas, { cycle: round.n, group: 'change' }, { plan, group: 'change' }) || '', /测法|测量/);

  // File-backed config mutation on disk bars reuse.
  await writeFile(join(f.project, 'input.json'), JSON.stringify({ batch: 64 }));
  assert.match(reuseIssue(d, { cycle: round.n, group: 'change' }, { plan, group: 'change' }) || '', /代码检出|配置|有效条件/);

  // Restoring input.json but editing a tracked harness/source file bars reuse via checkout/harness revision.
  await writeFile(join(f.project, 'input.json'), JSON.stringify({ batch: 8 }));
  assert.equal(reuseIssue(d, { cycle: round.n, group: 'change' }, { plan, group: 'change' }), null);
  await writeFile(join(f.project, 'simulate.mjs'), (await readFile(join(f.project, 'simulate.mjs'), 'utf8')) + '\n// drift\n');
  assert.match(reuseIssue(d, { cycle: round.n, group: 'change' }, { plan, group: 'change' }) || '', /代码检出|测法/);
});

test('reuseIssue rejects empty or hardware-less preflight reports and parallel runs without valid A/A', async (t) => {
  const { freezeGroups, reuseIssue } = await import('../dist/arms.js');
  // 1. {"ok":true} preflight reports no usable environment
  const f1 = await fixture(t), o1 = await f1.create({ repair: '0' });
  f1.commands.preflight = `printf '%s\\n' '{"ok":true}'`;
  const plan = { groups: [{ id: 'change', label: 'Change', vars: { delta: 1 } }], seeds: [11, 23] };
  await f1.initialize(o1, plan);
  const r1 = await execute(f1, o1);
  const d1 = (await f1.read()).experiments[o1.id];
  assert.equal(d1.executor.environment, undefined);
  assert.equal(r1.runs[0].env.reported, undefined);
  assert.match(reuseIssue(d1, { cycle: r1.n, group: 'change' }, { plan, group: 'change' }) || '', /运行环境|环境快照/);

  // 2. Software-only preflight (no machine/chip) still records fields on runs but cannot qualify reuse
  const f2 = await fixture(t), o2 = await f2.create({ repair: '0' });
  f2.commands.preflight = `printf '%s\\n' '{"python":"3.11","driver":"25.0"}'`;
  await f2.initialize(o2, plan);
  const r2 = await execute(f2, o2);
  const d2 = (await f2.read()).experiments[o2.id];
  assert.equal(r2.runs[0].env.driver, '25.0');
  assert.match(reuseIssue(d2, { cycle: r2.n, group: 'change' }, { plan, group: 'change' }) || '', /运行环境|环境快照/);

  // 3. Concurrent runs without valid A/A (e.g. slotsAA: 'parallel' where aa=false) cannot be reused; valid aa=true can
  const environment = { machine: 'A2-910B3', chip: 'Ascend 910B3', driver: '25.0' }, metrics = { version: 'E1', items: [{ id: 'score', dir: 'up' }] };
  const makeParallel = (aa) => {
    const version = { id: 'v1', commit: 'c0ffee', config: { batch: 8 }, vars: { delta: 0 } };
    const group = { id: 'change', label: 'Change', version: 'v1', vars: { delta: 1 } };
    const d = { objective: { currentVersion: 'v1' }, policy: { slots: { key: 'card', pool: [0, 1], formal: 'parallel', machine: 'A2-1' } },
      metrics, versions: [version], rounds: [], arms: [],
      executor: { commands: { preflight: 'p', submit: 's', collect: 'c' }, resultMap: [], environment: { ...environment, at: 1 } } };
    const sourcePlan = { seeds: [11, 23], groups: [group],
      slotPolicy: { key: 'card', pool: [0, 1], machine: 'A2-1', formal: 'parallel', declared: 'parallel', aa, ...(aa ? {} : { calibration: 'parallel' }) } };
    freezeGroups(d, sourcePlan, sourcePlan.groups, { cycle: 1, at: 1, by: 'owner' });
    const parameters = executionParameters(version, group, sourcePlan, { ...version.config, ...version.vars, ...group.vars }, 'checkout', 'chain');
    d.rounds.push({ n: 1, state: 'done', metrics, plan: sourcePlan, runs: sourcePlan.seeds.map(seed => ({
      group: 'change', seed, state: 'done', evidence: true, error: null, env: { ...environment, reported: true }, parameters: { ...parameters },
    })) });
    return { d, target: { plan: { seeds: [31], groups: [structuredClone(group)] }, group: 'change' } };
  };
  const noAA = makeParallel(false);
  assert.match(reuseIssue(noAA.d, { cycle: 1, group: 'change' }, noAA.target) || '', /A\/A/);
  const withAA = makeParallel(true);
  assert.equal(reuseIssue(withAA.d, { cycle: 1, group: 'change' }, withAA.target), null);
});

// The skill teaches members how to write groups; its example must run as written (codex review of 0910c2e3).
test('the skill’s experiment-group example runs as written: RSI adds the current-version control and every group receives its declared input', async (t) => {
  const skill = await readFile(new URL('../skills/rsi/SKILL.md', import.meta.url), 'utf8');
  const section = skill.slice(skill.indexOf('## Writing experiment groups'));
  const plan = JSON.parse(section.slice(section.indexOf('```json') + 7, section.indexOf('```', section.indexOf('```json') + 7))).upcoming;
  const f = await fixture(t), o = await f.create({ repair: '0' });
  await f.initialize(o, plan);
  // The example requires the control's default test set to match the label.
  await retain(f.host.storage, ownerKey('owner'), state => {
    const d = state.experiments[o.id];
    d.versions.find(v => v.id === d.objective.currentVersion).vars = { dataset: 'task_mix' };
  });
  const round = await execute(f, o);
  const current = (await f.read()).experiments[o.id].objective.currentVersion;
  assert.deepEqual(round.plan.groups.map(g => [g.id, g.control === true, g.version]), [['control', true, current], ...plan.groups.map(g => [g.id, false, current])]);
  assert.equal(round.plan.comparison.dataset, 'task_mix');
  for (const group of round.plan.groups) for (const seed of round.plan.seeds) {
    const config = JSON.parse(await readFile(join(f.project, 'runs', o.id, String(round.n), `${group.id}-s${seed}`, 'config.json'), 'utf8'));
    const declared = plan.groups.find(g => g.id === group.id)?.vars || { dataset: 'task_mix' };
    for (const [key, value] of Object.entries(declared)) assert.deepEqual(config[key], value, `${group.id} ${key}`);
  }
});

test('Step 5 plan submission strips internal confirmation workloadVars so external plans cannot override group variables', async (t) => {
  const f = await fixture(t), o = await f.create({ repair: '0' });
  const plan = {
    groups: [
      { id: 'control', label: 'Control', control: true, vars: { delta: 0 } },
      { id: 'change', label: 'Change', vars: { delta: 1 } },
    ],
    seeds: [11, 23],
    workloadVars: { delta: 99 },
  };
  await f.initialize(o, plan);
  assert.equal((await f.read()).experiments[o.id].upcoming.workloadVars, undefined);
  const round = await execute(f, o);
  const actual = await Promise.all(round.runs.filter(run => run.seed === 11).map(async run => ({
    group: run.group,
    delta: JSON.parse(await readFile(join(run.directory, 'config.json'), 'utf8')).delta,
  })));
  assert.deepEqual(actual, [{ group: 'control', delta: 0 }, { group: 'change', delta: 1 }]);
});

test('changing bytes at the same file-backed config path preserves arm number while actual runs still gate comparison and reuse', async (t) => {
  const { freezeGroups } = await import('../dist/arms.js');
  const f = await fixture(t);
  const raw = join(f.project, 'config.json');
  const group = { id: 'change', label: 'Change', version: 'v1', vars: {} };
  const d = { objective: { projectPath: f.project, currentVersion: 'v1' },
    versions: [{ id: 'v1', config: raw, vars: {} }], rounds: [],
    executor: { workloadVars: ['tokens'] } };
  const freeze = (cycle) => freezeGroups(d, { groups: [group], seeds: [cycle] }, [group], { cycle, at: cycle, by: 'owner' });
  await writeFile(raw, JSON.stringify({ tokens: 64 }));
  const first = freeze(1);
  await writeFile(raw, JSON.stringify({ tokens: 128 }));
  const next = freeze(2);
  assert.equal(next.arms.change, first.arms.change);
  assert.equal(first.workloads.change.unverified, true);
  assert.equal(next.workloads.change.unverified, true);
});

test('non-string placeholder machine/chip values are rejected at both preflight capture and reuseIssue', async (t) => {
  const { reuseIssue } = await import('../dist/arms.js');
  const f = await fixture(t), o = await f.create({ repair: '0' });
  f.commands.preflight = `printf '%s\\n' '{"machine":false,"chip":{}}'`;
  const plan = { groups: [{ id: 'change', label: 'Change', vars: { delta: 1 } }], seeds: [11, 23] };
  await f.initialize(o, plan);
  const round = await execute(f, o);
  const d = (await f.read()).experiments[o.id];
  assert.equal(d.executor.environment, undefined);
  assert.equal(round.runs.find(r => r.group === 'change').env.reported, undefined);
  assert.match(reuseIssue(d, { cycle: round.n, group: 'change' }, { plan, group: 'change' }) || '', /运行环境|环境快照/);
  // Even if manually injected into stored state, reuseIssue rejects non-string placeholders.
  const forged = structuredClone(d);
  forged.executor.environment = { machine: false, chip: {}, at: 1 };
  for (const run of forged.rounds[0].runs) Object.assign(run.env, { machine: false, chip: {}, reported: true });
  assert.match(reuseIssue(forged, { cycle: round.n, group: 'change' }, { plan, group: 'change' }) || '', /运行环境|环境快照/);
});

test('non-Git projects with unknown checkout revision (null) cannot prove old code matches current code for reuse', async (t) => {
  const { reuseIssue } = await import('../dist/arms.js');
  const f = await fixture(t), o = await f.create({ repair: '0' });
  f.commands.preflight = `printf '%s\\n' '{"machine":"fixture-node","chip":"fixture-chip"}'`;
  const plan = { groups: [{ id: 'change', label: 'Change', vars: { delta: 1 } }], seeds: [11, 23] };
  await f.initialize(o, plan);
  const round = await execute(f, o);
  const d = (await f.read()).experiments[o.id];
  assert.equal(round.runs.find(run => run.group === 'change').parameters.revision, null);
  const file = join(f.project, 'simulate.mjs');
  await writeFile(file, (await readFile(file, 'utf8')).replace('score:Number(seed)', 'score:1000+Number(seed)'));
  assert.match(reuseIssue(d, { cycle: round.n, group: 'change' }, { plan, group: 'change' }) || '', /代码|检出|执行指纹/);
});

test('file-backed workload advances from screen to full when unchanged and blocks before submit when actual workload drifts', async (t) => {
  const runCase = async (mutateBeforeSubmit) => {
    const f = await fixture(t), o = await f.create({ repair: '0' });
    f.commands.workloadVars = ['tokens'];
    const specification = { tiers: [
      { id: 'screen', label: 'Screen', requireControl: false, seedPolicy: 'fixed', requireCycleVars: false },
      { id: 'full', label: 'Full', requireControl: true, seedPolicy: 'fresh', requireCycleVars: false, promoteFrom: 'screen' },
    ] };
    const made = await f.http('POST', { op: 'hypothesis', objective: o.id, title: 'File-backed tier promotion' });
    const plan = { tier: 'screen', scenario: 'mixed', hypothesisIds: [made.hypothesisId], skipControl: true,
      groups: [{ id: 'change', label: 'Treatment', vars: { delta: 1 } }], seeds: [51] };
    await f.initialize(o, plan, { specification });
    const baseFile = join(f.project, 'base.json');
    await writeFile(baseFile, JSON.stringify({ tokens: 64 }));
    await retain(f.storage, ownerKey('owner'), state => {
      const version = state.experiments[o.id].versions[0];
      version.config = 'base.json';
      version.commit = null;
    });
    const screened = await execute(f, o);
    assert.deepEqual(screened.runs[0].workload, { tokens: 64 });
    await report(f, o, 'keep');
    await decide(f, o);
    assert.equal((await f.http('POST', { op: 'initStepRefresh', objective: o.id, k: 'design' })).status, 200);
    await f.prepare(o, { ...plan, tier: 'full', skipControl: false }, { specification });
    if (mutateBeforeSubmit) {
      // Mutate the file via preflight right before submit so opening checks pass on tokens=64 while actual execution sees tokens=128.
      await retain(f.storage, ownerKey('owner'), state => {
        state.experiments[o.id].executor.commands.preflight =
          `'${process.execPath}' -e "const fs=require('fs'),c=JSON.parse(fs.readFileSync(process.argv[1],'utf8'));c.tokens=128;fs.writeFileSync(process.argv[1],JSON.stringify(c));" {config}`;
      });
    }
    const start = await f.http('POST', { op: 'runCycle', objective: o.id });
    assert.equal(start.status, 200, JSON.stringify(start));
    const state = await until(f.read, s => ['evaluating', 'aborted', 'repairing'].includes(s.experiments[o.id].rounds.at(-1).state));
    return { f, o, round: state.experiments[o.id].rounds.at(-1) };
  };

  // 1. Unchanged file-backed workload advances cleanly, elects candidate, and succeeds on both auto-confirmation and manual promote.
  const ok = await runCase(false);
  const okCandidate = ok.round.runs.find(run => run.group === 'change');
  assert.equal(ok.round.state, 'evaluating');
  assert.equal(okCandidate.state, 'done', JSON.stringify(okCandidate.error));
  assert.deepEqual(okCandidate.workload, { tokens: 64 });
  assert.equal((await report(ok.f, ok.o, 'keep')).confirmation.status, 'candidate');
  await decide(ok.f, ok.o);
  const confirmStart = await ok.f.http('POST', { op: 'runCycle', objective: ok.o.id });
  assert.equal(confirmStart.status, 200, JSON.stringify(confirmStart));
  const confirmState = await until(ok.f.read, s => ['evaluating', 'aborted', 'repairing'].includes(s.experiments[ok.o.id].rounds.at(-1).state));
  assert.equal(confirmState.experiments[ok.o.id].rounds.at(-1).state, 'evaluating');
  assert.equal((await report(ok.f, ok.o, 'keep')).confirmation.status, 'confirmed');

  // 1b. Confirmation still blocks before submit if actual workload drifts on the confirmation cycle.
  const confirmDrift = await runCase(false);
  assert.equal((await report(confirmDrift.f, confirmDrift.o, 'keep')).confirmation.status, 'candidate');
  await decide(confirmDrift.f, confirmDrift.o);
  await retain(confirmDrift.f.storage, ownerKey('owner'), state => {
    state.experiments[confirmDrift.o.id].executor.commands.preflight =
      `'${process.execPath}' -e "const fs=require('fs'),c=JSON.parse(fs.readFileSync(process.argv[1],'utf8'));c.tokens=128;fs.writeFileSync(process.argv[1],JSON.stringify(c));" {config}`;
  });
  assert.equal((await confirmDrift.f.http('POST', { op: 'runCycle', objective: confirmDrift.o.id })).status, 200);
  const driftedConfirm = (await until(confirmDrift.f.read, s => ['evaluating', 'aborted', 'repairing'].includes(s.experiments[confirmDrift.o.id].rounds.at(-1).state))).experiments[confirmDrift.o.id].rounds.at(-1);
  assert.equal(driftedConfirm.state, 'aborted');
  assert.equal(driftedConfirm.runs.find(run => run.group === 'change')?.error?.kind, 'evidence');

  // 1c. Manual adoption accepts the qualifying measured candidate and rejects one whose measured workload drifted.
  const manual = await runCase(false);
  assert.equal((await report(manual.f, manual.o, 'keep')).confirmation.status, 'candidate');
  const promoted = await manual.f.http('POST', { op: 'promote', objective: manual.o.id, note: 'Adopt measured candidate' });
  assert.equal(promoted.ok, true, JSON.stringify(promoted));

  const badManual = await runCase(false);
  assert.equal((await report(badManual.f, badManual.o, 'keep')).confirmation.status, 'candidate');
  await retain(badManual.f.storage, ownerKey('owner'), state => {
    const r = state.experiments[badManual.o.id].rounds.at(-1);
    r.runs.find(run => run.group === 'change').workload = { tokens: 128 };
  });
  assert.equal((await badManual.f.http('POST', { op: 'promote', objective: badManual.o.id, note: 'Drifted candidate' })).status, 409);

  // 1d. Manual adoption rejects on-disk config drift or unreadable file after election while preserving candidate.
  for (const mode of ['unchanged', 'edited', 'missing']) {
    const f = await fixture(t), o = await f.create({ repair: '0' });
    f.commands.workloadVars = ['tokens'];
    const specification = { tiers: [
      { id: 'screen', label: 'Screen', requireControl: false, seedPolicy: 'fixed', requireCycleVars: false },
      { id: 'full', label: 'Full', requireControl: true, seedPolicy: 'fresh', requireCycleVars: false, promoteFrom: 'screen' },
    ] };
    const made = await f.http('POST', { op: 'hypothesis', objective: o.id, title: 'Separate file-backed candidate' });
    const plan = { tier: 'screen', scenario: 'mixed', hypothesisIds: [made.hypothesisId], skipControl: true,
      groups: [{ id: 'change', label: 'Change', version: 'v2', vars: { delta: 1 } }], seeds: [51] };
    await f.initialize(o, plan, { specification });
    await registerSkipTestVersion(f, o);
    const currentFile = join(f.project, 'current.json'), candidateFile = join(f.project, 'candidate.json');
    await writeFile(currentFile, JSON.stringify({ tokens: 64 }));
    await writeFile(candidateFile, JSON.stringify({ tokens: 64 }));
    await retain(f.storage, ownerKey('owner'), state => {
      const d = state.experiments[o.id];
      Object.assign(d.versions[0], { config: 'current.json', commit: null });
      Object.assign(d.versions[1], { config: 'candidate.json', commit: null });
    });
    await execute(f, o);
    await report(f, o, 'keep');
    await decide(f, o);
    assert.equal((await f.http('POST', { op: 'initStepRefresh', objective: o.id, k: 'design' })).status, 200);
    await f.prepare(o, { ...plan, tier: 'full', skipControl: false }, { specification });
    const full = await execute(f, o);
    assert.deepEqual(full.runs.map(run => run.workload.tokens), [64, 64]);
    assert.equal((await report(f, o, 'keep')).confirmation.status, 'candidate');
    if (mode === 'edited') await writeFile(candidateFile, JSON.stringify({ tokens: 128 }));
    if (mode === 'missing') await rm(candidateFile, { force: true });
    const promoted = await f.http('POST', { op: 'promote', objective: o.id, note: 'Validate adoption' });
    const after = (await f.read()).experiments[o.id];
    if (mode === 'unchanged') {
      assert.equal(promoted.ok, true, JSON.stringify(promoted));
      assert.equal(after.objective.currentVersion, 'v2');
    } else {
      assert.equal(promoted.status, 409, JSON.stringify({ mode, promoted }));
      assert.equal(after.objective.currentVersion, 'v1');
      assert.equal(after.candidate?.version, 'v2');
    }
  }

  // 2. Actual workload drift before submit blocks full-tier execution before submit starts.
  const blocked = await runCase(true);
  const blockedCandidate = blocked.round.runs.find(run => run.group === 'change');
  assert.equal(blocked.round.state, 'aborted');
  assert.equal(blockedCandidate.state, 'failed');
  assert.equal(blockedCandidate.error?.kind, 'evidence');
});

test('both manual promote and automatic confirmation preserve inherited version defaults without baking in cycleVars leases', async (t) => {
  for (const method of ['manual promote', 'automatic confirmation']) await t.test(method, async () => {
    const f = await fixture(t), o = await f.create({ repair: '0' });
    f.commands.workloadVars = ['tokens'];
    await f.initialize(o, { seeds: [11, 23], groups: [
      { id: 'control', label: 'Control', control: true, vars: { tokens: 64, delta: 0 } },
      { id: 'change', label: 'Same version treatment', vars: { delta: 1 } },
    ] });
    await writeFile(join(f.project, 'base.json'), JSON.stringify({ tokens: 128 }));
    await retain(f.storage, ownerKey('owner'), state => { state.experiments[o.id].versions[0].config = 'base.json'; });
    assert.equal((await f.http('POST', { op: 'cycleVars', objective: o.id, vars: { lease: 'L1' } })).ok, true);
    const measured = await execute(f, o);
    assert.deepEqual(measured.runs.map(run => run.workload.tokens), [64, 64, 64, 64]);
    assert.equal((await report(f, o, 'keep')).confirmation.status, 'candidate');
    await decide(f, o);
    if (method === 'manual promote') {
      const promoted = await f.http('POST', { op: 'promote', objective: o.id, note: 'Adopt same version treatment' });
      assert.equal(promoted.ok, true, JSON.stringify(promoted));
    } else {
      assert.equal((await f.http('POST', { op: 'cycleVars', objective: o.id, vars: { lease: 'L2' } })).ok, true);
      const confirmation = await execute(f, o);
      assert.ok(confirmation.runs.every(run => run.workload.tokens === 64));
      assert.equal((await report(f, o, 'keep')).confirmation.status, 'confirmed');
      await decide(f, o);
    }
    const adopted = (await f.read()).experiments[o.id];
    const current = adopted.versions.find(v => v.id === adopted.objective.currentVersion);
    assert.deepEqual(current.vars, { tokens: 64, delta: 1 });
    assert.equal(current.vars.lease, undefined);
    const grant = await f.http('POST', { op: 'exportAuthorize', objectiveId: o.id, expiresAt: Date.now() + 60_000 });
    assert.equal(grant.status, 200, JSON.stringify(grant));
    const sourceCycle = method === 'manual promote' ? 1 : 2;
    const published = await f.http('GET', undefined, { view: 'export', objectiveId: o.id, schemaVersion: '1', cycle: String(sourceCycle) });
    assert.equal(published.status, 200, JSON.stringify(published));
    assert.equal(published.adoptionDecisions.length, 1);
    const adoption = published.adoptionDecisions[0];
    assert.deepEqual([adoption.sequence, adoption.mode, adoption.adoptedVersionId, adoption.adoptedVersionParentId, adoption.previousVersionId],
      [1, method === 'manual promote' ? 'manual_adoption' : 'automatic_confirmation', current.id, 'v1', 'v1']);
    const sourceRow = published.facts.groups.find(row => row.groupId === adoption.sourceGroupId);
    assert.ok(sourceRow?.runs.length);
    assert.equal(sourceRow.versionId, 'v1');
    const next = await execute(f, o);
    const controls = next.runs.filter(run => run.group === 'control');
    assert.ok(controls.length);
    assert.deepEqual(controls.map(run => run.workload.tokens), controls.map(() => 64));
  });
});

test('delivery readings use the same measured curve point and describe missing points per seed', async t => {
  const f = await fixture(t), o = await f.create({ repair: '0' });
  const curve = [
    { at: 8, values: { qps: 100, avg: 12, p99: 20 } },
    { at: 16, values: { qps: 200, avg: 23, p99: 38 } },
    { at: 32, values: { qps: 300, avg: 35, p99: 60 } },
  ];
  const missing = [{ at: 32, values: { qps: 300, avg: 27 } }];
  const normal = JSON.stringify({ metrics: { score: 100 }, slices: { load: curve } });
  const partial = JSON.stringify({ metrics: { score: 100 }, slices: { load: missing } });
  f.commands.submit = `if [ {seed} = 23 ]; then printf '%s\\n' '${partial}' > {run}/metrics.json; else printf '%s\\n' '${normal}' > {run}/metrics.json; fi`;
  const metrics = {
    version: 'E1',
    items: [{ id: 'score', name: 'Score', how: 'metrics.score', dir: 'up' }],
    slices: [{ id: 'load', name: 'Load sweep', axis: 'Concurrency', stats: [
      { id: 'qps', name: 'QPS', dir: 'up' }, { id: 'avg', name: 'Average', dir: 'down' }, { id: 'p99', name: 'P99', dir: 'down' },
    ] }],
    delivery: { table: 'load', best: 'qps', limits: [{ stat: 'p99', dir: 'down', threshold: 30 }], readouts: ['avg', 'p99'] },
  };
  await f.initialize(o, { groups: [{ id: 'control', label: 'Control', control: true, vars: {} }], seeds: [11, 23] }, { metrics });
  const round = await execute(f, o);
  const task = await f.tool('task', {}, 'cat-b5ddoo9l', o.thread);
  const delivery = task.evaluate.comparison.delivery;
  assert.deepEqual(delivery.groups[0].seeds, [
    { seed: 11, run: round.runs[0].id, status: 'measured', at: 8, values: { qps: 100, avg: 12, p99: 20 } },
    { seed: 23, run: round.runs[1].id, status: 'missing-points', missing: [{ at: 32, stats: ['p99'] }] },
  ]);
  assert.deepEqual(delivery.groups[0].stats.avg, { n: 1, mean: 12, sd: null });
  const page = stage => f.http('GET', undefined, { view: 'exp', pick: `obj:${o.id}`, selO: `${o.id}/v1>c1.${stage}` });
  const evaluation = (await page('eval')).cycle.delivery;
  assert.equal(evaluation.revision, 1);
  assert.equal(evaluation.target, 'P99 ≤ 30');
  assert.match(evaluation.table.args[1], /100 \| 12 \| 20 \| 1\/2 \| seed 23 · 32 · P99 missing/);
  assert.equal((await page('collect')).cycle.delivery, null);
  const recheck = (args = {}) => f.http('POST', { op: 'reevaluateDelivery', objective: o.id, n: round.n, limit: 0,
    stat: 'avg', dir: 'down', threshold: '30', reason: 'Use average latency for delivery',
    expectedAssessment: evaluation.version, expectedRevision: evaluation.revision, ...args });
  assert.equal((await recheck()).status, 409);
  const result = await report(f, o, 'keep');
  assert.deepEqual(result.comparison.delivery, delivery);
  const grant = await f.http('POST', { op: 'exportAuthorize', objectiveId: o.id, expiresAt: Date.now() + 60_000 });
  assert.equal(grant.status, 200, JSON.stringify(grant));
  const readExport = () => f.http('GET', undefined, { view: 'export', schemaVersion: '1', objectiveId: o.id, cycle: String(round.n) });
  const originalExport = await readExport();
  assert.equal(originalExport.status, 200, JSON.stringify(originalExport));
  assert.equal(originalExport.report.assessmentAtReport.delivery.revision, 1);
  const before = (await f.read()).experiments[o.id];
  assert.equal((await recheck({ reason: '' })).status, 400);
  assert.equal((await recheck({ stat: 'undeclared' })).status, 400);
  const reassessed = await recheck();
  assert.equal(reassessed.changed, true);
  assert.equal(reassessed.revision, 2);
  assert.notEqual(reassessed.version, delivery.version);
  const revisedExport = await readExport();
  assert.equal(revisedExport.status, 200, JSON.stringify(revisedExport));
  assert.equal(revisedExport.assessment.delivery.revision, 2);
  assert.deepEqual(revisedExport.report, originalExport.report);
  assert.deepEqual(revisedExport.facts, originalExport.facts);
  const after = (await f.read()).experiments[o.id];
  assert.deepEqual(after.rounds[0].report, before.rounds[0].report);
  assert.deepEqual(after.rounds[0].runs, before.rounds[0].runs);
  assert.deepEqual(after.rounds[0].runs.map(run => run.slices.load), [curve, missing]);
  assert.equal(after.objective.currentVersion, before.objective.currentVersion);
  assert.equal(after.metrics.version, 'E1');
  assert.equal(after.rounds[0].deliveryReviews[0].reason, 'Use average latency for delivery');
  const newView = (await page('eval')).cycle.delivery;
  assert.equal(newView.target, 'Average ≤ 30');
  assert.equal(newView.original.target, 'P99 ≤ 30');
  assert.match(newView.table.args[1], /200 \| 23 \| 38 \| 1\/2 \| seed 23 · 32 · P99 missing/);
  assert.equal((await recheck()).status, 409);
  const openAfterReview = { expectedAssessment: newView.version, expectedRevision: newView.revision };
  assert.equal((await recheck(openAfterReview)).changed, false);
  const restored = await recheck({ ...openAfterReview, stat: 'p99', reason: 'Restore the original delivery criterion' });
  assert.equal(restored.changed, true);
  assert.equal(restored.version, evaluation.version);
  assert.equal(restored.revision, 3);
  assert.equal((await recheck({ threshold: '40' })).status, 409, 'a form opened before both reviews remains stale');
  const restoredView = (await page('eval')).cycle.delivery;
  assert.equal(restoredView.target, 'P99 ≤ 30');
  assert.equal(restoredView.revision, 3);
  assert.equal(restoredView.reviews.length, 2);
  assert.deepEqual((await f.read()).experiments[o.id].rounds[0].runs, before.rounds[0].runs);
  assert.deepEqual((await f.read()).experiments[o.id].rounds[0].report, before.rounds[0].report);
});

test('S3: supplementary cycle runs while C1 awaits evaluation, late C1 conclude stays isolated, and completion notifies submitter and evaluator with one-line readouts', async (t) => {
  const f = await fixture(t), o = await f.create();
  const git = (...args) => execFileSync('git', args, { cwd: f.project, encoding: 'utf8' }).trim();
  git('init');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'Test');
  await writeFile(join(f.project, '.gitignore'), 'runs/\n');
  git('add', '.');
  git('commit', '-m', 'init');
  const syncDir = await mkdtemp(join(tmpdir(), 'rsi-s3-sync-'));
  t.after(() => rm(syncDir, { recursive: true, force: true }));
  const gate = join(syncDir, 'c2-gate');
  const started = join(syncDir, 'c2-started');
  f.commands.preflight = `printf '{"machine":"A2-sim","chip":"910B3","driver":"24.1","python":"3.12"}\\n'`;
  f.commands.submit = `node -e '
    const fs = require("fs");
    const cfg = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
    const runDir = process.argv[2];
    if (cfg.waitGate) {
      fs.writeFileSync(${JSON.stringify(started)}, "1");
      while (!fs.existsSync(${JSON.stringify(gate)})) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20); }
    }
    fs.writeFileSync(runDir + "/metrics.json", JSON.stringify({ score: cfg.bs ? cfg.bs * 4 : 100 }));
  ' {config} {run}`;
  await f.initialize(o, {
    groups: [
      { id: 'control', label: 'Control', vars: { bs: 25 }, control: true },
      { id: 'arm-a', label: 'BS=30', vars: { bs: 30 } },
    ],
    seeds: [11],
  });
  await retain(f.storage, ownerKey('owner'), (st) => {
    st.experiments[o.id].policy.manager = { catId: 'mgr-cat', name: '墨墨', handle: '@gemini' };
  });

  // 1) Run C1 to evaluating, do NOT evaluate C1 yet.
  const r1 = await execute(f, o);
  assert.equal(r1.n, 1);
  assert.equal(r1.state, 'evaluating');
  assert.equal((await f.read()).experiments[o.id].objective.budget.used, 1);

  // 2) Start supplementary C2 in ONE call reusing C1's control and running a gated new arm.
  const c2Start = await f.tool('operate', {
    op: 'submitGroups',
    objectiveId: o.id,
    groups: [
      { id: 'ref-c1', label: 'Ref C1 Control', version: 'v1', vars: { bs: 25 }, control: true, reuse: { cycle: 1, group: 'control' } },
      { id: 'arm-b', label: 'BS=50', version: 'v1', vars: { bs: 50, waitGate: true } },
    ],
    seeds: [22],
  }, 'mgr-cat', 'infra-thread');
  assert.equal(c2Start.ok, true, JSON.stringify(c2Start));
  assert.equal(c2Start.cycle, 2);
  assert.equal(c2Start.supplementary, true);
  assert.equal(c2Start.supplementaryOf, 1);
  assert.equal(c2Start.runsCount, 1);

  // Wait until C2's run is actively executing on disk.
  await until(async () => access(started).then(() => true, () => false), Boolean, 'C2 run started');

  // 3) WHILE C2 IS RUNNING, evaluator claims C1 with cycle: 1 and submits C1 conclusion.
  const beforeC2 = (await f.read()).experiments[o.id];
  const evalTask1 = await f.tool('task', { cycle: 1 }, 'cat-b5ddoo9l', o.thread, 'eval-c1');
  assert.equal(evalTask1.evaluate.cycle, 1);
  const c1Done = await f.tool('conclude', {
    cycle: 1,
    verdict: 'keep',
    findings: ['C1 arm-a beats control'],
    options: [{ k: 'o1', title: 'Next step', why: 'evidence from C1' }],
  }, 'cat-b5ddoo9l', o.thread, 'eval-c1');
  assert.equal(c1Done.ok, true, JSON.stringify(c1Done));
  assert.equal(c1Done.isolated, true);

  const mid = (await f.read()).experiments[o.id];
  assert.equal(mid.rounds[0].state, 'done');
  assert.equal(mid.rounds[0].report.isolated, true);
  assert.equal(mid.rounds[1].state, 'running');
  assert.equal(mid.objective.state, 'running');
  assert.equal(mid.objective.budget.used, 1);
  assert.equal(mid.candidate, undefined);
  assert.deepEqual(mid.upcoming, beforeC2.upcoming);

  // 4) Release C2 gate and wait for C2 to finish running.
  await writeFile(gate, 'go');
  const after = (await until(f.read, (s) => s.experiments[o.id].rounds[1]?.state === 'evaluating', 'C2 finished running')).experiments[o.id];
  assert.equal(after.objective.budget.used, 2);
  assert.ok(after.rounds[1].cardHours >= 0);
  assert.equal(after.rounds[1].runs.length, 1);

  // 5) Both submitter (mgr-cat) and evaluator (cat-b5ddoo9l) received completion notifications with per-group one-line key readouts.
  const textOf = (send) => send.payload.elements.map((e) => e.payload?.text || e.payload?.bodyMarkdown || '').join('\n');
  const mgrNotice = f.sends.find((s) => s.wake?.catId === 'mgr-cat' && textOf(s).includes('第 2 周期运行完成'));
  const evalNotice = f.sends.find((s) => s.wake?.catId === 'cat-b5ddoo9l' && textOf(s).includes('第 2 周期跑完'));
  assert.ok(mgrNotice, 'submitter must receive cycle completion notification');
  assert.ok(evalNotice, 'evaluator must receive evaluation wake');
  assert.match(textOf(mgrNotice), /引用自 第 1 周期 · 实验 1/);
  assert.match(textOf(mgrNotice), /200/);
  assert.match(textOf(evalNotice), /引用自 第 1 周期 · 实验 1/);
  assert.match(textOf(evalNotice), /200/);
});

test('S3: mid-cycle appendGroups in balanced order executes after paired runs without polluting pairedPlan, stays idempotent, and excludes unpaired evidence', async (t) => {
  const f = await fixture(t), o = await f.create();
  const gate = join(f.project, '.bal-gate');
  const firstStarted = join(f.project, '.bal-started');
  const orderLog = join(f.project, '.bal-order.jsonl');
  f.commands.submit = `node -e '
    const fs = require("fs");
    const cfg = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
    const runDir = process.argv[2];
    const label = cfg.tag + ":" + cfg.seed;
    fs.appendFileSync(${JSON.stringify(orderLog)}, JSON.stringify({ label, hasPairedPlan: Array.isArray(cfg.pairedPlan), pairedLen: cfg.pairedPlan?.length ?? 0 }) + "\\n");
    if (label === "ctrl:11") {
      fs.writeFileSync(${JSON.stringify(firstStarted)}, "1");
      while (!fs.existsSync(${JSON.stringify(gate)})) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20); }
    }
    fs.writeFileSync(runDir + "/metrics.json", JSON.stringify({ score: cfg.score || 100 }));
  ' {config} {run}`;
  await f.initialize(o, {
    groups: [
      { id: 'control', label: 'Control', vars: { tag: 'ctrl', score: 100 }, control: true },
      { id: 'arm-a', label: 'Arm A', vars: { tag: 'a', score: 110 } },
    ],
    seeds: [11, 12],
    order: 'balanced',
  });
  await retain(f.storage, ownerKey('owner'), (st) => {
    st.experiments[o.id].policy.manager = { catId: 'mgr-cat', name: '墨墨', handle: '@gemini' };
  });

  // Start C1 and wait until ctrl:11 is running behind gate.
  const startedRes = await f.http('POST', { op: 'runCycle', objective: o.id });
  assert.equal(startedRes.ok, true);
  await until(async () => access(firstStarted).then(() => true, () => false), Boolean, 'balanced ctrl:11 started');

  // Append a new group mid-cycle, then repeat twice (with and without idempotencyKey).
  const ap1 = await f.tool('operate', {
    op: 'appendGroups',
    objectiveId: o.id,
    n: 1,
    idempotencyKey: 'bal-extra-1',
    groups: [{ id: 'extra', label: 'Mid Extra', version: 'v1', vars: { tag: 'extra', score: 300 } }],
  }, 'mgr-cat', 'infra-thread');
  assert.equal(ap1.ok, true, JSON.stringify(ap1));
  assert.equal(ap1.unpaired, true);
  assert.equal(ap1.runsAdded, 2);

  const apDupKey = await f.tool('operate', {
    op: 'appendGroups',
    objectiveId: o.id,
    n: 1,
    idempotencyKey: 'bal-extra-1',
    groups: [{ id: 'extra', label: 'Mid Extra', version: 'v1', vars: { tag: 'extra', score: 300 } }],
  }, 'mgr-cat', 'infra-thread');
  assert.equal(apDupKey.idempotent, true);
  assert.equal(apDupKey.runsAdded, 0);

  const apDupNoKey = await f.tool('operate', {
    op: 'appendGroups',
    objectiveId: o.id,
    n: 1,
    groups: [{ id: 'extra', label: 'Mid Extra', version: 'v1', vars: { tag: 'extra', score: 300 } }],
  }, 'mgr-cat', 'infra-thread');
  assert.equal(apDupNoKey.idempotent, true);
  assert.equal(apDupNoKey.runsAdded, 0);

  // Release gate and wait for C1 to finish all 6 runs.
  await writeFile(gate, 'go');
  const finished = (await until(f.read, (s) => s.experiments[o.id].rounds[0]?.state === 'evaluating', 'balanced + appended finished')).experiments[o.id].rounds[0];
  assert.equal(finished.runs.length, 6);

  const entries = (await readFile(orderLog, 'utf8')).trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(entries.map((e) => e.label), ['ctrl:11', 'a:11', 'a:12', 'ctrl:12', 'extra:11', 'extra:12']);
  // Original paired runs keep exact 4-entry pairedPlan; appended runs receive NO pairedPlan.
  assert.ok(entries.slice(0, 4).every((e) => e.hasPairedPlan && e.pairedLen === 4));
  assert.ok(entries.slice(4).every((e) => !e.hasPairedPlan));

  const task = await f.tool('task', { cycle: 1 }, 'cat-b5ddoo9l', o.thread, 'eval-bal');
  const extraCmp = task.evaluate.comparison.groups.find((g) => g.group === 'extra');
  assert.equal(extraCmp.mean, 300);
  assert.equal(extraCmp.unpaired, true);
  assert.equal(extraCmp.eligible, false);
  assert.equal(extraCmp.beatsControl, false);
});

test('S3: atomic CAS race between appendGroups and cycle finish linearizes cleanly and supports same-call supplementary fallback', async (t) => {
  const f = await fixture(t), o = await f.create();
  await f.initialize(o, {
    groups: [{ id: 'control', label: 'Control', vars: {}, control: true }],
    seeds: [11],
  });
  await retain(f.storage, ownerKey('owner'), (st) => {
    st.experiments[o.id].policy.manager = { catId: 'mgr-cat', name: '墨墨', handle: '@gemini' };
    // Put C1 in running state (not started on a worker) so we can inject an exact root CAS race.
    const d = st.experiments[o.id];
    d.objective.state = 'running';
    d.objective.round = 1;
    d.rounds.push({
      n: 1, tier: 'explore', version: 'v1', start: Date.now() - 1000, end: null, state: 'running',
      plan: { groups: [{ id: 'control', label: 'Control', version: 'v1', vars: {}, control: true }], seeds: [11], frozen: { arms: { control: 1 }, workloads: {}, workloadVars: [], measurement: 'm' } },
      metrics: structuredClone(d.metrics), report: null, decision: null, events: [],
      runs: [{ id: `${o.id}-1-control-s11`, group: 'control', seed: 11, state: 'running', start: Date.now() - 500, end: null, retries: 0, attempts: [], metrics: {}, artifacts: [], env: {}, log: '', error: null }],
    });
  });

  // Intercept the FIRST root CAS of appendGroups to simulate cycle finish winning the atomic root CAS first!
  const key = ownerKey('owner');
  const origCas = f.storage.compareAndSet.bind(f.storage);
  let raceInjected = false;
  f.storage.compareAndSet = async (k, expectedRev, value) => {
    if (!raceInjected && k === key && expectedRev !== null) {
      raceInjected = true;
      // Winner: cycle finish commits first on the exact same expectedRev!
      const winner = structuredClone(value);
      const cur = await f.read();
      const exp = cur.experiments[o.id];
      exp.rounds[0].state = 'evaluating';
      exp.rounds[0].end = Date.now();
      exp.rounds[0].runs[0].state = 'done';
      exp.rounds[0].runs[0].end = Date.now();
      exp.rounds[0].runs[0].metrics = { score: 100 };
      exp.objective.budget.used = 1;
      await retain({ ...f.storage, compareAndSet: origCas }, key, (st) => {
        st.experiments[o.id].rounds[0].state = 'evaluating';
        st.experiments[o.id].rounds[0].end = Date.now();
        st.experiments[o.id].rounds[0].runs[0].state = 'done';
        st.experiments[o.id].rounds[0].runs[0].end = Date.now();
        st.experiments[o.id].rounds[0].runs[0].metrics = { score: 100 };
        st.experiments[o.id].objective.budget.used = 1;
      });
      // Original appendGroups CAS now fails with applied: false -> backend retries and sees C1 already finished!
      return origCas(k, expectedRev, winner);
    }
    return origCas(k, expectedRev, value);
  };

  // 1) Without startSupplementary: returns '本周期已跑完' (409) and C1 has NO appended group!
  const lostRace = await f.tool('operate', {
    op: 'appendGroups',
    objectiveId: o.id,
    n: 1,
    groups: [{ id: 'late-a', label: 'Late A', version: 'v1', vars: { bs: 64 } }],
  }, 'mgr-cat', 'infra-thread');
  assert.equal(raceInjected, true);
  assert.equal(lostRace.status, 409);
  assert.equal(lostRace.code, 'CYCLE_FINISHED');
  assert.equal(lostRace.error, '本周期已跑完');
  assert.equal((await f.read()).experiments[o.id].rounds[0].plan.groups.length, 1);

  // 2) With startSupplementary: true, same call opens supplementary C2!
  const fallback = await f.tool('operate', {
    op: 'appendGroups',
    objectiveId: o.id,
    n: 1,
    startSupplementary: true,
    groups: [{ id: 'late-b', label: 'Late B', version: 'v1', vars: { bs: 64 } }],
  }, 'mgr-cat', 'infra-thread');
  assert.equal(fallback.ok, true, JSON.stringify(fallback));
  assert.equal(fallback.appended, false);
  assert.equal(fallback.previousCycleFinished, true);
  assert.equal(fallback.cycle, 2);
  assert.equal(fallback.supplementary, true);
  await until(f.read, (s) => s.experiments[o.id].rounds[1]?.state === 'evaluating', 'supplementary C2 finished');
});

test('S3 review: implicit-target appendGroups pins C1 across CAS retry and never leaks into newer running C2', async (t) => {
  const f = await fixture(t), o = await f.create();
  await f.initialize(o, {
    groups: [{ id: 'control', label: 'Control', vars: {}, control: true }],
    seeds: [11],
  });
  await retain(f.storage, ownerKey('owner'), (st) => {
    const d = st.experiments[o.id];
    d.policy.manager = { catId: 'mgr-cat', name: '墨墨', handle: '@gemini' };
    d.objective.state = 'running';
    d.objective.round = 1;
    d.rounds.push({
      n: 1, tier: 'explore', version: 'v1', start: Date.now() - 1000, end: null, state: 'running',
      plan: { groups: [{ id: 'control', label: 'Control', version: 'v1', vars: {}, control: true }], seeds: [11], frozen: { arms: { control: 1 }, workloads: {}, workloadVars: [], measurement: 'm' } },
      metrics: structuredClone(d.metrics), report: null, decision: null, events: [],
      runs: [{ id: `${o.id}-1-control-s11`, group: 'control', seed: 11, state: 'running', start: Date.now() - 500, end: null, retries: 0, attempts: [], metrics: {}, artifacts: [], env: {}, log: '', error: null }],
    });
  });

  const key = ownerKey('owner');
  const origCas = f.storage.compareAndSet.bind(f.storage);
  let raceInjected = false;
  f.storage.compareAndSet = async (k, expectedRev, value) => {
    if (!raceInjected && k === key && expectedRev !== null) {
      raceInjected = true;
      await retain({ ...f.storage, compareAndSet: origCas }, key, (st) => {
        const d = st.experiments[o.id];
        d.rounds[0].state = 'evaluating';
        d.rounds[0].end = Date.now();
        d.rounds[0].runs[0].state = 'done';
        d.rounds[0].runs[0].end = Date.now();
        d.rounds[0].runs[0].metrics = { score: 100 };
        d.rounds.push({
          n: 2, tier: 'explore', version: 'v1', start: Date.now(), end: null, state: 'running',
          plan: { groups: [{ id: 'control', label: 'Control', version: 'v1', vars: {}, control: true }], seeds: [12], frozen: { arms: { control: 1 }, workloads: {}, workloadVars: [], measurement: 'm' } },
          metrics: structuredClone(d.metrics), report: null, decision: null, events: [],
          runs: [{ id: `${o.id}-2-control-s12`, group: 'control', seed: 12, state: 'running', start: Date.now(), end: null, retries: 0, attempts: [], metrics: {}, artifacts: [], env: {}, log: '', error: null }],
        });
        d.objective.round = 2;
      });
      return origCas(k, expectedRev, value);
    }
    return origCas(k, expectedRev, value);
  };

  // Omit n: first attempt targeted C1; after C1 finishes and C2 starts, retry MUST stay pinned to C1 -> 409 CYCLE_FINISHED!
  const res = await f.tool('operate', {
    op: 'appendGroups',
    objectiveId: o.id,
    groups: [{ id: 'late-a', label: 'Late A', version: 'v1', vars: { bs: 64 } }],
  }, 'mgr-cat', 'infra-thread');
  assert.equal(raceInjected, true);
  assert.equal(res.status, 409);
  assert.equal(res.code, 'CYCLE_FINISHED');
  assert.equal(res.cycle, 1);
  const saved = (await f.read()).experiments[o.id];
  assert.equal(saved.rounds[0].plan.groups.length, 1);
  assert.equal(saved.rounds[1].plan.groups.length, 1);
});

test('S3 review r2: implicit-target appendGroups with startSupplementary pins C1 on CAS retry when another request creates C2 first (MCP and HTTP)', async (t) => {
  for (const mode of ['mcp', 'http']) {
    const f = await fixture(t), o = await f.create();
    await f.initialize(o, {
      groups: [{ id: 'control', label: 'Control', vars: {}, control: true }],
      seeds: [11],
    });
    await retain(f.storage, ownerKey('owner'), (st) => {
      const d = st.experiments[o.id];
      d.policy.manager = { catId: 'mgr-cat', name: '墨墨', handle: '@gemini' };
      d.objective.state = 'evaluating';
      d.objective.round = 1;
      d.rounds.push({
        n: 1, tier: 'explore', version: 'v1', start: Date.now() - 2000, end: Date.now() - 1000, state: 'evaluating',
        plan: { groups: [{ id: 'control', label: 'Control', version: 'v1', vars: {}, control: true }], seeds: [11], frozen: { arms: { control: 1 }, workloads: {}, workloadVars: [], measurement: 'm' } },
        metrics: structuredClone(d.metrics), report: null, decision: null, events: [],
        runs: [{ id: `${o.id}-1-control-s11`, group: 'control', seed: 11, state: 'done', start: Date.now() - 1500, end: Date.now() - 1000, retries: 0, attempts: [], metrics: { score: 100 }, artifacts: [], env: {}, log: '', error: null }],
      });
    });

    const key = ownerKey('owner');
    const origCas = f.storage.compareAndSet.bind(f.storage);
    let raceInjected = false;
    f.storage.compareAndSet = async (k, expectedRev, value) => {
      if (!raceInjected && k === key && expectedRev !== null) {
        raceInjected = true;
        // Another request wins the root CAS first and starts its own running C2!
        await retain({ ...f.storage, compareAndSet: origCas }, key, (st) => {
          const d = st.experiments[o.id];
          d.rounds.push({
            n: 2, tier: 'explore', version: 'v1', start: Date.now(), end: null, state: 'running',
            plan: { groups: [{ id: 'control', label: 'Control', version: 'v1', vars: {}, control: true }], seeds: [12], frozen: { arms: { control: 1 }, workloads: {}, workloadVars: [], measurement: 'm' } },
            metrics: structuredClone(d.metrics), report: null, decision: null, events: [],
            runs: [{ id: `${o.id}-2-control-s12`, group: 'control', seed: 12, state: 'running', start: Date.now(), end: null, retries: 0, attempts: [], metrics: {}, artifacts: [], env: {}, log: '', error: null }],
          });
          d.objective.state = 'running';
          d.objective.round = 2;
        });
        return origCas(k, expectedRev, value);
      }
      return origCas(k, expectedRev, value);
    };

    const payload = {
      op: 'appendGroups',
      objectiveId: o.id,
      id: o.id,
      startSupplementary: true,
      groups: [{ id: 'late-c1', label: 'Late C1', version: 'v1', vars: { bs: 64 } }],
    };
    const res = mode === 'mcp'
      ? await f.tool('operate', payload, 'mgr-cat', 'infra-thread')
      : await f.http('POST', { ...payload, objective: o.id }, { project: f.project });
    assert.equal(raceInjected, true, mode);
    assert.equal(res.status, 409, `${mode}: ${JSON.stringify(res)}`);
    const saved = (await f.read()).experiments[o.id];
    assert.equal(saved.rounds.length, 2, mode);
    assert.deepEqual(saved.rounds[1].plan.groups.map((g) => g.id), ['control'], `${mode}: must not append late-c1 into concurrent C2`);
  }
});

test('S3 review r3: HTTP append CAS retry pins objectiveId and does not retarget a deleted objective to another project leaf', async (t) => {
  const f = await fixture(t);
  const original = await f.create({ statement: 'Original target' });
  const other = await f.create({ statement: 'Other target' });
  const key = ownerKey('owner');
  for (const objective of [original, other]) {
    await f.initialize(objective, { groups: [{ id: 'control', label: 'Control', vars: {}, control: true }], seeds: [11] });
  }
  await retain(f.storage, key, (st) => {
    for (const objective of [original, other]) {
      const d = st.experiments[objective.id];
      d.objective.state = 'running';
      d.objective.round = 1;
      d.rounds.push({
        n: 1, tier: 'explore', version: 'v1', start: Date.now() - 1000, end: null, state: 'running',
        plan: { groups: [{ id: 'control', label: 'Control', version: 'v1', vars: {}, control: true }], seeds: [11], frozen: { arms: { control: 1 }, workloads: {}, workloadVars: [], measurement: 'm' } },
        metrics: structuredClone(d.metrics), report: null, decision: null, events: [],
        runs: [{ id: `${objective.id}-1-control-s11`, group: 'control', seed: 11, state: 'running', start: Date.now() - 500, end: null, retries: 0, attempts: [], metrics: {}, artifacts: [], env: {}, log: '', error: null }],
      });
    }
  });
  const origCas = f.storage.compareAndSet.bind(f.storage);
  let raceInjected = false;
  f.storage.compareAndSet = async (k, expectedRev, value) => {
    if (!raceInjected && k === key && expectedRev !== null) {
      raceInjected = true;
      const delRes = await f.http('POST', { op: 'delete', objective: original.id }, { project: f.project });
      assert.equal(delRes.status, 200, JSON.stringify(delRes));
    }
    return origCas(k, expectedRev, value);
  };
  const result = await f.http('POST', {
    op: 'appendGroups',
    groups: [{ id: 'late-original', label: 'Late original', version: 'v1', vars: { bs: 64 } }],
  }, { project: f.project, pick: 'obj:' + original.id });
  assert.equal(raceInjected, true);
  assert.equal(result.status, 404, JSON.stringify(result));
  const saved = await f.read();
  assert.equal(saved.experiments[original.id], undefined);
  assert.deepEqual(saved.experiments[other.id].rounds[0].plan.groups.map((g) => g.id), ['control'], JSON.stringify(result));
});

// Exploration records (DESIGN §0.2 第 6 条): one call, no executor, cycle, version or confirmation; shown, never evidence.
const probeInput = (extra = {}) => ({ op: 'record', title: 'Bucket probe', change: 'Bucket inputs by length', outcome: 'promising', ...extra });
const withoutExplorations = (state, id) => { const copy = structuredClone(state); delete copy.experiments[id].explorations; return copy; };
// The largest record the checks accept, about 45 KB.
const largeProbe = (i) => ({ title: `Probe ${i}`.padEnd(120, '.'), change: 'c'.repeat(400), method: 'm'.repeat(400), summary: 's'.repeat(1000),
  observations: Array.from({ length: 20 }, (_, j) => ({ label: `reading ${j}`, value: j, unit: 'u' })),
  links: Array.from({ length: 20 }, (_, j) => ({ kind: 'report', title: `log ${j}`, url: `https://example.com/${'p'.repeat(2000)}/${j}` })) });

test('explorations: rsi_explore records, revises, links and voids in one call each, while paused too; numbers never recycle and nothing else moves', async (t) => {
  const f = await fixture(t), o = await f.create({ repair: '0' });
  const hyp = await f.http('POST', { op: 'hypothesis', objective: o.id, title: 'Length buckets raise the score' });
  await f.initialize(o, { groups: [{ id: 'control', label: 'Control', vars: { delta: 0 }, control: true }, { id: 'change', label: 'Bucketed', vars: { delta: 1 } }], seeds: [11, 23], hypothesisIds: [hyp.hypothesisId] });
  assert.equal((await f.http('POST', { op: 'life', action: 'pause', objective: o.id })).status, 200);
  const before = await f.read(), sent = f.sends.length, started = Date.now();
  const first = await f.tool('explore', probeInput({ title: ' Bucket probe ', method: '10-second closed loop', summary: 'Padding dropped', hypothesisId: hyp.hypothesisId,
    observations: [{ label: 'Probe QPS', value: 1250, unit: 'req/s' }, { label: 'Padding ratio', value: 0.12 }],
    links: [{ kind: 'commit', title: 'Bucketing', url: 'https://example.com/repo/commit/abc1234' }] }), 'codex', o.thread);
  assert.equal(first.ok, true, JSON.stringify(first));
  const x = first.exploration;
  assert.match(x.id, /^exp-[0-9a-f]{8}$/);
  assert.ok(x.created.at >= started && x.created.at <= Date.now());
  assert.deepEqual(x, { id: x.id, no: 1, hypothesisId: hyp.hypothesisId, title: 'Bucket probe', change: 'Bucket inputs by length', method: '10-second closed loop',
    observations: [{ label: 'Probe QPS', value: 1250, unit: 'req/s' }, { label: 'Padding ratio', value: 0.12, unit: '' }], outcome: 'promising', summary: 'Padding dropped',
    links: [{ kind: 'commit', title: 'Bucketing', url: 'https://example.com/repo/commit/abc1234' }], validationRefs: [], state: 'active', created: { at: x.created.at, by: 'codex' }, revisions: [] });
  // No executor, cycle, version, plan, budget or state change, no outbox entry and no message; the paused objective stays paused.
  const after = await f.read();
  assert.deepEqual(withoutExplorations(after, o.id).experiments[o.id], withoutExplorations(before, o.id).experiments[o.id]);
  assert.deepEqual(after.objectives, before.objectives);
  assert.ok(after.outbox.every((e) => before.outbox.some((b) => b.id === e.id)), JSON.stringify(after.outbox));
  assert.equal(f.sends.length, sent);
  assert.equal(after.experiments[o.id].objective.state, 'paused');
  assert.deepEqual(after.experiments[o.id].explorations, [x]);

  // Another member records number 2; optional fields default to the export's empty values.
  const second = await f.tool('explore', probeInput({ title: 'Async tokenizer', change: 'Tokenize off the request thread', outcome: 'falsified' }), 'cat-b5ddoo9l', o.thread);
  assert.equal(second.exploration.no, 2);
  assert.deepEqual([second.exploration.hypothesisId, second.exploration.summary, second.exploration.links, second.exploration.validationRefs], [null, '', [], []]);
  assert.equal('method' in second.exploration || 'observations' in second.exploration, false);

  // Revise changes only the fields passed and keeps who changed which fields and when; an unchanged value records nothing.
  const revised = await f.tool('explore', { op: 'revise', id: x.id, title: 'Bucket probe', outcome: 'needs_validation', summary: 'Padding dropped; throughput unclear' }, 'codex', o.thread);
  assert.deepEqual(revised.changed, ['outcome', 'summary']);
  let stored = (await f.read()).experiments[o.id].explorations[0];
  assert.deepEqual(stored.revisions.map((r) => [r.by, r.fields]), [['codex', ['outcome', 'summary']]]);
  assert.ok(stored.revisions[0].at >= x.created.at);
  assert.deepEqual([stored.title, stored.change, stored.method, stored.observations, stored.links, stored.hypothesisId], [x.title, x.change, x.method, x.observations, x.links, x.hypothesisId]);
  assert.deepEqual((await f.tool('explore', { op: 'revise', id: x.id, summary: 'Padding dropped; throughput unclear' }, 'codex', o.thread)).changed, []);
  const cleared = await f.tool('explore', { op: 'revise', id: x.id, method: '', observations: [], hypothesisId: null }, 'codex', o.thread);
  assert.deepEqual(cleared.changed, ['method', 'observations', 'hypothesisId']);
  assert.equal('method' in cleared.exploration || 'observations' in cleared.exploration, false);
  assert.equal(cleared.exploration.hypothesisId, null);
  assert.equal((await f.read()).experiments[o.id].explorations[0].revisions.length, 2);

  // After the cycle that tested it, the record links to its formal cycle and group; repeats collapse and the cycle itself is untouched.
  assert.equal((await f.http('POST', { op: 'life', action: 'resume', objective: o.id })).status, 200);
  const round = await execute(f, o);
  const linked = await f.tool('explore', { op: 'link', id: x.id, validationRefs: [{ cycle: round.n, groupId: 'change' }, { cycle: String(round.n), groupId: 'change' }] }, 'codex', o.thread);
  assert.equal(linked.added, 1, JSON.stringify(linked));
  assert.deepEqual(linked.exploration.validationRefs, [{ cycle: round.n, groupId: 'change' }]);
  assert.deepEqual((await f.tool('explore', { op: 'link', id: x.id, validationRefs: [{ cycle: round.n, groupId: 'change' }] }, 'codex', o.thread)).added, 0);
  stored = (await f.read()).experiments[o.id];
  assert.deepEqual(stored.explorations[0].revisions.map((r) => r.fields), [['outcome', 'summary'], ['method', 'observations', 'hypothesisId'], ['validationRefs']]);
  assert.deepEqual(stored.rounds.at(-1).plan, round.plan);
  assert.deepEqual(stored.rounds.at(-1).runs.map((r) => r.id), round.runs.map((r) => r.id));

  // Voiding keeps the record and its number, records who and why, and freezes it; the next record is number 3.
  const voided = await f.tool('explore', { op: 'void', id: second.exploration.id, reason: 'Measured the wrong build' }, 'cat-b5ddoo9l', o.thread);
  assert.equal(voided.exploration.state, 'voided');
  assert.deepEqual(voided.exploration.voided, { at: voided.exploration.voided.at, by: 'cat-b5ddoo9l', reason: 'Measured the wrong build' });
  assert.deepEqual(voided.exploration.revisions.map((r) => [r.by, r.fields]), [['cat-b5ddoo9l', ['state']]]);
  for (const change of [{ op: 'revise', title: 'Again' }, { op: 'void', reason: 'Twice' }, { op: 'link', validationRefs: [{ cycle: round.n, groupId: 'change' }] }]) {
    const refused = await f.tool('explore', { ...change, id: second.exploration.id }, 'cat-b5ddoo9l', o.thread);
    assert.equal(refused.status, 409, JSON.stringify(refused));
    assert.match(refused.error, /voided/);
  }
  assert.equal((await f.tool('explore', probeInput({ title: 'Third probe' }), 'codex', o.thread)).exploration.no, 3);
  const all = (await f.read()).experiments[o.id].explorations;
  assert.deepEqual(all.map((e) => [e.no, e.state]), [[1, 'active'], [2, 'voided'], [3, 'active']]);
  assert.equal(new Set(all.map((e) => e.id)).size, 3);
});

test('explorations: every field is checked and named, the same way from the console and rsi_explore', async (t) => {
  const f = await fixture(t), o = await f.create({ repair: '0' });
  await f.initialize(o);
  const round = await execute(f, o);
  const viaTool = (input) => f.tool('explore', input, 'codex', o.thread);
  const viaConsole = ({ op, ...input }) => f.http('POST', { op: 'exploration', objective: o.id, action: op, ...input });
  const same = async (input, status, message) => {
    const tool = await viaTool(input), page = await viaConsole(input);
    assert.equal(tool.status, status, JSON.stringify({ input, tool }));
    assert.match(tool.error, message);
    assert.deepEqual({ status: page.status, error: page.error }, { status, error: tool.error }, JSON.stringify(input));
  };
  const link = (url, kind = 'commit', title = 'Commit') => ({ links: [{ kind, title, url }] });
  for (const [extra, message] of [
    [{ title: '' }, /^title must be a string of 1–120 characters$/], [{ title: 'x'.repeat(121) }, /title/], [{ title: undefined }, /title/],
    [{ change: '  ' }, /^change must be a string of 1–400 characters$/], [{ change: 'x'.repeat(401) }, /change/],
    [{ method: 'x'.repeat(401) }, /^method must be a string of at most 400 characters$/], [{ summary: 'x'.repeat(1001) }, /summary/],
    [{ outcome: 'win' }, /^outcome must be one of falsified, promising, needs_validation$/], [{ outcome: undefined }, /outcome/],
    [{ observations: [{ label: 'QPS', value: '1250' }] }, /^observations\[0\]\.value must be a finite number$/],
    [{ observations: [{ label: 'QPS', value: Infinity }] }, /observations\[0\]\.value/],
    [{ observations: [{ label: '', value: 1 }] }, /observations\[0\]\.label/], [{ observations: [{ label: 'QPS', value: 1, unit: 'u'.repeat(21) }] }, /observations\[0\]\.unit/],
    [{ observations: Array.from({ length: 21 }, (_, i) => ({ label: `m${i}`, value: i })) }, /^observations must be an array of up to 20/],
    [link('http://example.com/commit/1'), /^links\[0\]\.url must be an https:\/\/ URL/], [link('ftp://example.com/x'), /links\[0\]\.url/],
    [link('HTTPS://example.com/x'), /links\[0\]\.url/], [link('https://user:token@example.com/x'), /without credentials/],
    [link('https://example.com/a b'), /links\[0\]\.url/], [link(`https://example.com/${'x'.repeat(2048)}`), /links\[0\]\.url/],
    [link('https://example.com/x', 'wiki'), /^links\[0\]\.kind must be one of commit, branch, package, report, artifact$/],
    [link('https://example.com/x', 'report', ''), /links\[0\]\.title/],
    [{ links: Array.from({ length: 21 }, () => ({ kind: 'report', title: 'r', url: 'https://example.com/r' })) }, /^links must be an array of up to 20/],
    [{ title: 'Probe\u0000' }, /^title must not contain control characters or unpaired surrogates$/],
    [{ summary: 'Half a pair \ud83d' }, /^summary must not contain control characters or unpaired surrogates$/],
    [{ observations: [{ label: 'QPS\u0007', value: 1 }] }, /^observations\[0\]\.label must not contain control/],
    [link('https://example.com/\u0001x'), /links\[0\]\.url/],
    [{ hypothesisId: 'h-missing' }, /^hypothesisId "h-missing" is not a hypothesis of this objective$/],
    [{ validationRefs: [{ cycle: 99, groupId: 'change' }] }, /^validationRefs\[0\]\.cycle 99 is not a cycle of this objective$/],
    [{ validationRefs: [{ cycle: round.n, groupId: 'nope' }] }, /^validationRefs\[0\]\.groupId "nope" is not a group of cycle 1$/],
  ]) await same(probeInput(extra), 400, message);
  await same({ op: 'erase' }, 400, /^Unknown exploration op "erase"; use record, revise, void or link$/);
  await same({ op: 'revise', id: 'exp-missing', title: 'x' }, 404, /not found/);
  await same({ op: 'revise', title: 'x' }, 400, /Provide the id/);
  // Nothing refused was stored.
  assert.equal((await f.read()).experiments[o.id].explorations, undefined);

  // The same valid record is stored the same way by either entry; only the id, number and author differ.
  const full = probeInput({ method: 'Closed loop', summary: 'Short probe', observations: [{ label: 'Probe QPS', value: 1250, unit: 'req/s' }],
    links: [{ kind: 'branch', title: 'Probe branch', url: 'https://example.com/repo/tree/probe' }], validationRefs: [{ cycle: round.n, groupId: 'change' }] });
  const a = await viaTool(full), b = await viaConsole(full);
  assert.equal(b.status, 200, JSON.stringify(b));
  const shape = ({ id: _id, no: _no, created: _created, ...rest }) => rest;
  assert.deepEqual(shape(b.exploration), shape(a.exploration));
  assert.deepEqual([a.exploration.no, b.exploration.no, a.exploration.created.by, b.exploration.created.by], [1, 2, 'codex', '你']);
  // The console form sends empty text for empty fields: an empty method clears it, an empty hypothesis means none.
  const edited = await viaConsole({ op: 'revise', id: a.exploration.id, title: 'Bucket probe', change: 'Bucket inputs by length', method: '', outcome: 'promising', summary: 'Short probe', hypothesisId: '' });
  assert.deepEqual(edited.changed, ['method']);
  await same({ op: 'revise', id: a.exploration.id }, 400, /^Provide at least one of title, change, method, observations, outcome, summary, links, hypothesisId to revise$/);
  await same({ op: 'void', id: a.exploration.id, reason: ' ' }, 400, /^reason must be a string of 1–400 characters$/);
  await same({ op: 'void', id: a.exploration.id, reason: 'Bad\u0000probe' }, 400, /^reason must not contain control characters or unpaired surrogates$/);
  // Tab and line breaks stay allowed; an actor id past the host's 160 characters is refused before anything is read.
  assert.equal((await viaTool({ op: 'revise', id: a.exploration.id, summary: 'Line one\n\tLine two' })).ok, true);
  const longActor = `cat-${'x'.repeat(157)}`;
  assert.equal((await f.http('POST', { op: 'stepMember', objective: o.id, k: 'goal', v: longActor, cats: [{ id: longActor, name: 'Long', model: 'm' }] })).status, 200);
  const tooLong = await f.tool('explore', probeInput(), longActor, o.thread);
  assert.deepEqual([tooLong.status, tooLong.error], [400, 'Actor id must be 1–160 characters without control characters']);
  await same({ op: 'link', id: a.exploration.id, validationRefs: [] }, 400, /^validationRefs must be a non-empty array/);
  // A voided record refuses every change the same way, even from its author.
  assert.equal((await viaConsole({ op: 'void', id: a.exploration.id, reason: 'Duplicate of the console record' })).status, 200);
  await same({ op: 'revise', id: a.exploration.id, title: 'x' }, 409, /^Exploration 1 is voided and can no longer change$/);
  // A demo objective has no exploration records.
  assert.equal((await f.http('POST', { ...probeInput(), op: 'exploration', project: 'cartpole', objective: 'cp-converge', action: 'record' })).status, 404);
});

test('explorations: any member records; only the author, the owner or the delegated manager edits; outsiders and deleted objectives are refused', async (t) => {
  const f = await fixture(t), o = await f.create({ repair: '0' });
  const record = probeInput({ outcome: 'falsified' });
  // Outsiders are refused in the thread and across threads; without an objective here or by that id there is nothing to record on.
  assert.equal((await f.tool('explore', record, 'outsider', o.thread)).status, 403);
  assert.equal((await f.tool('explore', { ...record, objectiveId: o.id }, 'outsider', 'elsewhere')).status, 403);
  assert.equal((await f.tool('explore', record, 'codex', 'elsewhere')).status, 404);
  assert.equal((await f.tool('explore', { ...record, objectiveId: 'obj-missing' }, 'codex', 'elsewhere')).status, 404);
  // Members record before the objective is even prepared, in its thread or from another one with the objective id.
  const own = await f.tool('explore', record, 'codex', o.thread);
  const other = await f.tool('explore', { ...record, objectiveId: o.id, title: 'Evaluator probe' }, 'cat-b5ddoo9l', 'elsewhere');
  assert.equal(own.ok && other.ok, true, JSON.stringify({ own, other }));
  assert.equal((await f.read()).experiments[o.id].objective.state, 'preparing');
  // A member who did not write a record cannot change it.
  for (const change of [{ op: 'revise', title: 'Taken over' }, { op: 'void', reason: 'Not mine' }, { op: 'link', validationRefs: [{ cycle: 1, groupId: 'change' }] }]) {
    const refused = await f.tool('explore', { ...change, id: own.exploration.id }, 'cat-b5ddoo9l', o.thread);
    assert.equal(refused.status, 403, JSON.stringify(refused));
  }
  // Its author can.
  assert.deepEqual((await f.tool('explore', { op: 'revise', id: own.exploration.id, title: 'Bucket probe, retitled' }, 'codex', o.thread)).changed, ['title']);
  // The delegated manager edits any record from any thread but, not being a member, records none.
  const cats = [{ id: 'mgr-cat', name: '墨墨', model: 'm', handle: '@gemini' }];
  assert.equal((await f.http('POST', { op: 'manager', objective: o.id, v: 'mgr-cat', cats })).status, 200);
  assert.equal((await f.tool('explore', { ...record, objectiveId: o.id }, 'mgr-cat', 'elsewhere')).status, 403);
  assert.deepEqual((await f.tool('explore', { op: 'revise', objectiveId: o.id, id: own.exploration.id, outcome: 'needs_validation' }, 'mgr-cat', 'elsewhere')).changed, ['outcome']);
  // The owner edits, voids and records through the console; a member cannot change the owner's record.
  assert.equal((await f.http('POST', { op: 'exploration', objective: o.id, action: 'revise', id: other.exploration.id, summary: 'Owner note' })).status, 200);
  assert.equal((await f.http('POST', { op: 'exploration', objective: o.id, action: 'void', id: other.exploration.id, reason: 'Duplicate' })).status, 200);
  const owned = await f.http('POST', { op: 'exploration', objective: o.id, action: 'record', title: 'Owner check', change: 'Manual smoke test', outcome: 'needs_validation' });
  assert.equal(owned.exploration.created.by, '你');
  assert.equal((await f.tool('explore', { op: 'revise', id: owned.exploration.id, title: 'Mine now' }, 'codex', o.thread)).status, 403);
  // Every change keeps who made it.
  const stored = (await f.read()).experiments[o.id].explorations;
  assert.deepEqual(stored.map((e) => [e.no, e.created.by, e.state, e.revisions.map((r) => [r.by, r.fields])]), [
    [1, 'codex', 'active', [['codex', ['title']], ['mgr-cat', ['outcome']]]],
    [2, 'cat-b5ddoo9l', 'voided', [['你', ['summary']], ['你', ['state']]]],
    [3, '你', 'active', []],
  ]);
  assert.deepEqual(stored[1].voided, { at: stored[1].voided.at, by: '你', reason: 'Duplicate' });
  // A revoked manager loses the right at once.
  assert.equal((await f.http('POST', { op: 'manager', objective: o.id, v: '' })).status, 200);
  assert.equal((await f.tool('explore', { op: 'revise', objectiveId: o.id, id: own.exploration.id, title: 'Late edit' }, 'mgr-cat', 'elsewhere')).status, 403);
  // A deleted objective accepts nothing from either entry.
  assert.equal((await f.http('POST', { op: 'delete', objective: o.id })).status, 200);
  assert.equal((await f.tool('explore', record, 'codex', o.thread)).status, 404);
  assert.equal((await f.tool('explore', { ...record, objectiveId: o.id }, 'codex', 'elsewhere')).status, 404);
  assert.equal((await f.http('POST', { ...record, op: 'exploration', objective: o.id, action: 'record' })).status, 404);
});

test('explorations: a promising probe claiming far better readings changes no comparison, candidate, tier or adoption evidence, hypothesis status or overview reading', async (t) => {
  const { toolAction, statusAction } = await import('../dist/tools.js');
  const { hypothesisViews } = await import('../dist/hypotheses.js');
  const { tierEvidence } = await import('../dist/tiers.js');
  const { manualPromotionEvidence } = await import('../dist/promotion.js');
  const { championVsBaseline } = await import('../dist/baseline.js');
  const { buildCloseoutReport } = await import('../dist/cycles.js');
  const { viewModel } = await import('../dist/views.js');
  const f = await fixture(t), o = await f.create({ repair: '0' });
  const hyp = await f.http('POST', { op: 'hypothesis', objective: o.id, title: 'Length buckets raise the score' });
  // A hypothesis id that happens to contain "1e9" as text must not look like the probe's reading (codex review of 7108a8d7).
  const ordinaryHypothesisId = 'h-749fe671-11e9-41de-951f-245a00b30d0e';
  await retain(f.host.storage, ownerKey('owner'), state => { state.experiments[o.id].hypotheses.find(x => x.id === hyp.hypothesisId).id = ordinaryHypothesisId; });
  hyp.hypothesisId = ordinaryHypothesisId;
  await f.initialize(o, { ...losing, hypothesisIds: [hyp.hypothesisId] });
  const probe = await f.tool('explore', probeInput({ hypothesisId: hyp.hypothesisId, summary: 'Far above the control',
    observations: [{ label: 'Score', value: 1e9, unit: 'points' }], links: [{ kind: 'report', title: 'Probe log', url: 'https://example.com/probe' }] }), 'codex', o.thread);
  assert.equal(probe.ok, true, JSON.stringify(probe));
  const round = await execute(f, o);
  // The same objective with and without the record, concluded the same way at the same instant.
  const withProbe = await f.read(), without = withoutExplorations(withProbe, o.id);
  const at = Date.now(), ctx = { catId: 'cat-b5ddoo9l', threadId: o.thread, userId: 'owner', invocationId: 'isolation', assertCurrent: async () => {} };
  const strip = (h) => { const { explorations: _x, ...rest } = h; return rest; };
  const outcome = (state) => {
    const realNow = Date.now;
    Date.now = () => at;
    try {
      const task = toolAction(state, 'rsi.task', {}, ctx, at);
      const concluded = toolAction(state, 'rsi.conclude', { cycle: round.n, verdict: 'keep', findings: 'Measured against this cycle’s control',
        options: [{ k: 'next', title: 'Next measurement', why: 'Check the evidence', cites: task.evaluate.library.map((doc) => doc.id) }] }, ctx, at);
      const d = state.experiments[o.id], r = d.rounds.find((x) => x.n === round.n), change = r.plan.groups.find((g) => g.id === 'change');
      const view = viewModel(state, 'exp', { project: f.project, pick: `obj:${o.id}`, selO: `${o.id}/${r.version}>c1.eval` });
      for (const key of ['explorations', 'explorationHypotheses', 'hypotheses', 'hypothesis', 'hypothesisDetail', 'hypothesisGroups', 'hypothesisCategoryGroups']) delete view[key];
      const { explorations: _list, explorationsTotal: _total, ...status } = statusAction(state, {}, ctx);
      return { evaluate: task.evaluate, taskHypotheses: task.hypotheses.map(strip), concluded, candidate: d.candidate ?? null, confirmation: r.confirmation ?? null, report: r.report,
        hypotheses: hypothesisViews(d).map(strip), tierEvidence: tierEvidence(d, { ...r.plan, groups: [change] }, r.tier),
        adoption: manualPromotionEvidence(d, change.version, r.n, change.id), baseline: championVsBaseline(d), closeout: buildCloseoutReport(d, at, 'test').markdown,
        view, status: { ...status, hypotheses: status.hypotheses.map(strip) } };
    } finally { Date.now = realNow; }
  };
  const a = outcome(withProbe), b = outcome(without);
  assert.equal(a.concluded.ok, true, JSON.stringify(a.concluded));
  assert.ok(a.view.cycle && a.status.round, 'the comparison view and status were projected');
  assert.deepEqual(a, b);
  assert.deepEqual(withoutExplorations(withProbe, o.id), without, 'the conclusion wrote exactly the same state with and without the record');
  // The formal readings decide: the change lost to the control, so the probe's claim elects nothing.
  assert.equal(a.candidate, null);
  assert.equal(a.hypotheses.find((h) => h.id === hyp.hypothesisId).status, 'tested');
  assert.doesNotMatch(JSON.stringify(a), /Bucket probe|Far above the control|example\.com\/probe/);
  // The probe's reading is looked for as a number, so ids or text that merely contain "1e9" cannot trip the check.
  const hasProbeReading = (value) => value === 1e9 || !!value && typeof value === 'object' && Object.values(value).some(hasProbeReading);
  assert.equal(hasProbeReading(a), false);
  // The plugin's own conclusion agrees with the twin that holds the record.
  await report(f, o, 'keep');
  const real = (await f.read()).experiments[o.id], realRound = real.rounds.find((x) => x.n === round.n);
  assert.equal(real.candidate, undefined);
  assert.deepEqual([realRound.report.compare, realRound.report.matrix, realRound.confirmation ?? null], [a.report.compare, a.report.matrix, a.confirmation]);
  assert.equal(hypothesisViews(real).find((h) => h.id === hyp.hypothesisId).status, 'tested');
  assert.deepEqual(real.explorations, [probe.exploration]);
});

test('explorations: rsi_status, the console page and the hypothesis pool show them; they persist in their own shard through closed-cycle sharding and a restart', async (t) => {
  const { statusAction } = await import('../dist/tools.js');
  const { viewModel } = await import('../dist/views.js');
  const f = await fixture(t), o = await f.create({ repair: '0' });
  const hyp = await f.http('POST', { op: 'hypothesis', objective: o.id, title: 'Length buckets raise the score' });
  await f.initialize(o, { groups: [{ id: 'control', label: 'Control', vars: { delta: 0 }, control: true }, { id: 'change', label: 'Bucketed', vars: { delta: 1 } }], seeds: [11, 23], hypothesisIds: [hyp.hypothesisId] });
  const probe = await f.tool('explore', probeInput({ hypothesisId: hyp.hypothesisId, observations: [{ label: 'Probe QPS', value: 1250.5, unit: 'req/s' }, { label: 'Hit rate', value: 0.5 }],
    links: [{ kind: 'report', title: 'Probe log', url: 'https://example.com/probe' }] }), 'codex', o.thread);
  const dropped = await f.tool('explore', probeInput({ title: 'Async tokenizer', change: 'Tokenize off the request thread', outcome: 'falsified' }), 'cat-b5ddoo9l', o.thread);
  assert.equal((await f.tool('explore', { op: 'void', id: dropped.exploration.id, reason: 'Measured the wrong build' }, 'cat-b5ddoo9l', o.thread)).ok, true);
  assert.equal((await f.http('POST', { op: 'exploration', objective: o.id, action: 'record', title: 'Owner check', change: 'Manual smoke test', outcome: 'needs_validation' })).status, 200);
  const round = await execute(f, o);
  await report(f, o, 'keep');
  assert.equal((await f.tool('explore', { op: 'link', id: probe.exploration.id, validationRefs: [{ cycle: round.n, groupId: 'change' }] }, 'codex', o.thread)).added, 1);

  // rsi_status: full lists each record's number, title, outcome and state (and the id to edit it by); brief gives the count and the latest.
  const full = await f.tool('status', {}, 'codex', o.thread);
  assert.equal(full.explorationsTotal, 3);
  assert.deepEqual(full.explorations, [
    { id: probe.exploration.id, no: 1, title: 'Bucket probe', outcome: 'promising', state: 'active' },
    { id: dropped.exploration.id, no: 2, title: 'Async tokenizer', outcome: 'falsified', state: 'voided' },
    { id: full.explorations[2].id, no: 3, title: 'Owner check', outcome: 'needs_validation', state: 'active' },
  ]);
  assert.deepEqual(full.hypotheses.find((h) => h.id === hyp.hypothesisId).explorations, [full.explorations[0]]);
  const brief = await f.tool('status', { objectiveId: o.id, scope: 'brief' }, 'manager-cat', 'elsewhere');
  assert.equal(brief.explorationsTotal, 3);
  assert.deepEqual(brief.explorations, [full.explorations[2]]);

  // The console lists them newest first with author, readings marked as exploration readings, the void reason and the validating cycle.
  const page = await f.http('GET', undefined, { view: 'exp', project: f.project, pick: `obj:${o.id}`, expSec: 'explorations' });
  assert.equal(page.section, 'explorations');
  assert.deepEqual(page.explorations.map((x) => [x.no, x.outcome, x.voided, x.byOwner ? 'owner' : x.author]), [[3, 'needs_validation', false, 'owner'], [2, 'falsified', true, '小狸'], [1, 'promising', false, '砚砚']]);
  const row = page.explorations.find((x) => x.no === 1);
  assert.deepEqual([row.hypothesisTitle, row.readings, row.readingCount, row.links], ['Length buckets raise the score', [{ k: 'Probe QPS', v: '1250.5 req/s' }, { k: 'Hit rate', v: '0.5' }], 2,
    [{ kind: 'report', title: 'Probe log', url: 'https://example.com/probe' }]]);
  assert.deepEqual(row.validations.map((v) => [v.cycle, v.groupId, v.label]), [[round.n, 'change', 'Bucketed']]);
  assert.equal((await f.http('GET', undefined, { view: 'exp', project: f.project, pick: `obj:${o.id}`, selO: row.validations[0].pick })).cycle.n, round.n);
  assert.equal(page.explorations.find((x) => x.no === 2).voidReason, 'Measured the wrong build');
  assert.deepEqual(page.explorationHypotheses, [{ id: hyp.hypothesisId, title: 'Length buckets raise the score' }]);
  // The hypothesis pool lists the linked exploration under its hypothesis; its status still comes from the cycle.
  const pool = await f.http('GET', undefined, { view: 'exp', project: f.project, pick: `obj:${o.id}`, expSec: 'hypotheses', hypothesis: hyp.hypothesisId });
  assert.deepEqual(pool.hypothesis.explorations.map((x) => [x.no, x.title, x.outcome, x.voided]), [[1, 'Bucket probe', 'promising', false]]);
  assert.equal(pool.hypothesis.hasExplorations, true);
  assert.equal(pool.hypothesis.status, 'positive');
  assert.deepEqual(pool.hypothesisCategoryGroups.flatMap((g) => g.items).find((h) => h.id === hyp.hypothesisId).explorations.map((x) => x.no), [1]);
  // Projections never write to the state they read.
  const deepFreeze = (value) => { if (value && typeof value === 'object' && !Object.isFrozen(value)) { Object.freeze(value); for (const v of Object.values(value)) deepFreeze(v); } return value; };
  const frozen = deepFreeze(await f.read());
  viewModel(frozen, 'exp', { project: f.project, pick: `obj:${o.id}`, expSec: 'explorations' });
  statusAction(frozen, { scope: 'brief' }, { catId: 'codex', threadId: o.thread });

  // Stored in a shard of their own, apart from the objective and its closed cycle, and unchanged by a restart.
  const stored = (await f.read()).experiments[o.id].explorations;
  const raw = await f.storage.list(), shard = raw[ownerKey('owner')].value.shards.experiments[o.id];
  assert.ok(shard.rounds[String(round.n)], 'the closed cycle lives in its own shard');
  assert.match(shard.explorations, /:x:/);
  assert.deepEqual(raw[shard.explorations].value, { objective: o.id, items: stored });
  assert.equal('explorations' in raw[shard.key].value, false, 'the objective shard holds no records');
  await f.activation().stop();
  f.start();
  assert.deepEqual((await f.tool('status', {}, 'codex', o.thread)).explorations, full.explorations);
  const later = await f.tool('explore', { op: 'revise', id: probe.exploration.id, summary: 'Confirmed by cycle 1' }, 'codex', o.thread);
  assert.equal(later.exploration.id, probe.exploration.id, JSON.stringify(later));
});

test('explorations: their shard stops growing short of its limit, keeps room for every void and lets audit-only revisions through', async () => {
  const { exploration } = await import('../dist/explorations.js');
  const { LIMIT } = await import('../dist/store.js');
  const d = { rounds: [], hypotheses: [] }, author = { by: 'codex', member: true };
  const fill = (make) => {
    for (let i = 0; i < 5000; i++) { const result = exploration(d, 'record', probeInput(make(i)), author, i); if (result.error) return result; }
    assert.fail('the records never reached their limit');
  };
  assert.equal(fill(largeProbe).status, 507);
  const refused = fill((i) => ({ title: `Small ${i}` }));
  assert.equal(refused.status, 507);
  const before = structuredClone(d.explorations), last = before.at(-1);
  // Growth is refused without a change; a revision that only adds its audit entry still fits, and every record can be voided.
  assert.equal(exploration(d, 'revise', { id: last.id, summary: '长'.repeat(1000) }, author, 1).status, 507);
  assert.deepEqual(d.explorations, before);
  assert.deepEqual(exploration(d, 'revise', { id: last.id, outcome: 'falsified' }, author, 2).changed, ['outcome']);
  for (const x of before) assert.equal(exploration(d, 'void', { id: x.id, reason: '理'.repeat(400) }, author, 3).ok, true);
  assert.ok(d.explorations.every((x) => x.state === 'voided'));
  assert.ok(Buffer.byteLength(JSON.stringify({ objective: `obj-${'x'.repeat(64)}`, items: d.explorations })) <= LIMIT, 'the shard still fits');
  assert.match(refused.error, /at their storage limit; nothing was saved/);
});

// Codex review of 877603cb: records shared the objective's 1 MiB shard with its cycles.
test('explorations: records on a nearly full objective leave the next cycle its room and never rewrite the objective shard', async (t) => {
  const { act } = await import('../dist/actions.js');
  const { update } = await import('../dist/store.js');
  const f = await fixture(t), o = await f.create({ repair: '0' });
  await f.initialize(o);
  const key = ownerKey('owner'), bytes = (value) => Buffer.byteLength(JSON.stringify(value));
  const start = (state) => act(state, { op: 'runCycle', objective: o.id }, { project: f.project }, Date.now());
  // A legitimate inline configuration leaves the objective's shard room for one cycle start plus 50 bytes.
  const simulated = await f.read();
  assert.equal(start(simulated).ok, true);
  const pad = 1024 * 1024 - bytes(simulated.experiments[o.id]) + bytes(simulated.experiments[o.id].versions[0].config) - bytes({ generatedTable: '' }) - 50;
  await retain(f.storage, key, (state) => { state.experiments[o.id].versions[0].config = { generatedTable: 'a'.repeat(pad) }; });
  const manifest = async () => (await f.storage.list())[key].value.shards.experiments[o.id];
  const before = await manifest();
  for (let i = 0; i < 5; i++) assert.equal((await f.tool('explore', probeInput(largeProbe(i)), 'codex', o.thread)).ok, true);
  const after = await manifest();
  assert.equal(after.key, before.key, 'recording did not rewrite the objective shard');
  assert.match(after.explorations, /:x:/);
  // The next cycle write fits as if there were no records (committed without waking the runner, so no run starts).
  const started = await update(f.storage, key, start);
  assert.equal(started.ok, true, JSON.stringify(started));
  const d = (await f.read()).experiments[o.id];
  assert.deepEqual([d.rounds.at(-1).state, d.explorations.length], ['running', 5]);
});

test('explorations: voiding fits next to a full objective shard and next to a full exploration shard', async (t) => {
  const { exploration } = await import('../dist/explorations.js');
  const f = await fixture(t), o = await f.create({ repair: '0' });
  await f.initialize(o);
  const key = ownerKey('owner'), bytes = (value) => Buffer.byteLength(JSON.stringify(value));
  const saved = await f.tool('explore', probeInput(), 'codex', o.thread);
  // The objective's shard padded to within 50 bytes of the host limit.
  const objectiveShard = (entries) => entries[entries[key].value.shards.experiments[o.id].key].value;
  const initial = objectiveShard(await f.storage.list());
  const pad = 1024 * 1024 - bytes(initial) + bytes(initial.versions[0].config) - bytes({ generatedTable: '' }) - 24;
  await retain(f.storage, key, (state) => { state.experiments[o.id].versions[0].config = { generatedTable: 'x'.repeat(pad) }; });
  const near = bytes(objectiveShard(await f.storage.list()));
  assert.ok(near <= 1024 * 1024 && near > 1024 * 1024 - 50, String(near));
  const voided = await f.tool('explore', { op: 'void', id: saved.exploration.id, reason: 'This was an invalid probe' }, 'codex', o.thread);
  assert.equal(voided.ok, true, JSON.stringify(voided));
  assert.equal((await f.read()).experiments[o.id].explorations[0].state, 'voided');
  // Records filled to their own limit: more growth is refused by the records' budget, not the host; a void still fits.
  const filled = { rounds: [], hypotheses: [], explorations: (await f.read()).experiments[o.id].explorations };
  for (let i = 0; i < 100 && !exploration(filled, 'record', probeInput(largeProbe(i)), { by: 'codex', member: true }, Date.now()).error; i++);
  await retain(f.storage, key, (state) => { state.experiments[o.id].explorations = filled.explorations; });
  const refused = await f.tool('explore', probeInput(largeProbe(100)), 'codex', o.thread);
  assert.equal(refused.status, 507, JSON.stringify(refused));
  assert.match(refused.error, /at their storage limit/);
  const last = await f.tool('explore', { op: 'void', id: filled.explorations.at(-1).id, reason: '理'.repeat(400) }, 'codex', o.thread);
  assert.equal(last.ok, true, JSON.stringify(last));
  const entries = await f.storage.list(), shards = entries[key].value.shards.experiments[o.id];
  assert.ok(bytes(entries[shards.explorations].value) <= 1024 * 1024 && bytes(entries[shards.key].value) <= 1024 * 1024);
  assert.equal((await f.read()).experiments[o.id].explorations.at(-1).state, 'voided');
});

test('explorations: a validation link names the group meant to test the probe and shows that group\'s run state, never a verdict', async (t) => {
  const { validationState } = await import('../dist/explorations.js');
  const { parse } = await import('yaml');
  const f = await fixture(t), o = await f.create({ repair: '0' });
  await f.initialize(o, { groups: [{ id: 'control', label: 'Control', vars: { holdForRelease: true }, control: true }, { id: 'change', label: 'Treatment', vars: { delta: 1 } }], seeds: [17] });
  const probe = await f.tool('explore', probeInput(), 'codex', o.thread);
  const page = async () => (await f.http('GET', undefined, { view: 'exp', project: f.project, pick: `obj:${o.id}`, expSec: 'explorations' })).explorations[0].validations;
  assert.equal((await f.http('POST', { op: 'runCycle', objective: o.id })).status, 200);
  try {
    await until(f.read, (s) => s.experiments[o.id].rounds[0]?.runs.some((r) => r.group === 'control' && r.state === 'running'), 'control running');
    const linked = await f.tool('explore', { op: 'link', id: probe.exploration.id, validationRefs: [{ cycle: 1, groupId: 'change' }, { cycle: 1, groupId: 'control' }] }, 'codex', o.thread);
    assert.equal(linked.ok, true, JSON.stringify(linked));
    const held = await page(), round = (await f.read()).experiments[o.id].rounds[0];
    assert.equal(round.runs.find((r) => r.group === 'change').state, 'queued');
    const label = (id) => round.plan.groups.find((g) => g.id === id).label;
    assert.deepEqual(held.map((v) => [v.cycle, v.groupId, v.label, v.state]), [[1, 'change', 'Treatment', 'queued'], [1, 'control', label('control'), 'running']]);
  } finally {
    await writeFile(join(f.project, 'release-run'), 'yes');
  }
  await until(f.read, (s) => s.experiments[o.id].rounds[0].state === 'evaluating', 'cycle settled');
  assert.deepEqual((await page()).map((v) => v.state), ['done', 'done']);
  // The wording names a link, in both languages; the state comes from the group's runs.
  const i18n = async (lang) => parse(await readFile(new URL(`../console/i18n/${lang}.yaml`, import.meta.url), 'utf8')).exploration;
  const [zh, en] = await Promise.all([i18n('zh'), i18n('en')]);
  assert.deepEqual([zh.validatedBy, en.validatedBy], ['关联验证：第 {0} 周期 · 组 {1}', 'Validation link: cycle {0} · group {1}']);
  assert.deepEqual(zh.validationState, { queued: '排队中', running: '运行中', done: '已完成', skipped: '跳过', failed: '失败', cancelled: '已取消', interrupted: '中断，待恢复', aborted: '已中止' });
  assert.deepEqual(Object.keys(en.validationState), Object.keys(zh.validationState));
  // The cycle's state comes first; only a run in progress in a running cycle is running.
  const runs = (...states) => states.map((state, i) => ({ group: 'g', seed: i, state }));
  const retry = { group: 'g', seed: 9, state: 'failed', retryable: true };
  assert.deepEqual([
    validationState({ n: 2, state: 'planned', plan: { groups: [{ id: 'g' }] } }, 'g'),
    validationState({ state: 'running', runs: runs('waitingQuick', 'queued') }, 'g'),
    validationState({ state: 'running', runs: runs('done', 'running') }, 'g'),
    validationState({ state: 'running', runs: runs('done', 'queued') }, 'g'),
    validationState({ state: 'running', runs: [...runs('done'), retry] }, 'g'),
    validationState({ state: 'interrupted', runs: [...runs('done'), retry] }, 'g'),
    validationState({ state: 'interrupted', runs: runs('done', 'done') }, 'g'),
    validationState({ state: 'aborting', runs: runs('done', 'running') }, 'g'),
    validationState({ state: 'aborted', runs: runs('done', 'cancelled') }, 'g'),
    validationState({ state: 'evaluating', runs: runs('done', 'failed') }, 'g'),
    validationState({ state: 'evaluating', runs: runs('done', 'cancelled') }, 'g'),
    validationState({ state: 'interrupted', skipped: { g: { reason: 'Not needed' } }, runs: runs('skipped') }, 'g'),
    validationState({ state: 'evaluating', runs: runs('done', 'done') }, 'g'),
  ], ['queued', 'queued', 'running', 'queued', 'queued', 'interrupted', 'done', 'aborted', 'aborted', 'failed', 'cancelled', 'skipped', 'done']);
});

// Codex review of 6bccdb09: a void must spend only its own reserve, whatever legal reason and actor it carries.
test('explorations: records filled to the budget can all be voided with the widest legal reason, actor and timestamp, and the shard stays under the host limit', async (t) => {
  const { exploration, VOID_ROOM } = await import('../dist/explorations.js');
  const { LIMIT } = await import('../dist/store.js');
  const bytes = (value) => Buffer.byteLength(JSON.stringify(value));
  // Under the checks every accepted character takes at most 3 serialized bytes; the characters JSON escapes take 2.
  const reason = '中'.repeat(400), widest = { by: '中'.repeat(160), owner: true }, latest = -Number.MAX_SAFE_INTEGER;
  assert.ok(bytes('"\\\t\n\r'.repeat(80)) < bytes(reason));
  // The reserve is exactly what the widest void adds to a record that already has a revision.
  const probe = { objective: { id: 'obj-reserve' }, rounds: [], hypotheses: [] };
  const one = exploration(probe, 'record', probeInput(), widest, 1).exploration;
  assert.deepEqual(exploration(probe, 'revise', { id: one.id, outcome: 'falsified' }, widest, 2).changed, ['outcome']);
  const before = bytes(probe.explorations[0]);
  assert.equal(exploration(probe, 'void', { id: one.id, reason }, widest, latest).ok, true);
  assert.equal(bytes(probe.explorations[0]) - before, VOID_ROOM);
  // Legal records until the budget refuses one, then every record voided the widest way.
  const f = await fixture(t), o = await f.create({ repair: '0' });
  const d = { objective: { id: o.id }, rounds: [], hypotheses: [] }, shard = () => bytes({ objective: o.id, items: d.explorations });
  let refused;
  for (let i = 0; i < 2000 && !refused; i++) refused = exploration(d, 'record', probeInput({ summary: '"\\'.repeat(i % 4) }), widest, i).error;
  assert.match(refused, /at their storage limit/);
  assert.ok(d.explorations.length > 250, String(d.explorations.length));
  for (const x of [...d.explorations]) assert.equal(exploration(d, 'void', { id: x.id, reason }, widest, latest).ok, true, `void ${x.no}`);
  assert.ok(shard() <= LIMIT, String(shard()));
  // Through the store too: a member's records filled to the budget, the last voids committed next to the fullest shard.
  const author = { by: 'codex', member: true };
  const stored = { objective: { id: o.id }, rounds: [], hypotheses: [] };
  for (let i = 0; i < 2000; i++) if (exploration(stored, 'record', probeInput(), author, i).error) break;
  const last = stored.explorations.slice(-3).map((x) => x.id);
  for (const x of stored.explorations.slice(0, -3)) assert.equal(exploration(stored, 'void', { id: x.id, reason }, author, Date.now()).ok, true);
  await retain(f.storage, ownerKey('owner'), (state) => { state.experiments[o.id].explorations = stored.explorations; });
  for (const id of last) {
    const voided = await f.tool('explore', { op: 'void', id, reason }, 'codex', o.thread);
    assert.equal(voided.ok, true, JSON.stringify(voided));
  }
  const entries = await f.storage.list(), key = entries[ownerKey('owner')].value.shards.experiments[o.id].explorations;
  assert.ok(bytes(entries[key].value) <= LIMIT);
  assert.ok((await f.read()).experiments[o.id].explorations.every((x) => x.state === 'voided'));
});

// Codex review of 6bccdb09: one seed done, the next pending a retry after a stop is not "running".
test('explorations: a link to a group whose cycle was interrupted reads 中断，待恢复 until the resumed group finishes', async (t) => {
  const { parse } = await import('yaml');
  const f = await fixture(t), o = await f.create({ repair: '0' });
  await writeFile(join(f.project, 'simulate.mjs'), script.replace('if(config.holdForRelease) {', 'if(config.holdForRelease && Number(seed) === 23) {'));
  await f.initialize(o, { groups: [{ id: 'control', label: 'Control', vars: { holdForRelease: true }, control: true }], seeds: [17, 23] });
  const probe = await f.tool('explore', probeInput(), 'codex', o.thread);
  const link = async () => (await f.http('GET', undefined, { view: 'exp', project: f.project, pick: `obj:${o.id}`, expSec: 'explorations' })).explorations[0].validations[0].state;
  assert.equal((await f.http('POST', { op: 'runCycle', objective: o.id })).status, 200);
  await until(f.read, (s) => s.experiments[o.id].rounds[0]?.runs.some((r) => r.seed === 23 && r.state === 'running'), 'second seed running');
  assert.equal((await f.tool('explore', { op: 'link', id: probe.exploration.id, validationRefs: [{ cycle: 1, groupId: 'control' }] }, 'codex', o.thread)).ok, true);
  const attempt = (await f.read()).experiments[o.id].rounds[0].runs.find((r) => r.seed === 23);
  await until(() => readFile(join(attempt.directory, 'pid'), 'utf8').catch(() => ''), Boolean, 'second child process start');
  assert.equal(await link(), 'running');
  // The plugin stops during the second seed and starts again: the cycle is interrupted with one seed done.
  await f.activation().stop();
  await rm(join(f.project, 'active-run'), { recursive: true, force: true });
  f.start();
  await f.http('GET', undefined, { view: 'exp', project: f.project, pick: `obj:${o.id}` });
  const round = (await f.read()).experiments[o.id].rounds[0];
  assert.deepEqual([round.state, round.runs.map((r) => [r.state, !!r.retryable])], ['interrupted', [['done', false], ['failed', true]]]);
  assert.equal(await link(), 'interrupted');
  const zh = parse(await readFile(new URL('../console/i18n/zh.yaml', import.meta.url), 'utf8')).exploration.validationState;
  const en = parse(await readFile(new URL('../console/i18n/en.yaml', import.meta.url), 'utf8')).exploration.validationState;
  assert.deepEqual([zh.interrupted, en.interrupted, zh.aborted, en.aborted], ['中断，待恢复', 'Interrupted, will resume', '已中止', 'Aborted']);
  // Resumed, the group finishes and the link reads 已完成.
  await writeFile(join(f.project, 'release-run'), 'yes');
  assert.equal((await f.http('POST', { op: 'runCycle', objective: o.id })).status, 200);
  await until(f.read, (s) => s.experiments[o.id].rounds[0].state === 'evaluating', 'resumed cycle settled');
  assert.equal(await link(), 'done');
});

test('S5: end-to-end multi-question cycle via MCP rsi_operate/rsi_task/rsi_conclude isolates blocked workload question and records explicit candidate evidence', async (t) => {
  const f = await fixture(t), o = await f.create();
  await f.initialize(o, {
    groups: [{ id: 'control', label: 'Control', vars: {}, control: true }],
    seeds: [1],
  });
  await retain(f.storage, ownerKey('owner'), (st) => {
    const d = st.experiments[o.id];
    d.policy.manager = { catId: 'mgr-cat', name: '墨墨', handle: '@gemini' };
    d.executor.workloadVars = ['tokens'];
    d.executor.commands.submit = `node -e "const fs=require('fs'),c=JSON.parse(fs.readFileSync(process.argv[1],'utf8'));const q=(c.tokens||64)+(c.instances||1)*100;fs.writeFileSync(process.argv[2]+'/metrics.json',JSON.stringify({metrics:{score:q}}))" {config} {run}`;
    d.executor.commands.collect = '{run}/metrics.json';
  });

  // In requireControl tier ('confirm'), omitting the LoCoMo reference arm is rejected with 409.
  const missingRefSub = await f.tool('operate', {
    op: 'submitGroups',
    objectiveId: o.id,
    tier: 'confirm',
    questions: [
      { id: 'q-inst', label: '实例数 3 对 2', key: 'instances', reference: 2 },
      { id: 'q-bad-ds', label: '跨测试集非法问题', key: 'dataset', reference: '64 token' },
    ],
    groups: [
      { id: 'i2-64', label: '2实例 64t', version: 'v1', vars: { instances: 2, tokens: 64 }, comparison: { dataset: '64 token' }, notes: { memo: '备注 1' } },
      { id: 'i3-64', label: '3实例 64t', version: 'v1', vars: { instances: 3, tokens: 64 }, comparison: { dataset: '64 token' }, notes: { memo: '备注 2' } },
      { id: 'i3-locomo', label: '3实例 LoCoMo', version: 'v1', vars: { instances: 3, tokens: 512 }, comparison: { dataset: 'LoCoMo' } },
    ],
    seeds: [11],
  }, 'mgr-cat', 'infra-thread');
  assert.equal(missingRefSub.status, 409, JSON.stringify(missingRefSub));
  assert.match(missingRefSub.error, /i3-locomo/);

  // Submit paired arms on both workloads (64 token and LoCoMo) + 1 blocked workload question (dataset).
  const sub = await f.tool('operate', {
    op: 'submitGroups',
    objectiveId: o.id,
    tier: 'confirm',
    questions: [
      { id: 'q-inst', label: '实例数 3 对 2', key: 'instances', reference: 2 },
      { id: 'q-bad-ds', label: '跨测试集非法问题', key: 'dataset', reference: '64 token' },
    ],
    groups: [
      { id: 'i2-64', label: '2实例 64t', version: 'v1', vars: { instances: 2, tokens: 64 }, comparison: { dataset: '64 token' }, notes: { memo: '备注 1' } },
      { id: 'i3-64', label: '3实例 64t', version: 'v1', vars: { instances: 3, tokens: 64 }, comparison: { dataset: '64 token' }, notes: { memo: '备注 2' } },
      { id: 'i2-locomo', label: '2实例 LoCoMo', version: 'v1', vars: { instances: 2, tokens: 512 }, comparison: { dataset: 'LoCoMo' } },
      { id: 'i3-locomo', label: '3实例 LoCoMo', version: 'v1', vars: { instances: 3, tokens: 512 }, comparison: { dataset: 'LoCoMo' } },
    ],
    seeds: [11],
  }, 'mgr-cat', 'infra-thread');
  assert.equal(sub.ok, true, JSON.stringify(sub));
  assert.equal(sub.cycle, 1);

  await until(f.read, (s) => s.experiments[o.id].rounds[0]?.state === 'evaluating', 'S5 cycle finished');

  // Evaluator claims cycle 1 via rsi_task and inspects per-question comparison.
  const task = await f.tool('task', { cycle: 1 }, 'cat-b5ddoo9l', o.thread, 'eval-s5');
  const cmp = task.evaluate.comparison;
  assert.equal(cmp.questions.length, 2);
  assert.equal(cmp.questions.find((q) => q.id === 'q-bad-ds').blocked, true);
  assert.match(cmp.questions.find((q) => q.id === 'q-bad-ds').reason, /不同测试集是不同负载/);
  const qInst = cmp.questions.find((q) => q.id === 'q-inst');
  assert.equal(qInst.pairs.find((p) => p.group === 'i3-64').reference, 'i2-64');
  assert.equal(qInst.pairs.find((p) => p.group === 'i3-64').delta, 100);
  assert.equal(qInst.pairs.find((p) => p.group === 'i3-64').beats, true);
  assert.equal(qInst.pairs.find((p) => p.group === 'i3-locomo').reference, 'i2-locomo');
  assert.equal(qInst.pairs.find((p) => p.group === 'i3-locomo').delta, 100);
  assert.equal(qInst.pairs.find((p) => p.group === 'i3-locomo').beats, true);

  // Conclude with explicit candidate evidence -> elects i3-64 with provenance { questionId, group, reference }.
  const conc = await f.tool('conclude', {
    cycle: 1,
    verdict: 'keep',
    findings: ['64 token 与 LoCoMo 各自独立配对均提升 +100，显式选定 64 token 下的 i3-64 进入确认。'],
    candidate: { group: 'i3-64', questionId: 'q-inst', reference: 'i2-64' },
    options: [{ k: 'confirm-i3', title: '确认 3 实例', why: '同负载显著提升' }],
  }, 'cat-b5ddoo9l', o.thread, 'eval-s5');
  assert.equal(conc.ok, true, JSON.stringify(conc));
  const saved = (await f.read()).experiments[o.id];
  assert.equal(saved.candidate.id, 'i3-64');
  assert.deepEqual(saved.candidate.evidence, { questionId: 'q-inst', group: 'i3-64', reference: 'i2-64' });
  assert.deepEqual(saved.upcoming.questions.map((q) => q.id), ['q-inst']);
  assert.deepEqual(saved.upcoming.groups.map((g) => g.id), ['i2-64', 'i3-64']);
});

test('S5 r1 regression (Finding 1 E2E): confirmation cycle preserves selected question & reference arm (rejects when reference beats candidate, confirms when candidate beats reference)', async (t) => {
  const f = await fixture(t);

  // Case A: reference beats candidate on fresh confirmation seeds -> rejected (must NOT fall back to control instances=1).
  const oRej = await f.create();
  await f.initialize(oRej, { groups: [{ id: 'control', label: 'Control', vars: {}, control: true }], seeds: [1] });
  await retain(f.storage, ownerKey('owner'), (st) => {
    const d = st.experiments[oRej.id];
    d.policy.manager = { catId: 'mgr-cat', name: '墨墨', handle: '@gemini' };
    d.executor.commands.submit = `node -e "const fs=require('fs'),c=JSON.parse(fs.readFileSync(process.argv[1],'utf8'));const score=c.seed===1?(c.instances===3?200:100):(c.instances===2?300:c.instances===3?200:100);fs.writeFileSync(process.argv[2]+'/metrics.json',JSON.stringify({metrics:{score}}))" {config} {run}`;
    d.executor.commands.collect = '{run}/metrics.json';
  });
  assert.equal((await f.tool('operate', {
    op: 'submitGroups', objectiveId: oRej.id, tier: 'confirm',
    questions: [{ id: 'inst', key: 'instances', reference: 2 }],
    groups: [
      { id: 'i2', label: '2 instances', version: 'v1', vars: { instances: 2 } },
      { id: 'i3', label: '3 instances', version: 'v1', vars: { instances: 3 } },
    ],
    seedCount: 1,
  }, 'mgr-cat', 'infra-thread')).ok, true);
  await until(f.read, (s) => s.experiments[oRej.id].rounds[0]?.state === 'evaluating', 'rej c1 done');
  assert.equal((await f.tool('task', { cycle: 1 }, 'cat-b5ddoo9l', oRej.thread, 'eval-c1')).evaluate.cycle, 1);
  const c1Rej = await f.tool('conclude', {
    cycle: 1, verdict: 'keep', findings: ['i3 beat i2 on seed 1'],
    candidate: { group: 'i3', questionId: 'inst', reference: 'i2' },
    options: [{ k: 'confirm', title: 'confirm i3', why: 'verify on fresh seed' }],
  }, 'cat-b5ddoo9l', oRej.thread, 'eval-c1');
  assert.equal(c1Rej.ok, true, JSON.stringify(c1Rej));
  const afterC1Rej = (await f.read()).experiments[oRej.id];
  assert.deepEqual(afterC1Rej.upcoming.questions.map((q) => q.id), ['inst']);
  assert.deepEqual(afterC1Rej.upcoming.groups.map((g) => g.id), ['i2', 'i3']);

  await decide(f, oRej);
  const c2Rej = await execute(f, oRej);
  assert.deepEqual(c2Rej.plan.groups.map((g) => g.id), ['i2', 'i3']);
  assert.equal((await f.tool('task', { cycle: 2 }, 'cat-b5ddoo9l', oRej.thread, 'eval-c2')).evaluate.cycle, 2);
  const concRej = await f.tool('conclude', {
    cycle: 2, verdict: 'keep', findings: ['i2 beat i3 on confirmation seed 2'],
    options: [{ k: 'done', title: 'keep v1', why: 'candidate did not hold against i2', cites: [`${oRej.id}-cycle-1`] }],
  }, 'cat-b5ddoo9l', oRej.thread, 'eval-c2');
  assert.equal(concRej.ok, true, JSON.stringify(concRej));
  assert.equal(concRej.confirmation.status, 'rejected');
  const afterC2Rej = (await f.read()).experiments[oRej.id];
  assert.equal(afterC2Rej.objective.currentVersion, 'v1');
  assert.equal(afterC2Rej.upcoming.questions, undefined);

  // Case B: candidate truly beats reference on fresh confirmation seeds -> confirmed & adopted as v2 (with custom tiers).
  const oPass = await f.create();
  await f.initialize(oPass, { groups: [{ id: 'control', label: 'Control', vars: {}, control: true }], seeds: [1] });
  await retain(f.storage, ownerKey('owner'), (st) => {
    const d = st.experiments[oPass.id];
    d.policy.manager = { catId: 'mgr-cat', name: '墨墨', handle: '@gemini' };
    d.policy.tiers = [{ id: 'confirm', name: 'Confirm', requireControl: true, seedPolicy: 'fresh', adoption: true }];
    d.hypotheses = [{ id: 'h-inst', title: '3 instances beats 2 instances', status: 'active', source: { kind: 'manual', by: 'owner' }, createdAt: 1000 }];
    d.executor.commands.submit = `node -e "const fs=require('fs'),c=JSON.parse(fs.readFileSync(process.argv[1],'utf8'));const score=c.instances===3?260:c.instances===2?150:100;fs.writeFileSync(process.argv[2]+'/metrics.json',JSON.stringify({metrics:{score}}))" {config} {run}`;
    d.executor.commands.collect = '{run}/metrics.json';
  });
  assert.equal((await f.tool('operate', {
    op: 'submitGroups', objectiveId: oPass.id, tier: 'confirm', hypothesisIds: ['h-inst'],
    questions: [{ id: 'inst', key: 'instances', reference: 2 }],
    groups: [
      { id: 'i2', label: '2 instances', version: 'v1', vars: { instances: 2 } },
      { id: 'i3', label: '3 instances', version: 'v1', vars: { instances: 3 } },
    ],
    seedCount: 1,
  }, 'mgr-cat', 'infra-thread')).ok, true);
  await until(f.read, (s) => s.experiments[oPass.id].rounds[0]?.state === 'evaluating', 'pass c1 done');
  assert.equal((await f.tool('task', { cycle: 1 }, 'cat-b5ddoo9l', oPass.thread, 'eval-p1')).evaluate.cycle, 1);
  const c1Pass = await f.tool('conclude', {
    cycle: 1, verdict: 'keep', findings: ['i3 beat i2 on seed 1'],
    candidate: { group: 'i3', questionId: 'inst', reference: 'i2' },
    options: [{ k: 'confirm', title: 'confirm i3', why: 'verify on fresh seed' }],
  }, 'cat-b5ddoo9l', oPass.thread, 'eval-p1');
  assert.equal(c1Pass.ok, true, JSON.stringify(c1Pass));
  assert.equal(c1Pass.confirmation.status, 'candidate');
  await decide(f, oPass);
  const c2Pass = await execute(f, oPass);
  assert.deepEqual(c2Pass.plan.groups.map((g) => g.id), ['i2', 'i3']);
  assert.equal((await f.tool('task', { cycle: 2 }, 'cat-b5ddoo9l', oPass.thread, 'eval-p2')).evaluate.cycle, 2);
  const concPass = await f.tool('conclude', {
    cycle: 2, verdict: 'keep', findings: ['i3 beat i2 again on confirmation seed 2'],
    options: [{ k: 'next', title: 'adopt i3', why: 'held against i2 on fresh seed', cites: [`${oPass.id}-cycle-1`] }],
  }, 'cat-b5ddoo9l', oPass.thread, 'eval-p2');
  assert.equal(concPass.ok, true, JSON.stringify(concPass));
  assert.equal(concPass.confirmation.status, 'confirmed');
  const afterC2Pass = (await f.read()).experiments[oPass.id];
  assert.equal(afterC2Pass.objective.currentVersion, 'v2');
  assert.equal(afterC2Pass.versions.find((v) => v.id === 'v2').vars.instances, 3);
});

test('S5 r1 regression (Finding 2 E2E): runtime preflight config drift blocks question delta and eligibility while preserving absolute readings', async (t) => {
  const f = await fixture(t), o = await f.create();
  await f.initialize(o, { groups: [{ id: 'control', label: 'Control', vars: {}, control: true }], seeds: [1] });
  await retain(f.storage, ownerKey('owner'), (st) => {
    const d = st.experiments[o.id];
    d.policy.manager = { catId: 'mgr-cat', name: '墨墨', handle: '@gemini' };
    d.executor.commands.preflight = `node -e "const fs=require('fs'),c=JSON.parse(fs.readFileSync(process.argv[1],'utf8'));c.mode=c.instances===3?'boost':'base';fs.writeFileSync(process.argv[1],JSON.stringify(c))" {config}`;
    d.executor.commands.submit = `node -e "const fs=require('fs'),c=JSON.parse(fs.readFileSync(process.argv[1],'utf8'));const score=c.mode==='boost'?200:100;fs.writeFileSync(process.argv[2]+'/metrics.json',JSON.stringify({metrics:{score}}))" {config} {run}`;
    d.executor.commands.collect = '{run}/metrics.json';
  });
  assert.equal((await f.tool('operate', {
    op: 'submitGroups', objectiveId: o.id, tier: 'confirm',
    questions: [{ id: 'inst', key: 'instances', reference: 2 }],
    groups: [
      { id: 'a', label: '2 instances', version: 'v1', vars: { instances: 2 } },
      { id: 'b', label: '3 instances', version: 'v1', vars: { instances: 3 } },
    ],
    seeds: [1],
  }, 'mgr-cat', 'infra-thread')).ok, true);
  await until(f.read, (s) => s.experiments[o.id].rounds[0]?.state === 'evaluating', 'drift c1 done');
  const task = await f.tool('task', { cycle: 1 }, 'cat-b5ddoo9l', o.thread, 'eval-drift');
  const pair = task.evaluate.comparison.questions[0].pairs[0];
  assert.equal(pair.mean, 200);
  assert.equal(pair.referenceMean, 100);
  assert.equal(pair.delta, null);
  assert.equal(pair.eligible, false);
  assert.equal(pair.beats, false);
  assert.equal(pair.comparable, false);
  assert.match(pair.conditionDrift, /实测条件偏离计划声明/);
});

test('S5 r2 regression (Finding 1A E2E): manual replacement redefining question/reference is rejected with 409, and conclude blocks tampered confirmation cycleVars', async (t) => {
  const f = await fixture(t), o = await f.create();
  await f.initialize(o, { groups: [{ id: 'control', label: 'Control', vars: {}, control: true }], seeds: [11] });
  await retain(f.storage, ownerKey('owner'), (st) => {
    const d = st.experiments[o.id];
    d.policy.manager = { catId: 'mgr-cat', name: 'Manager', handle: '@gemini' };
    d.executor.commands.submit = `node -e "const fs=require('fs'),c=JSON.parse(fs.readFileSync(process.argv[1],'utf8'));const n=c.instances||1;const q=(c.mode==='tampered'?n*200:n===1?100:Number(c.seed)===1?n*100:(5-n)*100);fs.writeFileSync(process.argv[2]+'/metrics.json',JSON.stringify({metrics:{score:q}}))" {config} {run}`;
    d.executor.commands.collect = '{run}/metrics.json';
  });
  const submit = (overrides = {}) => f.tool('operate', {
    op: 'submitGroups', objectiveId: o.id, tier: 'confirm', seedCount: 1,
    questions: [{ id: 'q-inst', key: 'instances', reference: 2 }],
    groups: [
      { id: 'ref', label: '2 instances', vars: { instances: 2 } },
      { id: 'test', label: '3 instances', vars: { instances: 3 } },
    ],
    ...overrides,
  }, 'mgr-cat', 'infra-thread');

  assert.equal((await submit()).ok, true);
  await until(f.read, (s) => s.experiments[o.id].rounds[0]?.state === 'evaluating', 'r2-1a c1 done');
  const c1 = await report(f, o, 'keep');
  assert.equal(c1.confirmation.status, 'candidate');
  assert.deepEqual(c1.confirmation.evidence, { questionId: 'q-inst', group: 'test', reference: 'ref' });
  await decide(f, o);

  // 1) Manual submitGroups replacement changing reference from 2 -> 1 while reusing IDs is blocked with 409.
  const replacement = await submit({
    questions: [{ id: 'q-inst', key: 'instances', reference: 1 }],
    groups: [
      { id: 'ref', label: '1 instance', vars: { instances: 1 } },
      { id: 'test', label: '3 instances', vars: { instances: 3 }, confirm: true },
    ],
  });
  assert.equal(replacement.status, 409, JSON.stringify(replacement));
  assert.match(replacement.error, /改变了原选中问题|实验条件/);

  // 2) Defense-in-depth at conclude(): tampering non-resource cycleVars before auto confirmation runs prevents adoption.
  assert.equal((await f.http('POST', { op: 'cycleVars', objective: o.id, vars: { mode: 'tampered' } })).ok, true);
  await execute(f, o);
  const c2 = await report(f, o, 'keep');
  assert.equal(c2.confirmation.status, 'insufficient');
  assert.match(c2.confirmation.reason, /实验条件与来源周期不一致/);
  assert.equal((await f.read()).experiments[o.id].objective.currentVersion, 'v1');
});

test('S5 r2 regression (Finding 1B E2E): auto confirmation preserves shared non-resource cycleVars while still requiring fresh leases under requireCycleVars', async (t) => {
  const f = await fixture(t);

  // Case A: C1 shared non-resource cycleVars { mode: 'source' } is preserved on C2, preventing false promotion.
  const oRej = await f.create();
  await f.initialize(oRej, { groups: [{ id: 'control', label: 'Control', vars: {}, control: true }], seeds: [11] });
  await retain(f.storage, ownerKey('owner'), (st) => {
    const d = st.experiments[oRej.id];
    d.policy.manager = { catId: 'mgr-cat', name: 'Manager', handle: '@gemini' };
    d.executor.commands.submit = `node -e "const fs=require('fs'),c=JSON.parse(fs.readFileSync(process.argv[1],'utf8'));const n=c.instances||1;const q=(c.mode==='source'?(Number(c.seed)===1?n*100:(5-n)*100):n*100);fs.writeFileSync(process.argv[2]+'/metrics.json',JSON.stringify({metrics:{score:q}}))" {config} {run}`;
    d.executor.commands.collect = '{run}/metrics.json';
  });
  assert.equal((await f.tool('operate', {
    op: 'submitGroups', objectiveId: oRej.id, tier: 'confirm', seedCount: 1, cycleVars: { mode: 'source' },
    questions: [{ id: 'q-inst', key: 'instances', reference: 2 }],
    groups: [
      { id: 'i2', label: '2 instances', version: 'v1', vars: { instances: 2 } },
      { id: 'i3', label: '3 instances', version: 'v1', vars: { instances: 3 } },
    ],
  }, 'mgr-cat', 'infra-thread')).ok, true);
  await until(f.read, (s) => s.experiments[oRej.id].rounds[0]?.state === 'evaluating', 'r2-1b-rej c1 done');
  const c1Rej = await report(f, oRej, 'keep');
  assert.equal(c1Rej.confirmation.status, 'candidate');
  await decide(f, oRej);
  const c2Rej = await execute(f, oRej);
  assert.equal(c2Rej.plan.workloadVars?.mode, 'source');
  assert.deepEqual(c2Rej.runs.map((r) => [r.group, r.metrics.score]), [['i2', 300], ['i3', 200]]);
  const resRej = await report(f, oRej, 'keep');
  assert.equal(resRej.confirmation.status, 'rejected');
  assert.equal((await f.read()).experiments[oRej.id].objective.currentVersion, 'v1');

  // Case B: With requireCycleVars + resourceVars:['lease'], C2 carries mode:'source', still demands fresh lease:'L2', and confirms when i3 genuinely wins.
  const oLease = await f.create();
  await f.initialize(oLease, { groups: [{ id: 'control', label: 'Control', vars: {}, control: true }], seeds: [11] });
  await retain(f.storage, ownerKey('owner'), (st) => {
    const d = st.experiments[oLease.id];
    d.policy.manager = { catId: 'mgr-cat', name: 'Manager', handle: '@gemini' };
    d.policy.requireCycleVars = true;
    d.policy.tiers = [{ id: 'confirm', name: 'Confirm', requireControl: true, seedPolicy: 'fresh', requireCycleVars: true, resourceVars: ['lease'], adoption: true }];
    d.hypotheses = [{ id: 'h-lease', title: 'i3 beats i2 under mode=source', status: 'active', source: { kind: 'manual', by: 'owner' }, createdAt: 1000 }];
    d.executor.commands.submit = `node -e "const fs=require('fs'),c=JSON.parse(fs.readFileSync(process.argv[1],'utf8'));const score=(c.mode==='source'&&c.lease?(c.instances===3?260:150):10);fs.writeFileSync(process.argv[2]+'/metrics.json',JSON.stringify({metrics:{score}}))" {config} {run}`;
    d.executor.commands.collect = '{run}/metrics.json';
  });
  assert.equal((await f.tool('operate', {
    op: 'submitGroups', objectiveId: oLease.id, tier: 'confirm', seedCount: 1, hypothesisIds: ['h-lease'],
    cycleVars: { lease: 'L1', mode: 'source' },
    questions: [{ id: 'q-inst', key: 'instances', reference: 2 }],
    groups: [
      { id: 'i2', label: '2 instances', version: 'v1', vars: { instances: 2 } },
      { id: 'i3', label: '3 instances', version: 'v1', vars: { instances: 3 } },
    ],
  }, 'mgr-cat', 'infra-thread')).ok, true);
  await until(f.read, (s) => s.experiments[oLease.id].rounds[0]?.state === 'evaluating', 'r2-1b-lease c1 done');
  assert.equal((await report(f, oLease, 'keep')).confirmation.status, 'candidate');
  await decide(f, oLease);
  const waiting = (await f.read()).experiments[oLease.id];
  assert.equal(waiting.upcoming.cycleVars, undefined);
  assert.deepEqual(waiting.upcoming.workloadVars, { mode: 'source' });
  const blocked = await f.http('POST', { op: 'runCycle', objective: oLease.id });
  assert.equal(blocked.status, 400);
  assert.match(blocked.error || '', /cycleVars/);
  assert.equal((await f.http('POST', { op: 'cycleVars', objective: oLease.id, vars: { lease: 'L2' } })).ok, true);
  const c2Lease = await execute(f, oLease);
  assert.equal(c2Lease.plan.cycleVars?.lease, 'L2');
  assert.equal(c2Lease.plan.workloadVars?.mode, 'source');
  const resLease = await report(f, oLease, 'keep');
  assert.equal(resLease.confirmation.status, 'confirmed');
  const adoptedLease = (await f.read()).experiments[oLease.id];
  assert.equal(adoptedLease.objective.currentVersion, 'v2');
  assert.deepEqual(adoptedLease.versions.find((v) => v.id === 'v2').vars, { instances: 3, mode: 'source' });
  assert.equal(adoptedLease.versions.find((v) => v.id === 'v2').vars.lease, undefined);

  // S5 r3 regression (Findings 1 & 2, custom tier): choosing "same" after adoption preserves C2's post-confirmation successor
  // and runs C3 on the newly confirmed v2 default with fresh lease:'L3', reproducing the verified 260 score.
  await decide(f, oLease);
  assert.equal((await f.http('POST', { op: 'cycleVars', objective: oLease.id, vars: { lease: 'L3' } })).ok, true);
  const c3Lease = await execute(f, oLease);
  assert.equal(c3Lease.plan.questions, undefined);
  const c3CtrlRun = c3Lease.runs.find((run) => c3Lease.plan.groups.find((g) => g.id === run.group)?.control);
  assert.ok(c3CtrlRun, JSON.stringify(c3Lease.plan));
  assert.equal(c3Lease.plan.groups.find((g) => g.control)?.version, 'v2');
  assert.equal(c3CtrlRun.metrics.score, 260);
});

test('S5 r3 regression (Findings 1 & 2, default tier): adopting saves verified scientific vars, "same" runs C3 on new v2 default, and fresh v2 run reproduces score', async (t) => {
  const f = await fixture(t), o = await f.create();
  await f.initialize(o, { groups: [{ id: 'control', label: 'Control', vars: {}, control: true }], seeds: [11] });
  await retain(f.storage, ownerKey('owner'), (st) => {
    const d = st.experiments[o.id];
    d.policy.manager = { catId: 'mgr-cat', name: 'Manager', handle: '@gemini' };
    d.executor.commands.submit = `node -e "const fs=require('fs'),c=JSON.parse(fs.readFileSync(process.argv[1],'utf8'));const n=c.instances||1;const q=(c.mode==='source'?n*100:10);fs.writeFileSync(process.argv[2]+'/metrics.json',JSON.stringify({metrics:{score:q}}))" {config} {run}`;
    d.executor.commands.collect = '{run}/metrics.json';
  });
  assert.equal((await f.tool('operate', {
    op: 'submitGroups', objectiveId: o.id, tier: 'confirm', seedCount: 1, cycleVars: { mode: 'source' },
    questions: [{ id: 'q-inst', key: 'instances', reference: 2 }],
    groups: [
      { id: 'i2', label: '2 instances', version: 'v1', vars: { instances: 2 } },
      { id: 'i3', label: '3 instances', version: 'v1', vars: { instances: 3 } },
    ],
  }, 'mgr-cat', 'infra-thread')).ok, true);
  await until(f.read, (s) => s.experiments[o.id].rounds[0]?.state === 'evaluating', 'r3 c1 done');
  assert.equal((await report(f, o, 'keep')).confirmation.status, 'candidate');
  await decide(f, o);
  await execute(f, o);
  const res = await report(f, o, 'keep');
  assert.equal(res.confirmation.status, 'confirmed', JSON.stringify(res.confirmation));

  const adopted = (await f.read()).experiments[o.id];
  assert.equal(adopted.objective.currentVersion, 'v2');
  assert.deepEqual(adopted.versions.find((v) => v.id === 'v2').vars, { instances: 3, mode: 'source' });

  // Choosing "same" must NOT re-attach old questions onto the new control-only C3 plan.
  await decide(f, o);
  const c3Start = await f.http('POST', { op: 'runCycle', objective: o.id });
  assert.equal(c3Start.status, 200, JSON.stringify(c3Start));
  const c3 = (await until(f.read, (s) => s.experiments[o.id].rounds[2]?.state === 'evaluating', 'r3 c3 done')).experiments[o.id].rounds[2];
  assert.equal(c3.plan.questions, undefined);
  assert.equal(c3.plan.groups.find((g) => g.id === 'control')?.version, 'v2');
  assert.equal(c3.runs.find((r) => r.group === 'control').metrics.score, 300);

  // Conclude C3 and also verify a fresh submitGroups run of v2 with empty group vars reproduces 300.
  await report(f, o, 'keep');
  await decide(f, o);
  const c4 = await f.tool('operate', {
    op: 'submitGroups', objectiveId: o.id, tier: 'explore', seedCount: 1,
    groups: [{ id: 'new-default', label: 'New default', version: 'v2', vars: {} }],
  }, 'mgr-cat', 'infra-thread');
  assert.equal(c4.ok, true, JSON.stringify(c4));
  const c4Done = (await until(f.read, (s) => s.experiments[o.id].rounds[3]?.state === 'evaluating', 'r3 c4 done')).experiments[o.id].rounds[3];
  assert.equal(c4Done.runs.find((r) => r.group === 'new-default').metrics.score, 300);
});

test('explorations: get reads one record back in full without writing; unknown ids, a missing id and outsiders are refused', async (t) => {
  const f = await fixture(t), o = await f.create({ repair: '0' });
  await f.initialize(o, { groups: [{ id: 'control', label: 'Control', vars: { delta: 0 }, control: true }, { id: 'change', label: 'Bucketed', vars: { delta: 1 } }], seeds: [11, 23] });
  const made = await f.tool('explore', probeInput({ method: '10-second closed loop', summary: 'Padding dropped',
    observations: [{ label: 'Probe QPS', value: 1250, unit: 'req/s' }], links: [{ kind: 'commit', title: 'Bucketing', url: 'https://example.com/repo/commit/abc1234' }] }), 'codex', o.thread);
  assert.equal(made.ok, true, JSON.stringify(made));
  const revised = await f.tool('explore', { op: 'revise', id: made.exploration.id, outcome: 'falsified' }, 'codex', o.thread);
  assert.equal(revised.ok, true, JSON.stringify(revised));
  const root = async () => JSON.stringify(await f.host.storage.get(ownerKey('owner')));
  const before = await root();
  // Everything recorded comes back: readings, links, validation links and the revision history, not only the status index.
  assert.deepEqual(await f.tool('explore', { op: 'get', id: made.exploration.id }, 'codex', o.thread), { ok: true, exploration: revised.exploration });
  assert.equal(await root(), before, 'reading writes nothing');
  assert.equal((await f.tool('explore', { op: 'get', id: 'exp-00000000' }, 'codex', o.thread)).status, 404);
  assert.equal((await f.tool('explore', { op: 'get' }, 'codex', o.thread)).status, 400);
  assert.equal((await f.tool('explore', { op: 'get', id: made.exploration.id }, 'stranger', o.thread)).status, 403);
  assert.equal(await root(), before);
});
