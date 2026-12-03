/**
 * Durable resume evidence for managed Jobs.
 *
 * A root's host owns only the live tasks of one process. The native task
 * directory keeps the lifecycle after that process exits (`state.json`
 * carries the terminal status, and `closed` is written last, only when the
 * release path proved cleanup). What the disk cannot carry is whether the
 * Actor ever received a terminal result, so the ledger records exactly that
 * gap: one entry per admitted Job, dropped once its result reached the Actor.
 *
 * Recovery reads native task files and updates only the session ledger. An
 * unconfirmed Job keeps its native ownership fence.
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';

import { isTaskId } from './task-id.ts';
import { stateRoot, taskDirectory } from './task-path.ts';
import type { ShellStatus } from './protocol.ts';

/** One admitted Job whose terminal result has not reached its Actor yet. */
export interface ShellJobRecord {
  readonly id: string;
  readonly agentId: string;
  readonly startedAt: number;
  readonly entryId?: string;
}

export type RecoveredShellStatus = Exclude<ShellStatus, 'running'> | 'unconfirmed';

export interface RecoveredShellJob {
  readonly id: string;
  readonly status: RecoveredShellStatus;
  readonly entryId?: string;
}

/** The Actor whose evidence a resumed root reports; one Main per session file. */
const DEFAULT_AGENT_ID = 'main';

function jobRecord(value: unknown): ShellJobRecord | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const { id, agentId, startedAt, entryId } = value as Record<string, unknown>;
  if (typeof id !== 'string' || !isTaskId(id)) return null;
  if (typeof agentId !== 'string' || agentId === '') return null;
  if (typeof startedAt !== 'number' || !Number.isFinite(startedAt)) return null;
  return { id, agentId, startedAt, ...(typeof entryId === 'string' ? { entryId } : {}) };
}

/**
 * Outstanding-Job evidence for one root session.
 *
 * The file is a snapshot rewritten atomically on each change. Entries are
 * only those whose result has not reached the Actor, so its size follows the
 * session's real unresolved launches; acknowledged IDs are settled away.
 * Writes are best effort: losing evidence can only suppress a resume notice,
 * never change execution ownership or delivery. Jobs of other Actors are
 * ignored, so a child never holds or consumes Main's evidence.
 */
export class ShellJobLedger {
  readonly #file: string;
  readonly #agentId: string;
  #jobs: ShellJobRecord[] | null = null;

  constructor(options: { readonly file: string; readonly agentId?: string }) {
    this.#file = options.file;
    this.#agentId = options.agentId ?? DEFAULT_AGENT_ID;
  }

  /** Track one admitted Job; the most recent record for an ID wins. */
  record(job: ShellJobRecord): void {
    if (job.agentId !== this.#agentId || !isTaskId(job.id)) return;
    this.#update(() => {
      this.#jobs = [...this.#load().filter(entry => entry.id !== job.id),
        job];
    });
  }

  /** Drop Jobs whose result reached the Actor, or whose rows a receipt already carries. */
  settle(jobs: { readonly id: string; readonly agentId: string } | readonly { readonly id: string; readonly agentId: string }[]): void {
    const settled = (Array.isArray(jobs) ? jobs : [jobs]) as readonly { readonly id: string; readonly agentId: string }[];
    const ids = new Set(settled.filter(job => job.agentId === this.#agentId).map(job => job.id));
    if (ids.size === 0) return;
    this.#update(() => { this.#jobs = this.#load().filter(entry => !ids.has(entry.id)); });
  }

  pending(): readonly ShellJobRecord[] {
    return this.#load();
  }

  #update(change: () => void): void {
    try {
      change();
      this.#flush();
    } catch {
      // Evidence is observational; a failed write must not affect the Job.
    }
  }

  #load(): ShellJobRecord[] {
    if (this.#jobs !== null) return [...this.#jobs];
    const snapshot = (() => {
      try { return JSON.parse(readFileSync(this.#file, 'utf8')) as unknown; }
      catch { return null; }
    })();
    const jobs: ShellJobRecord[] = [];
    if (typeof snapshot === 'object' && snapshot !== null && !Array.isArray(snapshot)) {
      const entries = (snapshot as Record<string, unknown>)['jobs'];
      const seen = new Set<string>();
      for (const candidate of Array.isArray(entries) ? entries : []) {
        const job = jobRecord(candidate);
        if (job === null || job.agentId !== this.#agentId || seen.has(job.id)) continue;
        seen.add(job.id);
        jobs.push(job);
      }
    }
    this.#jobs = jobs;
    return [...jobs];
  }

  #flush(): void {
    mkdirSync(path.dirname(this.#file), { recursive: true });
    const temporary = `${this.#file}.${process.pid}.tmp`;
    writeFileSync(temporary, JSON.stringify({ jobs: this.#jobs ?? [] }), { mode: 0o600 });
    renameSync(temporary, this.#file);
  }
}

/** Session-scoped ledger path; the session ID is hashed to stay a safe filename. */
export function shellLedgerPath(agentDir: string, sessionId: string): string {
  return path.join(agentDir, 'async-shell', `${createHash('sha256').update(sessionId).digest('hex').slice(0, 32)}.json`);
}

/** One terminal status only when the native task proves it, else `unconfirmed`. */
async function recoveredStatus(id: string, root: string): Promise<RecoveredShellStatus | null> {
  const directory = taskDirectory(id, root);
  let state: unknown;
  try { state = JSON.parse(await readFile(path.join(directory, 'state.json'), 'utf8')); }
  catch { return 'unconfirmed'; }
  if (typeof state !== 'object' || state === null || Array.isArray(state)) return 'unconfirmed';
  const { status, finalizedAt } = state as Record<string, unknown>;
  if (typeof finalizedAt !== 'number' || !Number.isFinite(finalizedAt)) return 'unconfirmed';
  // A later cleanup may write `closed` without changing the original command result.
  if (!existsSync(path.join(directory, 'closed'))) return 'unconfirmed';
  switch (status) {
    case 'internal_error':
      return null;
    case 'completed':
    case 'failed':
    case 'timed_out':
    case 'cancelled':
      return status;
    default:
      return 'unconfirmed';
  }
}

/**
 * Read the resume evidence of one session's ledger.
 *
 * Only Jobs whose terminal result never reached the Actor are reported. A
 * clean shutdown cancels its outstanding Jobs and reports `cancelled`; a run
 * that ended without a shutdown leaves no terminal native state and reports
 * `unconfirmed`. A later release can close an internal error without changing
 * the original result. Recovery settles that row once cleanup is proven.
 */
export async function recoverShellJobs(options: {
  readonly ledger: ShellJobLedger;
  readonly root?: string;
}): Promise<readonly RecoveredShellJob[]> {
  const root = options.root ?? stateRoot();
  const jobs = await Promise.all(options.ledger.pending().map(async job => ({ ...job, status: await recoveredStatus(job.id, root) })));
  options.ledger.settle(jobs.filter(job => job.status === null));
  return jobs.flatMap(({ id, entryId, status }) => status === null ? [] : [{ id, status,
    ...(entryId === undefined ? {} : { entryId }) }]);
}
