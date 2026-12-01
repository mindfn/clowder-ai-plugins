import { execFile } from 'node:child_process';
import { access, mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { fingerprint } from './parameters.js';
import type { Data, Experiment, RsiHost } from './types.js';

const exec = promisify(execFile);
export async function projectCommit(project: string) {
  return exec('git', ['rev-parse', '--verify', 'HEAD'], { cwd: project }).then((r) => r.stdout.trim(), () => null);
}

// Record the actual checkout, including tracked edits, rather than trusting the
// version's declared commit or the name of a previously created worktree.
export async function projectRevision(project: string): Promise<string | null> {
  const commit = await projectCommit(project);
  if (!commit) return null;
  const { stdout } = await exec('git', ['diff', '--binary', 'HEAD', '--', '.'], { cwd: project, maxBuffer: 16 * 1024 * 1024 });
  return fingerprint({ commit, diff: stdout });
}

// Completed and interrupted cycles use their pinned revision. The original commit remains
// the version's lineage identity and the default for rounds recorded before revisions existed.
export function executionVersion(version: Data, revision: number | undefined = version.revisions?.at(-1)?.rev): Data {
  const entry = version.revisions?.find((item: Data) => item.rev === revision);
  return entry ? { ...version, commit: entry.commit, executionRev: entry.rev }
    : version.executionBaseCommit ? { ...version, commit: version.executionBaseCommit } : version;
}

export function inheritExecutionRevision(derivedVersion: Data, revision?: number) {
  if (!derivedVersion.revisions?.length) return;
  const executed = executionVersion(derivedVersion, revision);
  if (executed.executionRev) derivedVersion.executionBaseCommit = executed.commit;
  delete derivedVersion.revisions;
}

export function rememberWorktree(version: Data, executed: Data, cwd: string) {
  const where = executed.executionRev ? version.revisions?.find((item: Data) => item.rev === executed.executionRev) : version;
  if (where && executed.commit) where.worktree = cwd;
}

export function versionWorktrees(d: Experiment): string[] {
  return [...new Set<string>(d.versions.flatMap((v: Data) => [v.worktree, ...(v.revisions || []).map((r: Data) => r.worktree)].filter(Boolean)))];
}

// Worktree changes of one repository run one at a time. Lanes that need the same checkout wait for the
// first to create it, and git never receives two worktree commands for one repository at once.
const worktreeQueues = new Map<string, Promise<void>>();
function inRepository<T>(project: string, task: () => Promise<T>): Promise<T> {
  const result = (worktreeQueues.get(project) ?? Promise.resolve()).then(task);
  const settled = result.then(() => undefined, () => undefined);
  worktreeQueues.set(project, settled);
  void settled.then(() => { if (worktreeQueues.get(project) === settled) worktreeQueues.delete(project); });
  return result;
}
const present = (path: string) => access(path).then(() => true, () => false);

export async function versionDirectory(host: RsiHost, key: string, d: Experiment, version: Data) {
  if (!version.commit) return { cwd: d.objective.projectPath, commit: await projectCommit(d.objective.projectPath) };
  const commit = (await exec('git', ['rev-parse', '--verify', `${version.commit}^{commit}`], { cwd: d.objective.projectPath })).stdout.trim();
  const cwd = join(host.dataPath, 'worktrees', Buffer.from(key).toString('base64url'), d.objective.id, `${version.id}-${commit}`);
  await inRepository(d.objective.projectPath, async () => {
    if (await present(cwd)) return;
    await mkdir(dirname(cwd), { recursive: true });
    await exec('git', ['worktree', 'add', '--detach', cwd, commit], { cwd: d.objective.projectPath });
  });
  return { cwd, commit };
}

export async function removeVersionWorktrees(d: Experiment) {
  await inRepository(d.objective.projectPath, async () => {
    for (const cwd of versionWorktrees(d))
      if (await present(cwd)) await exec('git', ['worktree', 'remove', '--force', cwd], { cwd: d.objective.projectPath });
  });
}
