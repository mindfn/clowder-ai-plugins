import { record } from './store.js';

const labels = {
  background: '背景信息',
  references: '参考资料',
  primaryOutput: '关键输出',
  baselineNote: '对比基线',
  priorOptimizations: '起点版本已做的优化',
};
type BriefField = keyof typeof labels;
export type ObjectiveBrief = Partial<Record<BriefField, string>>;
const fields = Object.keys(labels) as BriefField[];

// Console forms submit flat fields; native clients can also send a brief object.
export function briefInput(input: Record<string, unknown>): unknown {
  if (input.brief !== undefined) return input.brief;
  return Object.fromEntries(fields.filter(field => input[field] !== undefined).map(field => [field, input[field]]));
}

export function parseBrief(input: unknown, prior?: ObjectiveBrief): { brief?: ObjectiveBrief; error?: string } {
  if (input === undefined) return { brief: prior };
  if (!record(input) || Object.keys(input).some(key => !Object.hasOwn(labels, key))) return { error: 'Invalid objective brief' };
  const brief = { ...prior };
  for (const field of fields) {
    const value = input[field];
    if (value === undefined) continue;
    if (typeof value !== 'string' || value.length > 4000) return { error: `brief.${field} must be a string of up to 4000 characters` };
    if (value.trim()) brief[field] = value.trim();
    else delete brief[field];
  }
  return { brief: Object.keys(brief).length ? brief : undefined };
}

export function formatBrief(brief?: ObjectiveBrief): string {
  if (!brief) return '';
  const lines = fields.flatMap(field => brief[field] ? [`${labels[field]}：${brief[field]}`] : []);
  return lines.length ? `\n\n立项补充（供第 1 步整理为确认条目）：\n${lines.join('\n')}` : '';
}
