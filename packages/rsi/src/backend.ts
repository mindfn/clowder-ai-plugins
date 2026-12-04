import { exportWebhook, manageExportGrant, readExport } from './export-read.js';
import { follow, viewModel } from './views.js';
import { act, selected } from './actions.js';
import { createRuntime } from './runtime.js';
import { invalidateProjects, mergeProjects, projectCatalog, threadProject, withLiveProjects } from './projects.js';
import { isState, load, ownerKey, readState, record, update } from './store.js';
import { canRebindThread, threadPicker } from './threads.js';
import { exploreAction, exploreRead, findRealObjective, operateAction, statusAction, toolAction } from './tools.js';
import type { Data, Experiment, OwnerContext, RsiHost, ToolContext } from './types.js';
export { ownerKey, readState } from './store.js';

export function json(status: number, payload: unknown) {
  return { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }, body: JSON.stringify(payload ?? null) };
}

const CAS_CONFLICT_ERROR = 'RSI state changed, please retry';
const CAS_RETRY_OPS = new Set(['appendGroups', 'submitGroups']);

async function updateWithRetry(
  storage: RsiHost['storage'],
  key: string,
  retry: boolean,
  change: (state: import('./types.js').RsiState) => Data,
  assertCurrent: () => Promise<void>,
): Promise<Data> {
  const attempts = retry ? 8 : 1;
  let result: Data = { error: CAS_CONFLICT_ERROR, status: 409 };
  for (let i = 0; i < attempts; i++) {
    result = await update(storage, key, change, assertCurrent);
    if (!(result.status === 409 && result.error === CAS_CONFLICT_ERROR)) return result;
  }
  return result;
}

