import { record, text } from './store.js';
import type { Data } from './types.js';

type Scalar = string | number | boolean | null;
type Column = { key: string; label: string; unit?: string; align?: 'start' | 'end' };
export type DataBlocks = {
  tables?: { title: string; columns: Column[]; rows: Record<string, Scalar>[] }[];
  kv?: { label: string; value: Scalar; tone?: 'info' | 'ok' | 'warn' | 'danger' }[];
  refs?: ({ label: string; url: string } | { label: string; cycle: number; group?: string })[];
};
const MAX_BYTES = 12 * 1024;
export const RUN_BLOCKS_BUDGET = 96 * 1024;
const label = (v: unknown, size = 160): v is string => text(v) && (v as string).length <= size;
const keys = (value: Data, allowed: string[]) => Object.keys(value).every(k => allowed.includes(k));
const scalar = (value: unknown): value is Scalar => value === null || typeof value === 'boolean' || typeof value === 'number' && Number.isFinite(value) || typeof value === 'string' && value.length <= 600;

export function parseDataBlocks(input: unknown): { data?: DataBlocks; error?: string } {
  if (input === undefined) return {};
  if (!record(input) || !keys(input, ['tables', 'kv', 'refs']) || Buffer.byteLength(JSON.stringify(input)) > MAX_BYTES)
    return { error: 'dataBlocks must contain tables, kv or refs and fit within 12 KiB' };
  const { tables, kv, refs } = input;
  if (tables !== undefined && (!Array.isArray(tables) || tables.length > 6 || tables.some(table => {
    if (!record(table) || !keys(table, ['title', 'columns', 'rows']) || !label(table.title)
        || !Array.isArray(table.columns) || !table.columns.length || table.columns.length > 20
        || !Array.isArray(table.rows) || table.rows.length > 80) return true;
    if (table.columns.some((c: unknown) => !record(c) || !keys(c, ['key', 'label', 'unit', 'align'])
        || !label(c.key, 64) || !label(c.label) || c.unit !== undefined && !label(c.unit, 32)
        || c.align !== undefined && !['start', 'end'].includes(c.align))) return true;
    const columns = new Set(table.columns.map((c: Data) => c.key));
    return columns.size !== table.columns.length || table.rows.some((row: unknown) => !record(row)
      || Object.entries(row).some(([key, value]) => !columns.has(key) || !scalar(value)));
  }))) return { error: 'dataBlocks.tables require a title, distinct column keys and scalar cells using those keys' };
  if (kv !== undefined && (!Array.isArray(kv) || kv.length > 40 || kv.some(item =>
    !record(item) || !keys(item, ['label', 'value', 'tone']) || !label(item.label) || !scalar(item.value)
    || item.tone !== undefined && !['info', 'ok', 'warn', 'danger'].includes(item.tone)))) return { error: 'Invalid dataBlocks.kv' };
  if (refs !== undefined && (!Array.isArray(refs) || refs.length > 20 || refs.some(ref => {
    if (!record(ref) || !label(ref.label) || /\r|\n/.test(ref.label)) return true;
    if (Object.hasOwn(ref, 'url')) return !keys(ref, ['label', 'url']) || !label(ref.url, 2048) || !/^https?:\/\/[^\s<>]+$/i.test(ref.url);
    return !keys(ref, ['label', 'cycle', 'group']) || !Number.isSafeInteger(ref.cycle) || ref.cycle < 1
      || ref.group !== undefined && !label(ref.group, 120);
  }))) return { error: 'Invalid dataBlocks.refs (use HTTP(S) URLs or cycle/group IDs)' };
  return { data: structuredClone(input) };
}

// PDL's native Markdown renderer splits every ASCII pipe and reads a table one line at a time.
function markdownCell(value: Scalar | undefined): string {
  return String(value ?? '—')
    .replaceAll('|', '｜').replace(/\r\n?|\n/g, ' ↵ ')
    .replaceAll('](', '] (').replaceAll('`', '｀').replaceAll('\0', '')
    .replace(/^(:?)-(?=-)/, '$1−');
}

export function markdownTable(columns: Column[], rows: Record<string, Scalar>[]): string {
  if (!columns.length || !rows.length) return '';
  const row = (cells: string[]) => `| ${cells.join(' | ')} |`;
  return [
    row(columns.map(c => markdownCell(c.unit ? `${c.label} (${c.unit})` : c.label))),
    row(columns.map(c => c.align === 'end' ? '---:' : ':---')),
    ...rows.map(r => row(columns.map(c => markdownCell(Object.hasOwn(r, c.key) ? r[c.key] : undefined)))),
  ].join('\n');
}

export function dataBlockViews(data: DataBlocks | undefined, cyclePick: (cycle: number) => string) {
  if (!data || !data.tables?.length && !data.kv?.length && !data.refs?.length) return null;
  return {
    tables: (data.tables || []).map(table => ({ title: table.title, markdown: markdownTable(table.columns, table.rows) })).filter(table => table.markdown),
    kv: (data.kv || []).map(item => ({ ...item, value: item.value === null ? '—' : String(item.value), warn: item.tone === 'warn' || item.tone === 'danger' })),
    refs: (data.refs || []).map(ref => {
      if ('url' in ref) {
        const caption = ref.label.replaceAll('[', '［').replaceAll(']', '］');
        const url = ref.url.replace(/^https?:/i, scheme => scheme.toLowerCase())
          .replaceAll('(', '%28').replaceAll(')', '%29');
        return { ...ref, markdown: `[${caption}](${url})` };
      }
      return { ...ref, pick: cyclePick(ref.cycle) };
    }),
  };
}

export function cycleDataNodes(versions: Data[], round: Data) {
  const version = versions.find(v => v.id === round.govDataVersion);
  const revision = versions.find(v => v.id === round.govRevision?.version)?.revisions?.find((r: Data) => r.rev === round.govRevision.rev);
  const plan = round.plan?.dataBlocks;
  const evaluation = round.report?.dataBlocks;
  return {
    prep: plan ? [{ data: plan }] : [],
    apply: [],
    collect: (round.runs || []).filter((run: Data) => run.dataBlocks || run.dataBlocksIssue).map((run: Data) => ({
      group: run.group, seed: run.seed, data: run.dataBlocks, issue: run.dataBlocksIssue,
    })),
    eval: evaluation ? [{ data: evaluation }] : [],
    discuss: Object.entries(round.report?.directionData || {}).map(([member, data]) => ({ member, data })),
    gov: revision?.dataBlocks ? [{ version: round.govRevision.version, data: revision.dataBlocks }] : version?.dataBlocks ? [{ version: version.id, data: version.dataBlocks }] : [],
  };
}
