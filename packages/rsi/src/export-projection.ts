import { createHash } from 'node:crypto';
import { armOf } from './arms.js';
import { projectCycleResults, resultRunState, type CycleResults } from './group-results.js';
import { resourceKeys } from './parameters.js';
import type { Data, Experiment } from './types.js';

export const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const finite = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);
const positive = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) > 0;
const identifier = (value: unknown) => typeof value === 'string' && /^[A-Za-z0-9_][A-Za-z0-9_-]{0,127}$/.test(value);
const coordinate = (value: string): string => identifier(value) ? value : `id-${digest(value)}`;
// Keep registered metric/table keys usable across every wire field, including dotted names.
const measurementKey = (value: string) => /^[\p{L}\p{N}_][\p{L}\p{N}_.-]{0,127}$/u.test(value)
  && !['__proto__', 'constructor', 'prototype'].includes(value) ? value : 'metric:' + digest(value);
const date = (value: unknown) => finite(value) && Math.abs(value) <= 8.64e15 ? new Date(value).toISOString() : null;
const direction = (value: unknown) => value === 'down' ? 'down' : 'up';
const verdicts = new Set(['keep', 'tune', 'rollback', 'insufficient', 'baseline', 'sunset']);
const phases = new Set(['planned', 'running', 'evaluating', 'done', 'aborting', 'aborted', 'interrupted', 'repairing', 'repaired']);
const linkKinds = new Set(['commit', 'branch', 'package', 'report', 'artifact']);
const privateLabelKeys = new Set(['seed', 'tier', 'reservedSeeds', 'pairedPlan', 'lease', 'jobId', 'token', 'password', 'cwd', 'worktree']);
const nonPublicText = /(?:^|\s)(?:~?\/(?:Users|home|tmp|private|var|mnt|root|workspace)\/|file:\/\/|[A-Za-z]:[\\/]|rsi1\.[\w.-]+)|-----BEGIN [A-Z ]*PRIVATE KEY-----/i;
const comparisonReasons = new Set(['不同负载，不比较', '实测条件不同，不比较', '其它实验条件不同，不比较', '追加组未配对', '缺少同条件参照']);

interface Publication {
  text: string[];
  labels: string[];
}
export const PRIVATE_PUBLICATION: Publication = { text: [], labels: [] };

