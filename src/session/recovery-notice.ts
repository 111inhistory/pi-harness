import type { SessionEntry } from '@earendil-works/pi-coding-agent';
import type { RecoveredShellJob } from '../async-shell/recovery.ts';
import { promptString } from '../prompt-text.ts';
import type { JobView } from '../subagent/runtime.ts';
import { EVENTS } from '../subagent/storage.ts';

export const RETIRED_JOBS_RECORD = 'harness-retired-jobs';
export const RECOVERY_NOTICE = 'harness-recovery-notice';

type StoppedChild = Pick<JobView, 'jobId' | 'address'> & { readonly interrupted: boolean };

const text = (key: string) => promptString('subagent-tools.json', 'recovery', key);

function object(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null ? value as Record<string, unknown> : undefined;
}

function ids(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((id): id is string => typeof id === 'string') : [];
}

/** Use the recorded launch entry to keep Shell notices on branches that contain the launch. */
export function branchShellOutcomes(branch: readonly SessionEntry[], jobs: readonly RecoveredShellJob[], allowUnanchored: boolean) {
  if (jobs.length === 0) return jobs;
  const visible = new Set(branch.map(entry => entry.id));
  return jobs.filter(job => job.entryId === undefined ? allowUnanchored : visible.has(job.entryId));
}

// Capture only terminal jobs from the owning session and current branch. A fork
// can copy the whole conversation, including both the source marker and notice.
export function recoverStoppedChildren(branch: readonly SessionEntry[], sessionId: string, jobs: readonly JobView[]) {
  const owned = new Set<string>();
  const retiring = new Set<string>();
  for (const entry of branch) {
    if (entry.type !== 'custom') continue;
    const data = object(entry.data);
    if (data?.sessionId !== sessionId) continue;
    if (entry.customType === EVENTS.job && typeof data.jobId === 'string') owned.add(data.jobId);
    if (entry.customType === RETIRED_JOBS_RECORD) for (const id of ids(data.jobIds)) retiring.add(id);
  }
  const byParent = new Map<string | null, StoppedChild[]>();
  for (const { jobId, address, parentAgentId, error, status } of jobs) {
    const interrupted = error?.code === 'job_interrupted' && (owned.has(jobId) || retiring.has(jobId));
    if (!interrupted && !(status === 'cancelled' && retiring.has(jobId))) continue;
    const child = { jobId, address, interrupted };
    const siblings = byParent.get(parentAgentId);
    if (siblings === undefined) byParent.set(parentAgentId, [child]);
    else siblings.push(child);
  }
  return byParent;
}

export function recoveryReceipts(entries: readonly SessionEntry[], sessionId: string, parent: string | null) {
  const seenChildren = new Set<string>();
  const seenShell = new Set<string>();
  for (const entry of entries) {
    if (entry.type !== 'custom_message' || entry.customType !== RECOVERY_NOTICE) continue;
    const data = object(entry.details);
    if (data?.sessionId !== sessionId || data.parent !== parent) continue;
    for (const id of ids(data.childJobs)) seenChildren.add(id);
    for (const id of ids(data.shellJobs)) seenShell.add(id);
  }
  return { seenChildren, seenShell };
}

export function recoveryNotice(branch: readonly SessionEntry[], sessionId: string, parent: string | null,
  children: readonly StoppedChild[], shell: readonly RecoveredShellJob[] = []) {
  if (children.length === 0 && shell.length === 0) return undefined;
  const { seenChildren, seenShell } = recoveryReceipts(branch, sessionId, parent);
  const stopped = children.filter(job => !seenChildren.has(job.jobId));
  const shellJobs = shell.filter(job => !seenShell.has(job.id));
  if (stopped.length === 0 && shellJobs.length === 0) return undefined;
  const lines = [text('heading')];
  if (shellJobs.length !== 0) {
    lines.push(text('shell'));
    for (const job of shellJobs) lines.push(`- ${job.id}: ${job.status}`);
  }
  if (stopped.length !== 0) {
    lines.push(text('children'));
    const latestByAddress = new Map(stopped.map(child => [child.address, child]));
    for (const child of latestByAddress.values()) lines.push(`- ${child.address}: ${text(child.interrupted ? 'interrupted' : 'cancelled')}`);
    lines.push(text('wake'));
  }
  return { customType: RECOVERY_NOTICE, content: lines.join('\n'), display: true,
    details: { sessionId, parent, childJobs: stopped.map(job => job.jobId), shellJobs: shellJobs.map(job => job.id) } };
}
