import { matrix, short } from './cycles.js';
import { roundMetrics } from './compare.js';
import { markdownTable } from './structured-data.js';
import { groupSkip } from './groups.js';
import type { Data, Experiment } from './types.js';

const localize = (zh: string, en: string) => ({ t: 'rsi.tables.localized', args: [zh, en] });
const display = (value: unknown) => value == null ? null : typeof value === 'object' ? JSON.stringify(value) : String(value);
const compact = (value: string | undefined, limit: number) => {
  const chars = [...(value || '').replace(/\s+/g, ' ').trim()];
  return chars.length > limit ? `${chars.slice(0, limit - 1).join('').trimEnd()}…` : chars.join('');
};

export function preparationTable(d: Experiment, plan: Data | undefined) {
  if (!plan?.groups?.length) return '';
  const groups = plan.groups.map((group: Data) => {
    const v = d.versions.find((v: Data) => v.id === group.version);
    return { group, params: { ...v?.vars, ...group.vars, ...(plan.workloadVars && typeof plan.workloadVars === 'object' ? plan.workloadVars : {}), ...plan.cycleVars }, scope: { ...plan.comparison, ...group.comparison } };
  });
  const base = ['group', 'role', 'version'];
  const scopeKeys = ['dataset', 'spec'].filter(key => groups.some(({ scope }: Data) => scope[key]));
  const variableKeys = [...new Set<string>(groups.flatMap(({ params }: Data) => Object.keys(params)))];
  const columns = (names: string[], scopeNames: Record<string, string>) => [
    ...base.map((key, i) => ({ key, label: names[i] })),
    ...scopeKeys.map(key => ({ key, label: scopeNames[key] })),
    ...variableKeys.map((label, i) => ({ key: `param${i}`, label })),
  ];
  const rows = (roles: string[]) => groups.map(({ group, params, scope }: Data) => ({
    group: group.label || group.id,
    role: group.control ? [roles[0], group.role === 'baseline' && roles[1]].filter(Boolean).join(' / ') : roles[group.role === 'baseline' ? 1 : 2],
    version: group.version ?? d.objective.currentVersion,
    ...scope,
    ...Object.fromEntries(variableKeys.map((key, i) => [`param${i}`, display(params[key])])),
  }));
  return localize(
    markdownTable(columns(['分组', '角色', '版本'], { dataset: '测试集', spec: '规格' }), rows(['对照', '基线', '实验'])),
    markdownTable(columns(['Group', 'Role', 'Version'], { dataset: 'Dataset', spec: 'Specification' }), rows(['Control', 'Baseline', 'Experiment'])),
  );
}

export function measurementTables(d: Experiment, round: Data) {
  const groups: Data[] = round.plan.groups;
  const cells: Data[] = matrix(d, round);
  const readings = new Map(cells.map(cell => [JSON.stringify([cell.metric, cell.group]), cell]));
  const metrics: Data[] = roundMetrics(d, round).items;
  function table(selected: Data[], english: boolean) {
    return markdownTable([
      { key: 'metric', label: english ? 'Metric' : '指标' },
      ...groups.map((g, i) => ({ key: `g${i}`, label: g.label || g.id, align: 'end' as const })),
    ], selected.map(m => ({
      metric: `${m.name || m.id}${m.unit ? ` (${m.unit})` : ''}`,
      ...Object.fromEntries(groups.map((g, i) => {
        if (groupSkip(round, g.id)) return [`g${i}`, english ? 'Skipped' : '未测'];
        const c = readings.get(JSON.stringify([m.id, g.id]));
        if (typeof c?.mean !== 'number' || !Number.isFinite(c.mean)) return [`g${i}`, null];
        return [`g${i}`, `${short(c.mean)}${typeof c.sd === 'number' ? ` ± ${short(c.sd)}` : ''}`];
      })),
    })));
  }
  const primary = metrics.filter(m => !m.guard), guards = metrics.filter(m => m.guard);
  return {
    primary: primary.length ? localize(table(primary, false), table(primary, true)) : '',
    guards: guards.length ? localize(table(guards, false), table(guards, true)) : '',
  };
}