class Publish {
  readonly texts: Set<string>;
  readonly labelKeys: Set<string>;
  constructor(policy: Publication) {
    this.texts = new Set(policy.text);
    this.labelKeys = new Set(policy.labels);
  }
  text(value: unknown, fallback = ''): string {
    return typeof value === 'string' && this.texts.has(value) && !nonPublicText.test(value) ? value : fallback;
  }
  axis(value: unknown): number | string | undefined {
    if (finite(value)) return value;
    if (typeof value !== 'string') return undefined;
    return this.text(value, `point-${digest(value).slice(0, 16)}`);
  }
  labels(values: Data, excluded: Set<string>) {
    return Object.fromEntries(Object.entries(values).filter(([key, value]) =>
      identifier(key) && this.labelKeys.has(key) && !excluded.has(key) && !privateLabelKeys.has(key)
      && (finite(value) || typeof value === 'boolean' || typeof value === 'string' && !!this.text(value))));
  }
  links(values: unknown) {
    if (!Array.isArray(values)) return [];
    return values.flatMap(value => {
      if (!value || !linkKinds.has(value.kind) || !this.text(value.url) || !value.url.startsWith('https://')) return [];
      try {
        const url = new URL(value.url);
        if (url.username || url.password || url.search || (url.hash && !/^#L\d+(?:-L\d+)?$/.test(url.hash))) return [];
        return [{ kind: value.kind, url: value.url, title: this.text(value.title, value.kind) }];
      } catch { return []; }
    });
  }
}

function values(input: Data | undefined, metricKeys: Set<string>) {
  return Object.fromEntries(Object.entries(input ?? {}).filter(([key, value]) => metricKeys.has(key) && finite(value))
    .map(([key, value]) => [measurementKey(key), value]));
}

function sourceRow(d: Experiment, cycle: unknown, groupId: unknown): Data | null {
  if (!positive(cycle) || typeof groupId !== 'string') return null;
  const round = d.rounds.find((entry: Data) => entry.n === cycle);
  if (!round?.plan?.groups?.some((entry: Data) => entry.id === groupId)) return null;
  return { cycle, groupId: coordinate(groupId), armNo: armOf(d, cycle, groupId) };
}

function description(p: Publish, fields: Data) {
  const reason = p.text(fields.reason);
  if (reason || comparisonReasons.has(fields.reason)) return fields.reason;
  if (fields.workload) return '不同负载，不比较';
  if (fields.conditionDrift) return '实测条件不同，不比较';
  if (fields.diffReason) return '其它实验条件不同，不比较';
  if (fields.unpaired) return '追加组未配对';
  if (fields.missingReference) return '缺少同条件参照';
  return '';
}

interface AssessmentSource {
  delivery?: Data;
  groups: Data[];
  comparisons: Data[];
}

// The report archive keeps only the structured assessment inputs. Save the actual tokens for approved
// publication to be decided at read time, with no raw runs, command output, or comparison diagnostics.
function assessmentSnapshot(result: CycleResults): AssessmentSource {
  const delivery = result.delivery;
  const privateValues = new Publish(PRIVATE_PUBLICATION);
  return {
    ...(delivery ? { delivery: {
      version: delivery.version, revision: delivery.revision, criterion: structuredClone(delivery.criterion),
    } } : {}),
    groups: result.rows.map(row => ({
      groupId: row.groupId,
      keyMetrics: row.keyMetrics.map(({ metricKey, n, mean, sd }) => ({ metricKey, n, mean, sd })),
      selectedPoints: structuredClone(row.selectedPoints),
      guardrails: row.guardrails.map(({ metricKey, direction, threshold, value, status, runId }: Data) => ({ metricKey, direction, threshold, value, status, runId })),
    })),
    comparisons: result.rows.flatMap(row => row.comparisons.map(entry => {
      const { questionId, group, reference, referenceFrom, metricKey, delta, comparable, eligible, beats, crossCycleReference } = entry;
      return { questionId, group, reference, referenceFrom: referenceFrom ? { cycle: referenceFrom.cycle, group: referenceFrom.group } : null,
        metricKey, delta, comparable, eligible, beats, crossCycleReference, reason: description(privateValues, entry) };
    })),
  };
}

function archiveFor(d: Experiment, cycle: number): Data {
  return (d.exportArchive ??= {})[cycle] ??= {};
}

export function freezeOriginalReport(d: Experiment, round: Data, at?: number, compared?: Data) {
  if (!verdicts.has(round.report?.verdict) || d.exportArchive?.[round.n]?.report) return;
  archiveFor(d, round.n).report = {
    at: at ?? null, verdict: round.report.verdict, summary: round.report.summary ?? '',
    links: round.report.links ?? [],
    assessment: compared ? assessmentSnapshot(projectCycleResults(d, round, compared)) : null,
  };
}

export function recordAdoption(d: Experiment, cycle: number | undefined, groupId: string | undefined, version: Data, previous: string, mode: string, now: number) {
  if (version.id === previous || !sourceRow(d, cycle, groupId)) return;
  const sequence = (d.exportAdoptionSequence ?? 0) + 1;
  const archive = archiveFor(d, cycle!);
  (archive.adoptions ??= []).push({
    decisionId: `adopt-${sequence}`, sequence, decidedAt: now, mode, sourceGroupId: groupId,
    adoptedVersionId: version.id, adoptedVersionParentId: version.parent ?? null, previousVersionId: previous,
  });
  d.exportAdoptionSequence = sequence;
}

function metricDefinitions(scale: Data) {
  const items: Data[] = (scale.items ?? []).filter((item: Data) => typeof item.id === 'string' && item.id.length > 0);
  const tables: Data[] = (scale.slices ?? []).filter((table: Data) => typeof table.id === 'string' && table.id.length > 0);
  return {
    items, keys: new Set<string>(items.map(item => item.id)), tables,
    byTable: new Map(tables.map(table => [table.id, new Set<string>(table.stats.filter((stat: Data) => typeof stat.id === 'string' && stat.id.length > 0).map((stat: Data) => stat.id))])),
  };
}

function assessment(d: Experiment, round: Data, source: AssessmentSource, p: Publish, definitions: ReturnType<typeof metricDefinitions>): Data {
  const rawDelivery = source.delivery, criterion = rawDelivery?.criterion;
  const curveKeys = definitions.byTable.get(criterion?.table) ?? new Set<string>();
  const readouts = criterion ? [...new Set<string>([criterion.best, ...criterion.readouts])].filter(key => curveKeys.has(key)).slice(0, 3) : [];
  const limits = criterion?.limits.filter((limit: Data) => curveKeys.has(limit.stat) && finite(limit.threshold))
    .map((limit: Data) => ({ metricKey: measurementKey(limit.stat), direction: direction(limit.dir), threshold: limit.threshold })) ?? [];
  const review = round.deliveryReviews?.[rawDelivery?.revision - 2];
  const delivery = rawDelivery && limits.length && readouts.length && curveKeys.has(criterion.best) ? {
    version: coordinate(rawDelivery.version), revision: rawDelivery.revision, tableId: measurementKey(criterion.table), best: measurementKey(criterion.best), limits, readouts: readouts.map(measurementKey),
    ...(date(review?.at) ? { revisedAt: date(review.at) } : {}),
    ...(p.text(review?.reason) ? { revisionReason: p.text(review.reason) } : {}),
  } : undefined;
  return {
    ...(delivery ? { delivery } : {}),
    groups: source.groups.map(group => ({
      groupId: coordinate(group.groupId),
      keyMetrics: group.keyMetrics.filter((metric: Data) => (delivery ? curveKeys : definitions.keys).has(metric.metricKey))
        .map(({ metricKey, n, mean, sd }: Data) => ({ metricKey: measurementKey(metricKey), n, mean: finite(mean) ? mean : null, sd: n > 1 && finite(sd) ? sd : null })),
      selectedPoints: delivery ? group.selectedPoints.map((point: Data) => ({
        seed: point.seed, runId: point.run ? coordinate(point.run) : null, status: point.status,
        ...(p.axis(point.at) !== undefined ? { at: p.axis(point.at) } : {}),
        ...(point.values ? { values: values(point.values, curveKeys) } : {}),
        ...(point.missing ? { missing: point.missing.flatMap((entry: Data) => {
          const at = p.axis(entry.at);
          return at === undefined ? [] : [{ at, metricKeys: entry.stats.filter((key: string) => curveKeys.has(key)).map(measurementKey) }];
        }) } : {}),
      })) : [],
      guardrails: group.guardrails.filter((entry: Data) => definitions.keys.has(entry.metricKey) && finite(entry.threshold)).map((entry: Data) => ({
        metricKey: measurementKey(entry.metricKey), direction: direction(entry.direction), threshold: entry.threshold, value: finite(entry.value) ? entry.value : null,
        status: entry.status, ...(entry.runId ? { runId: coordinate(entry.runId) } : {}),
      })),
    })),
    comparisons: source.comparisons.filter(entry => definitions.keys.has(entry.metricKey)).map(entry => {
      const reference = entry.referenceFrom
        ? sourceRow(d, entry.referenceFrom.cycle, entry.referenceFrom.group)
        : sourceRow(d, round.n, entry.reference);
      const kind = reference && entry.crossCycleReference ? 'cross_cycle_reference'
        : reference && entry.comparable && finite(entry.delta) ? 'same_cycle_measured' : 'not_comparable';
      const reason = description(p, entry);
      return {
        questionId: entry.questionId ? coordinate(entry.questionId) : null, groupId: coordinate(entry.group), reference, metricKey: measurementKey(entry.metricKey),
        delta: kind !== 'not_comparable' && finite(entry.delta) ? entry.delta : null, kind,
        beatsReference: kind === 'same_cycle_measured' ? !!entry.beats : null,
        evidenceEligible: kind === 'same_cycle_measured' && !!entry.eligible, ...(reason ? { reason } : {}),
      };
    }),
  };
}

export function exportCycle(d: Experiment, round: Data, policy: Publication): Data {
  const p = new Publish(policy), result = projectCycleResults(d, round);
  const definitions = metricDefinitions(result.scale), resources = new Set(resourceKeys(round.plan));
  const archive = d.exportArchive?.[round.n];
  // Pre-S6 rounds have an original report for as long as the legacy report hasn't been rewritten.
  const original = archive?.report ?? (verdicts.has(round.report?.verdict) ? { verdict: round.report.verdict, summary: round.report.summary, links: round.report.links } : null);
  const startedAt = date(round.start), endedAt = date(round.end), reportLinks = p.links(original?.links);
  return {
    facts: {
      kind: 'cycle', cycle: round.n, phase: phases.has(round.state) ? round.state : 'planned',
      ...(round.tier ? { tier: coordinate(round.tier) } : {}), ...(startedAt ? { startedAt } : {}), ...(endedAt ? { endedAt } : {}),
      metricScale: {
        version: result.scale.version ? coordinate(result.scale.version) : null,
        metrics: definitions.items.map(item => ({ key: measurementKey(item.id), label: p.text(item.name, measurementKey(item.id)), unit: p.text(item.unit), direction: direction(item.dir) })),
        curves: definitions.tables.map(table => ({ tableId: measurementKey(table.id), axisLabel: p.text(table.axis, measurementKey(table.id)), axisUnit: p.text(table.axisUnit) })),
      },
      questions: result.questions.map((question: Data) => ({
        questionId: coordinate(question.id), text: p.text(question.label, coordinate(question.id)),
        variedKeys: identifier(question.key) && !resources.has(question.key) ? [question.key] : [],
      })),
      groups: result.rows.map((row, index) => {
        const reference = row.reusedFrom && sourceRow(d, row.reusedFrom.cycle, row.reusedFrom.group);
        return {
          groupId: coordinate(row.groupId), armNo: row.armNo,
          name: p.text(row.label, row.armNo ? `实验 ${row.armNo}` : `组 ${index + 1}`),
          versionId: row.version ? coordinate(row.version) : null, role: row.role,
          labels: p.labels(row.labels, resources), state: row.state,
          ...(p.text(row.method) ? { method: p.text(row.method) } : {}),
          ...(p.text(row.stateReason) ? { statusReason: p.text(row.stateReason) } : {}),
          ...(row.unpaired ? { unpairedAppend: true } : {}), ...(reference ? { reference } : {}),
          runs: row.runs.map(run => {
            const startedAt = date(run.start), endedAt = date(run.end);
            return {
              runId: coordinate(run.id), seed: run.seed, state: resultRunState(round, run),
              ...(startedAt ? { startedAt } : {}), ...(endedAt ? { endedAt } : {}),
              ...(typeof run.evidence === 'boolean' ? { evidenceEligible: run.evidence } : {}),
              metrics: values(run.metrics, definitions.keys),
              curves: definitions.tables.filter(table => Array.isArray(run.slices?.[table.id])).map(table => ({
                tableId: measurementKey(table.id), points: run.slices[table.id].flatMap((entry: Data) => {
                  const at = p.axis(entry.at);
                  return at === undefined ? [] : [{ at, values: values(entry.values, definitions.byTable.get(table.id)!) }];
                }),
              })),
            };
          }),
        };
      }),
    },
    assessment: assessment(d, round, assessmentSnapshot(result), p, definitions),
    report: original ? {
      recordedAt: date(original.at), verdict: original.verdict, summary: p.text(original.summary),
      assessmentAtReport: original.assessment ? assessment(d, round, original.assessment, p, definitions) : null,
      ...(reportLinks.length ? { links: reportLinks } : {}),
    } : null,
    adoptionDecisions: (archive?.adoptions ?? []).filter((entry: Data) => sourceRow(d, round.n, entry.sourceGroupId)).map((entry: Data) => ({
      decisionId: entry.decisionId, sequence: entry.sequence, decidedAt: date(entry.decidedAt), mode: entry.mode,
      sourceGroupId: coordinate(entry.sourceGroupId), adoptedVersionId: coordinate(entry.adoptedVersionId),
      adoptedVersionParentId: entry.adoptedVersionParentId ? coordinate(entry.adoptedVersionParentId) : null,
      previousVersionId: coordinate(entry.previousVersionId),
    })),
  };
}

export function exportExploration(d: Experiment, record: Data, policy: Publication): Data {
  const p = new Publish(policy);
  return {
    facts: {
      kind: 'exploration', explorationId: record.id, explorationNo: record.no,
      hypothesisId: record.hypothesisId ? coordinate(record.hypothesisId) : null, recordedAt: date(record.created?.at),
      evidenceClass: 'exploratory', title: p.text(record.title, `探索 ${record.no}`), change: p.text(record.change),
      ...(p.text(record.method) ? { method: p.text(record.method) } : {}),
      state: record.state, outcome: record.outcome, summary: p.text(record.summary),
      ...(record.observations?.length ? { observations: record.observations.filter((item: Data) => finite(item.value))
        .map((item: Data, i: number) => ({ label: p.text(item.label, `读数 ${i + 1}`), value: item.value, unit: p.text(item.unit) })) } : {}),
      links: p.links(record.links),
      validationRefs: (record.validationRefs ?? []).map((ref: Data) => sourceRow(d, ref.cycle, ref.groupId)).filter(Boolean),
    },
    assessment: null, report: null, adoptionDecisions: [],
  };
}

export function exportableRound(round: Data): boolean {
  return positive(round.n) && Array.isArray(round.plan?.groups) && round.plan.groups.length > 0;
}

export interface IndexEntry { revision: number; hash: string }
export interface ExportIndex {
  cycles: Record<string, IndexEntry>;
  explorations: Record<string, IndexEntry>;
  adoptionSequence: number;
}

// Hash only the outbound projection. Changes to private notes and a rotated token do not invalidate the bridge cursor.
// The same manifest CAS publishes both the content and the sequence assigned to it.
export function syncExportIndex(d: Experiment, seq: number) {
  if (!d.exportGrant) return;
  const previous: ExportIndex | undefined = d.exportIndex;
  const policy = d.exportGrant.publication;
  const cycles = new Map<string, IndexEntry>();
  let adoptionSequence = 0;
  const index = (old: IndexEntry | undefined, payload: Data): IndexEntry => {
    const hash = digest(JSON.stringify(payload));
    return old?.hash === hash ? old : { hash, revision: seq };
  };
  for (const round of d.rounds ?? []) {
    if (!exportableRound(round) || cycles.has(String(round.n))) continue;
    const payload = exportCycle(d, round, policy);
    for (const event of payload.adoptionDecisions) adoptionSequence = Math.max(adoptionSequence, event.sequence);
    cycles.set(String(round.n), index(previous?.cycles[round.n], payload));
  }
  const explorations = (d.explorations ?? []).map(entry => [entry.id, index(previous?.explorations[entry.id], exportExploration(d, entry, policy))]);
  d.exportIndex = { cycles: Object.fromEntries(cycles), explorations: Object.fromEntries(explorations), adoptionSequence } satisfies ExportIndex;
}