export function createRsi(host: RsiHost) {
  const runtime = createRuntime(host), ready = runtime.start();
  async function handle(input: unknown, context: OwnerContext | undefined, method: 'GET' | 'POST') {
    if (context?.kind !== 'owner-http-request') return json(403, { error: 'Owner request required' });
    if (!record(input) || !record(input.request)) return json(400, { error: 'Invalid request' });
    if (input.request.method !== method) return json(405, { error: 'Invalid method' });
    if (context.operation !== (method === 'GET' ? 'read' : 'write')) return json(403, { error: 'Invalid owner operation' });
    if (input.request.query !== undefined && !record(input.request.query)) return json(400, { error: 'Invalid query' });
    if (method === 'POST' && (!record(input.request.body) || typeof input.request.body.op !== 'string')) return json(400, { error: 'Invalid operation' });
    await context.assertCurrent();
    await ready;
    const key = ownerKey(context.userId), query: Data = { ...(input.request.query || {}) };
    if (method === 'GET' && query.view === 'export') {
      const { view: _view, ...args } = query;
      // HTTP query parameters are strings. Keep the same export selector validation as MCP.
      const parsed: Data = { ...args, schemaVersion: args.schemaVersion === '1' ? 1 : args.schemaVersion };
      if (typeof parsed.cycle === 'string' && /^\d+$/.test(parsed.cycle)) parsed.cycle = Number(parsed.cycle);
      if (typeof parsed.index === 'string') {
        try { parsed.index = JSON.parse(parsed.index); } catch { return json(400, { error: 'Invalid export index selector' }); }
      }
      const payload = await readExport(host.storage, key, parsed, { owner: true });
      await context.assertCurrent();
      return json(payload.status ?? 200, payload);
    }
    const bodyForExport = input.request.body;
    if (method === 'POST' && record(bodyForExport) && ['exportAuthorize', 'exportRevoke'].includes(bodyForExport.op)) {
      if (!(await host.storage.get(key))) return json(404, { error: 'Objective not found' });
      const result = await updateWithRetry(host.storage, key, true,
        next => manageExportGrant(next, key, bodyForExport, Date.now()), () => context.assertCurrent());
      return json(result.status ?? 200, result);
    }
    const current = await load(host.storage, key, () => context.assertCurrent(), { readonly: true });
    if (!current) return json(409, { error: 'RSI state changed, please retry' });
    if (!isState(current.value)) return json(500, { error: 'Invalid RSI data' });
    const postOp = method === 'POST' ? (input.request.body as Data).op : undefined;
    let refreshed = typeof postOp === 'string' && ['new', 'newExp', 'rebindThread', 'refresh'].includes(postOp);
    const [initialCatalog, currentThreadProject] = await Promise.all([
      projectCatalog(host, { fresh: refreshed }),
      typeof query.thread === 'string' && query.thread ? threadProject(host, query.thread) : Promise.resolve(undefined),
    ]);
    let catalog = initialCatalog;
    // The current conversation's project: the page follows it when nothing was chosen in this conversation.
    if (typeof query.thread === 'string' && query.thread) query.threadProject = currentThreadProject;
    if (!refreshed && typeof currentThreadProject === 'string' && currentThreadProject && currentThreadProject !== 'default'
      && !catalog.live.some((p) => p.id === currentThreadProject)) {
      catalog = await projectCatalog(host, { fresh: true });
      refreshed = true;
    }
    if (method === 'GET') {
      if (typeof query.view !== 'string') return json(400, { error: 'Provide a view' });
      let state = withLiveProjects(current.value, catalog.live);
      if (follow(state, query).missing && !refreshed) {
        catalog = await projectCatalog(host, { fresh: true });
        state = withLiveProjects(current.value, catalog.live);
      }
      if (follow(state, query).missing) return json(404, { error: 'Project not found' });
      const result = viewModel(state, query.view, query);
      if (result === undefined) return json(400, { error: 'Unknown view' });
      if (result && (query.view === 'home' || query.view === 'exp')) {
        const experiment = query.view === 'exp' ? state.experiments[result.id] : undefined;
        const project = experiment?.objective.projectPath || state.projects.find(p => p.id === result.projectId)?.projectPath;
        if (project && (query.view === 'home' || experiment && canRebindThread(state, experiment, Date.now()))) {
          result.threadPicker = threadPicker(state, catalog.threads, project, query.view === 'home' ? query.thread : undefined);
        }
      }
      return json(200, result);
    }
    const body: Data = { ...input.request.body };
    // Resolve targets from the fresh owner-visible directory; a submitted ID alone does not establish visibility.
    delete body.targetThread;
    delete body.reuseThread;
    if (['new', 'newExp'].includes(body.op)) {
      const mode = body.threadMode;
      const currentId = typeof body.thread === 'string' && body.thread !== 'default' ? body.thread : '';
      const selectedId = typeof mode === 'string' && mode.startsWith('thread:') ? mode.slice('thread:'.length) : '';
      const currentThread = catalog.threads.find(thread => thread.id === currentId);
      const selectedThread = catalog.threads.find(thread => thread.id === selectedId);
      if (body.project === '') {
        if (typeof body.thread !== 'string') return json(400, { error: 'Choose a project or open this dialog from a project conversation' });
        if (!currentThread?.projectRef) return json(400, { error: 'The current conversation has no project' });
        body.project = currentThread.projectRef;
      }
      if (typeof mode === 'string' && mode.startsWith('thread:') && !selectedThread) return json(400, { error: '所选对话已不存在或不可用' });
      if (mode === 'current' && currentId && !currentThread) return json(400, { error: '当前对话已不存在或不可用' });
      body.targetThread = selectedThread || (mode === 'current' || !mode ? currentThread : null);
    } else if (body.op === 'rebindThread') {
      const targetId = typeof body.threadMode === 'string' && body.threadMode.startsWith('thread:') ? body.threadMode.slice('thread:'.length) : '';
      if (!targetId) return json(400, { error: '请选择要改绑的已有对话' });
      body.targetThread = catalog.threads.find(thread => thread.id === targetId);
      if (!body.targetThread) return json(400, { error: '所选对话已不存在或不可用' });
    }
    let created: string | undefined, removed: Experiment[] = [];
    const retryCas = CAS_RETRY_OPS.has(String(body.op));
    let pinnedObjective: string | undefined = typeof body.objective === 'string' && body.objective ? body.objective : undefined;
    let pinnedAppendCycle: number | undefined;
    const isImplicitAppend = body.op === 'appendGroups' && (body.n === undefined || body.n === '');
    const result = await updateWithRetry(host.storage, key, retryCas, (next) => {
      mergeProjects(next, catalog.live);
      // A write acts on what the page shows: the followed or chosen project and pick, without the conversation tag.
      const at = follow(next, query), shown = { ...query, project: at.project, pick: at.pick };
      const project = next.projects.find((p) => p.id === (body.project || shown.project));
      body.projectPath = project?.projectPath;
      if (retryCas && pinnedObjective === undefined) {
        const resolvedObj = selected(next, body, shown);
        if (typeof resolvedObj === 'string' && resolvedObj) pinnedObjective = resolvedObj;
      }
      const before = next.outbox.length, had = { ...next.experiments };
      const effectiveBody = {
        ...body,
        ...(pinnedObjective ? { objective: pinnedObjective } : {}),
        ...(isImplicitAppend && pinnedAppendCycle !== undefined ? { _pinnedN: pinnedAppendCycle } : {}),
      };
      const result = act(next, effectiveBody, shown, Date.now());
      const resolvedAppendCycle = typeof result.previousCycle === 'number'
        ? result.previousCycle
        : typeof result.cycle === 'number' ? result.cycle : undefined;
      if (isImplicitAppend && pinnedAppendCycle === undefined && resolvedAppendCycle !== undefined) {
        pinnedAppendCycle = resolvedAppendCycle;
      }
      created = next.outbox.slice(before).find((e) => e.kind === 'createThread')?.objective;
      removed = Object.values(had).filter((d) => !next.experiments[d.objective.id]);
      return result;
    }, () => context.assertCurrent());
    if (result.error) { const { status = 400, ...payload } = result; return json(status, payload); }
    if (removed.length) await runtime.drop(removed);
    await runtime.flush(key);
    if (created) {
      invalidateProjects(host);
      const saved = await readState(host.storage, key, { readonly: true });
      const id = isState(saved?.value) && saved.value.experiments[created]?.objective.thread;
      // Open the new objective's conversation, then the RSI panel; the panel follows that conversation to the objective.
      if (id) return json(200, { ok: true, acts: [{ act: 'thread', args: { id } }, { act: 'open', args: { ref: 'plugin:official.rsi/rsi.panel' } }] });
    }
    return json(200, result);
  }
  return {
    view: (input: unknown, context?: OwnerContext) => handle(input, context, 'GET'),
    act: (input: unknown, context?: OwnerContext) => handle(input, context, 'POST'),
    exportWebhook: (request: unknown) => exportWebhook(host.storage, request),
    async tool(method: string, input: unknown, ctx?: ToolContext) {
      if (!ctx || !ctx.catId || !ctx.threadId || !ctx.userId || !ctx.invocationId) return { error: 'Host tool context required', status: 403 };
      if (!record(input)) return { error: 'Tool input must be an object', status: 400 };
      await ctx.assertCurrent();
      await ready;
      const key = ownerKey(ctx.userId);
      if (method === 'rsi.export') {
        const result = await readExport(host.storage, key, input, { catId: ctx.catId });
        await ctx.assertCurrent();
        return result;
      }
      if (method === 'rsi.status') {
        const stored = await readState(host.storage, key, { readonly: true });
        if (!stored || !isState(stored.value)) return { error: 'No RSI objective for this owner', status: 404 };
        return statusAction(stored.value, input, ctx);
      }
      // Reading an exploration back stays out of the write path, like status: it never moves the root revision.
      if (method === 'rsi.explore' && record(input) && input.op === 'get') {
        const stored = await readState(host.storage, key, { readonly: true });
        if (!stored || !isState(stored.value)) return { error: 'No RSI objective for this owner', status: 404 };
        return exploreRead(stored.value, input, ctx);
      }
      if (!(await host.storage.get(key))) return { error: 'No RSI objective for this owner', status: 404 };
      const retryCas = method === 'rsi.operate' && CAS_RETRY_OPS.has(String((input as Data).op));
      const isImplicitAppend = method === 'rsi.operate' && (input as Data).op === 'appendGroups'
        && ((input as Data).n === undefined || (input as Data).n === '');
      let pinnedObjectiveId: string | undefined = typeof (input as Data).objectiveId === 'string' && (input as Data).objectiveId
        ? String((input as Data).objectiveId).trim()
        : undefined;
      let pinnedAppendCycle: number | undefined;
      const result = await updateWithRetry(host.storage, key, retryCas, (state) => {
        const before = state.outbox.length;
        if (retryCas && pinnedObjectiveId === undefined) {
          const resolvedObj = findRealObjective(state, input as Data, ctx)?.objective.id;
          if (resolvedObj) pinnedObjectiveId = resolvedObj;
        }
        const effectiveInput = retryCas
          ? {
              ...(input as Data),
              ...(pinnedObjectiveId ? { objectiveId: pinnedObjectiveId } : {}),
              ...(isImplicitAppend && pinnedAppendCycle !== undefined ? { _pinnedN: pinnedAppendCycle } : {}),
            }
          : input;
        const result = method === 'rsi.operate'
          ? operateAction(state, effectiveInput as Data, ctx, Date.now())
          : method === 'rsi.explore' ? exploreAction(state, input, ctx, Date.now())
          : toolAction(state, method, effectiveInput as Data, ctx, Date.now());
        const resolvedAppendCycle = typeof result.previousCycle === 'number'
          ? result.previousCycle
          : typeof result.cycle === 'number' ? result.cycle : undefined;
        if (isImplicitAppend && pinnedAppendCycle === undefined && resolvedAppendCycle !== undefined) {
          pinnedAppendCycle = resolvedAppendCycle;
        }
        if (result.error) return result;
        // Steps that became this member's while it is still in this turn (same thread): tell it here instead of waking it again.
        const mine = state.outbox.slice(before).filter((e) => e.kind === 'agent' && e.action !== 'refreshHypotheses' && e.member === ctx.catId && e.thread === ctx.threadId && !e.sent);
        for (const e of mine) e.inTurn = ctx.invocationId;
        const steps = mine.filter((e) => e.section).map((e) => state.experiments[e.objective].plan.findIndex((p) => p.k === e.section) + 1);
        const turns = [...(steps.length ? [`第 ${steps.join('、')} 步`] : []), ...mine.filter((e) => !e.section).map((e) => `「${e.message?.title}」`)].join('、');
        return mine.length ? { ...result, next: `${turns}也轮到你了：接着调用原生 MCP 工具 rsi_task 做，不用等新的消息。` } : result;
      }, () => ctx.assertCurrent());
      if (!result.error) await runtime.flush(key);
      return result;
    },
    async tick() { await ready; await runtime.tick(); },
    deliver: runtime.deliver,
    stop: () => runtime.stop(),
  };
}
