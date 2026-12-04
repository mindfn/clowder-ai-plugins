import { EXPORT_TOOL } from './export-schema.js';
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { digest, exportableRound, exportCycle, exportExploration, PRIVATE_PUBLICATION, type IndexEntry, type ExportIndex } from './export-projection.js';
import { json } from './backend.js';
import { isState, readState, record } from './store.js';
import type { Data, Experiment, RsiState, RsiStorage } from './types.js';

const MAX_BODY = 1024 * 1024;
const RPC_VERSION = '2.0';
const PROTOCOL = '2025-03-26';
const forbidden = () => ({ error: 'RSI export scope required', status: 403 });
const invalid = () => ({ error: 'Provide schemaVersion 1, a full objectiveId and exactly one valid export selector', status: 400 });
const objectiveId = (v: unknown): v is string => typeof v === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(v);
const revision = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
const positive = (v: unknown): v is number => revision(v) && v > 0;
const allowedKeys = (v: Data, keys: string[]) => Object.keys(v).every(key => keys.includes(key));

function validInput(input: unknown): input is Data {
  if (!record(input) || input.schemaVersion !== 1 || !objectiveId(input.objectiveId)
    || !allowedKeys(input, ['schemaVersion', 'objectiveId', 'cycle', 'explorationId', 'index'])) return false;
  const selectors = ['cycle', 'explorationId', 'index'].filter(key => Object.hasOwn(input, key));
  if (selectors.length !== 1) return false;
  if (selectors[0] === 'cycle') return positive(input.cycle);
  if (selectors[0] === 'explorationId') return objectiveId(input.explorationId);
  return record(input.index) && allowedKeys(input.index, ['sinceRevision'])
    && (!Object.hasOwn(input.index, 'sinceRevision') || revision(input.index.sinceRevision));
}

export function manageExportGrant(state: RsiState, owner: string, body: Data, now: number): Data {
  if (!objectiveId(body.objectiveId)) return { error: 'Provide the full objectiveId', status: 400 };
  const d = Object.hasOwn(state.experiments, body.objectiveId) ? state.experiments[body.objectiveId] : undefined;
  if (!d) return { error: 'Objective not found', status: 404 };
  if (body.op === 'exportRevoke') {
    if (d.exportGrant) {
      d.exportGrant.revokedAt = now;
      delete d.exportGrant.tokenHash;
    }
    return { ok: true };
  }
  const { expiresAt, catIds = [], publicText = [], publicLabels = [] } = body;
  const strings = (v: unknown, n: number, width: number): v is string[] =>
    Array.isArray(v) && v.length <= n && v.every(item => typeof item === 'string' && item.length > 0 && item.length <= width);
  if (!positive(expiresAt) || expiresAt <= now || expiresAt > now + 365 * 86400_000
    || !strings(catIds, 32, 160) || catIds.some(id => !/^[\w-]+$/.test(id))
    || !strings(publicText, 512, 2048) || Buffer.byteLength(JSON.stringify(publicText)) > 64 * 1024 || !strings(publicLabels, 128, 128) || publicLabels.some(key => !/^[\w-]+$/.test(key))) {
    return { error: 'Provide expiresAt in the next 365 days and valid optional catIds, publicText and publicLabels', status: 400 };
  }
  // Embed only the storage namespace locator, never trust it for authority. The bound grant holds the verifier.
  const token = `rsi1.${owner.slice(4)}.${body.objectiveId}.${randomBytes(32).toString('base64url')}`;
  d.exportGrant = {
    sourceId: d.exportGrant?.sourceId ?? `rsi-${randomUUID()}`,
    tokenHash: digest(token), expiresAt, catIds: [...new Set(catIds)],
    publication: { text: [...new Set(publicText)], labels: [...new Set(publicLabels)] },
  };
  return { ok: true, objectiveId: body.objectiveId, sourceId: d.exportGrant.sourceId, expiresAt, token };
}

type AuthenticatedActor = { owner: true } | { catId: string };
type ExportActor = AuthenticatedActor | { token: string };
const liveGrant = (grant: Data | undefined): grant is Data => !!grant && grant.revokedAt === undefined && grant.expiresAt > Date.now();

function matchingToken(grant: Data | undefined, token: string): boolean {
  return liveGrant(grant) && typeof grant.tokenHash === 'string' && /^[a-f0-9]{64}$/.test(grant.tokenHash)
    && timingSafeEqual(Buffer.from(grant.tokenHash, 'hex'), Buffer.from(digest(token), 'hex'));
}

export async function readExport(storage: RsiStorage, key: string, input: unknown, actor: AuthenticatedActor): Promise<Data> {
  if (!validInput(input)) return invalid();
  const stored = await readState(storage, key, { readonly: true });
  return fromSnapshot(stored, input, actor);
}