export function deliveryTable(round: Data, scale: Data, delivery: Data) {
  const { best, table, limits, readouts } = delivery.criterion;
  const spec = scale.slices?.find((slice: Data) => slice.id === table);
  const names = new Map<string, Data>((spec?.stats || []).map((stat: Data) => [stat.id, stat]));
  const heading = [...new Set<string>([best, ...readouts])].map(id => names.get(id));
  const labels = new Map<string, string>(round.plan.groups.map((group: Data) => [group.id, group.label || group.id]));
  const limitRows = limits.map((limit: Data, index: number) => {
    const stat = names.get(limit.stat);
    return { ...limit, index, label: `${stat?.name ?? limit.stat} ${limit.dir === 'up' ? '≥' : '≤'} ${short(limit.threshold)}${stat?.unit ? ' ' + stat.unit : ''}` };
  });
  const render = (english: boolean) => markdownTable([
    { key: 'group', label: english ? 'Group' : '分组' },
    ...heading.map((stat, index) => ({ key: `m${index}`, label: stat?.unit ? `${stat.name} (${stat.unit})` : stat?.name || best, align: 'end' as const })),
    { key: 'coverage', label: english ? 'Measured seeds' : '有效种子' },
    { key: 'gaps', label: english ? 'Evidence gaps' : '证据缺口' },
  ], delivery.groups.map((group: Data) => {
    const issues: Record<string, string> = english
      ? { pending: 'Pending', skipped: 'Skipped', failed: 'Failed', 'no-evidence': 'No measured evidence', 'missing-curve': 'Curve missing', 'outside-limits': 'No point met the limit' }
      : { pending: '待测', skipped: '已跳过', failed: '运行失败', 'no-evidence': '没有实测证据', 'missing-curve': '缺少曲线', 'outside-limits': '无达标测点' };
    const gaps = group.seeds.filter((seed: Data) => seed.status !== 'measured').map((seed: Data) => {
      const detail = seed.status === 'missing-points' ? seed.missing.map((point: Data) =>
        `${point.at} · ${point.stats.map((id: string) => names.get(id)?.name ?? id).join(', ')} ${english ? 'missing' : '缺值'}`).join(' · ')
        : issues[seed.status];
      return `seed ${seed.seed} · ${detail}`;
    }).join(' / ');
    return {
      group: labels.get(group.group) ?? '',
      coverage: `${group.stats[best].n}/${group.seeds.length}`,
      gaps,
      ...Object.fromEntries(heading.map((stat, index) => {
        const cell = group.stats[stat?.id || best];
        return [`m${index}`, cell.mean == null ? null : `${short(cell.mean)}${cell.sd == null ? '' : ' ± ' + short(cell.sd)}`];
      })),
    };
  }));
  return {
    target: limitRows.map((limit: Data) => limit.label).join(' · '),
    limits: limitRows,
    stats: [...names.values()].map(stat => ({ v: stat.id, label: stat.unit ? `${stat.name} (${stat.unit})` : stat.name })),
    table: localize(render(false), render(true)),
  };
}

export function hypothesisMatrix(categories: Data[]) {
  if (!categories.length) return '';
  const stages = ['active', 'queued', 'closed', 'parked'];
  function table(columns: string[], uncategorized: string, unmeasured: string) {
    const content = (h: Data) => [
      compact(h.method || h.title, 56),
      h.refLinks.some((ref: Data) => ref.unmeasured) ? unmeasured : '',
      compact(h.rejectionReason || h.summary || h.refLinks.find((ref: Data) => ref.headline)?.headline, 96),
    ].filter(Boolean).join(' · ');
    return markdownTable(
      [{ key: 'category', label: columns[0] }, ...stages.map((key, i) => ({ key, label: columns[i + 1] }))],
      categories.map(c => ({
        category: c.label || uncategorized,
        ...Object.fromEntries(stages.map(stage => [stage, c.items.filter((h: Data) => h.group === stage).map(content).join('\n') || null])),
      })),
    );
  }
  return localize(
    table(['优化方向', '推进中', '待验证', '已收官', '未采纳或搁置'], '未分类', '未测'),
    table(['Optimization area', 'In progress', 'To verify', 'Concluded', 'Declined or parked'], 'Uncategorized', 'Unmeasured'),
  );
}