function fromSnapshot(stored: Awaited<ReturnType<typeof readState>>, input: Data, actor: ExportActor): Data {
  const d = isState(stored?.value) && Object.hasOwn(stored.value.experiments, input.objectiveId)
    ? stored.value.experiments[input.objectiveId] : undefined;
  const grant = d?.exportGrant;
  const authorized = 'owner' in actor || ('catId' in actor
    ? liveGrant(grant) && grant.catIds.includes(actor.catId) : matchingToken(grant, actor.token));
  if (!authorized) return forbidden();
  if (!d) return { error: 'Objective not found', status: 404 };
  if (!grant || !d.exportIndex) return { error: 'Export has not been enabled for this objective', status: 409 };
  const sourceRevision = stored?.root?.seq;
  if (!revision(sourceRevision)) return { error: 'No stable export snapshot is available', status: 409 };
  const envelope = { schemaVersion: 1, sourceId: grant.sourceId, objectiveId: input.objectiveId, sourceRevision };
  if (input.index) {
    const since = input.index.sinceRevision ?? -1;
    if (since > sourceRevision) return { error: 'Export cursor is ahead of the current snapshot', status: 409 };
    const index: ExportIndex = d.exportIndex;
    const changed = (entry: IndexEntry) => entry.revision > since && entry.revision <= sourceRevision;
    return { ...envelope, index: {
      cycles: Object.entries(index.cycles).filter(([, entry]) => changed(entry)).map(([n, entry]) => ({ cycle: Number(n), revision: entry.revision })),
      explorations: Object.entries(index.explorations).filter(([, entry]) => changed(entry)).map(([explorationId, entry]) => ({ explorationId, revision: entry.revision })),
      adoptionSequence: index.adoptionSequence,
    } };
  }
  if (input.cycle !== undefined) {
    const round = d.rounds.find((round: Data) => round.n === input.cycle && exportableRound(round));
    if (round) {
      const payload = exportCycle(d, round, grant.publication ?? PRIVATE_PUBLICATION);
      // Some running-cycle comparisons can read a frozen git config. Refuse a changed projection
      // until a root commit can assign it a revision, rather than changing the same version in place.
      if (digest(JSON.stringify(payload)) !== d.exportIndex.cycles[round.n]?.hash) {
        return { error: 'Cycle projection changed outside the committed snapshot', status: 409 };
      }
      return { ...envelope, ...payload };
    }
  } else {
    const entry = d.explorations?.find(entry => entry.id === input.explorationId);
    if (entry) return { ...envelope, ...exportExploration(d, entry, grant.publication ?? PRIVATE_PUBLICATION) };
  }
  return { error: 'Export record not found', status: 404 };
}

const tokenParts = (token: unknown) => typeof token === 'string' && token.length < 1024
  ? /^rsi1\.([A-Za-z0-9_-]{1,512})\.([A-Za-z0-9_-]{1,128})\.[A-Za-z0-9_-]{43}$/.exec(token) : null;

export function exportRpcResponse(id: unknown, value: Data, status = 200) {
  const response = json(status, { jsonrpc: RPC_VERSION, id, result: value });
  return Buffer.byteLength(response.body) <= MAX_BODY ? response : json(413, { error: 'Export response exceeds the Host response limit' });
}

export function exportToolResult(payload: Data) {
  return payload.error
    ? { isError: true, content: [{ type: 'text', text: JSON.stringify(payload) }] }
    : { content: [], structuredContent: payload };
}

export async function exportWebhook(storage: RsiStorage, request: unknown) {
  if (!record(request) || request.method !== 'POST') return json(405, { error: 'POST required' });
  const candidate = record(request.headers) ? request.headers['x-rsi-export-token'] : undefined;
  const parts = tokenParts(candidate);
  if (!parts) return json(403, forbidden());
  const token = candidate as string, key = `rsi:${parts[1]}`, scope = parts[2]!;
  if (!(await storage.get(key))) return json(403, forbidden());
  const stored = await readState(storage, key, { readonly: true });
  const grant = isState(stored?.value) && Object.hasOwn(stored.value.experiments, scope)
    ? stored.value.experiments[scope]?.exportGrant : undefined;
  if (!matchingToken(grant, token)) return json(403, forbidden());
  const body = request.body;
  // The Host provides an already parsed JSON body for declared webhooks.
  if (!record(body) || body.jsonrpc !== RPC_VERSION || typeof body.method !== 'string') return json(400, { error: 'Invalid JSON-RPC request' });
  const id = body.id, params = record(body.params) ? body.params : {};
  if (id === undefined) return { status: 202, headers: { 'cache-control': 'no-store' }, body: '' };
  if (!(typeof id === 'string' || typeof id === 'number') || String(id).length > 256) return json(400, { error: 'Invalid JSON-RPC id' });
  if (body.method === 'initialize') return exportRpcResponse(id, {
    protocolVersion: ['2024-11-05', '2025-03-26', '2025-06-18', '2025-11-25'].includes(params.protocolVersion) ? params.protocolVersion : PROTOCOL,
    capabilities: { tools: {} }, serverInfo: { name: 'official-rsi-export', version: '1' },
  });
  if (body.method === 'ping') return exportRpcResponse(id, {});
  if (body.method === 'tools/list') {
    const { name, description, inputSchema } = EXPORT_TOOL;
    return exportRpcResponse(id, { tools: [{ name, description, inputSchema }] });
  }
  if (body.method !== 'tools/call' || params.name !== EXPORT_TOOL.name) {
    return json(404, { jsonrpc: RPC_VERSION, id, error: { code: -32601, message: 'Method not found' } });
  }
  const input = params.arguments;
  const payload = !validInput(input) ? invalid() : input.objectiveId !== scope ? forbidden() : fromSnapshot(stored, input, { token });
  // Older MCP clients expect JSON text. Use a single encoding to keep the Host response bounded.
  const result = request.headers?.['mcp-protocol-version'] === '2024-11-05'
    ? { content: [{ type: 'text', text: JSON.stringify(payload) }], ...(payload.error ? { isError: true } : {}) }
    : exportToolResult(payload);
  return exportRpcResponse(id, result, payload.status ?? 200);
}
