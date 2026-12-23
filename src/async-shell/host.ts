import { stateRoot, taskDirectory } from './task-path.ts';
import { samePath } from '../fs-path.ts';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { sliceUtf8Head } from '../text-output.ts';
import { AsyncShellError } from './errors.ts';
import { ShellNotifications } from './notifications.ts';
import { validateAsyncShellFrame, type ShellResult, type ShellStatus } from './protocol.ts';
import { runJobCommand } from './job-command.ts';
import type { NativeCancelStatus } from './cancel.ts';
import type { ShellJobRecord } from './recovery.ts';

interface TerminalJob {
  readonly finishedAt: number;
  readonly status: Exclude<ShellStatus, 'running'>;
  readonly exitCode: number | null;
  readonly truncated: boolean;
}

export interface BackgroundShellJob {
  readonly jobId: string;
  readonly agentId: string;
  readonly pty: boolean;
  readonly shell: string | null;
  readonly cwd: string | null;
  readonly command: string | null;
  readonly commandTruncated: boolean;
  readonly pid: number;
  readonly startedAt: number;
  readonly logPath: string;
}

export type ShellJobObservation =
  | ({ readonly phase: 'backgrounded' } & BackgroundShellJob)
  | ({ readonly phase: 'finished' } & BackgroundShellJob & TerminalJob);

interface OwnedTask {
  readonly directory: string;
  readonly startedAt: number;
  readonly pty: boolean;
  readonly job: BackgroundShellJob;
  observed: boolean;
  terminal?: TerminalJob;
  status: 'running' | 'internal_error';
  stopping?: { cancelled?: ShellResult };
  inputTail?: Promise<void>;
}

export type JobInput = { readonly text: string; readonly enter: boolean } | { readonly key: string };

interface Owner {
  readonly token: string;
  readonly tasks: Map<string, OwnedTask>;
  // A synchronous Job may leave tasks before the Actor's tool batch ends.
  readonly notifications: Map<string, ShellNotifications>;
  readonly launches: Map<string, {
    pty: boolean;
    metadata: Pick<BackgroundShellJob, 'shell' | 'cwd' | 'command' | 'commandTruncated'>;
    entryId?: string | undefined;
    registered: (task: OwnedTask) => void;
  }>;
  retiring: boolean;
  release: Promise<void> | null;
}

export interface AsyncShellHostOptions {
  /**
   * The root's single external address. Shell callbacks reach it and name their
   * owning Actor in the frame; there is no per-Actor endpoint.
   */
  mainAddress(): string;
  accepting(): boolean;
  /**
   * Hand one terminal result to the Actor. `false` reports that delivery was
   * accepted but its durable ownership stays with the caller: the Root settles
   * Main's evidence from persisted history, so this host must not drop the
   * ledger entry for that callback.
   */
  deliver(actorId: string, result: ShellResult): Promise<void | false>;
  notifications?: {
    state(actorId: string): 'idle' | 'busy' | 'closed';
    queued(actorId: string, idle: boolean): void;
  };
  wake(actorId: string): void;
  /**
   * Release one task's native backend and report the terminal state the release
   * proved. A native cancel may find a task that already completed, failed or
   * timed out, so the reported status is the Job's real outcome; only a
   * rejected release leaves the outcome unproven.
   */
  cancel(directory: string, root: string): Promise<NativeCancelStatus>;
  /**
   * Best-effort durable evidence of this root's Jobs. `record` admits one Job,
   * `settle` drops it once its terminal result reached the Actor. Failure or
   * absence never changes ownership, delivery or cleanup.
   */
  record?(job: ShellJobRecord): void;
  settle?(job: Pick<ShellJobRecord, 'id' | 'agentId'>): void;
}

/** One root owns execution leases; a shell result never impersonates an Agent. */
export class AsyncShellHost {
  readonly #options: AsyncShellHostOptions;
  readonly #owners = new Map<string, Owner>();
  readonly #observers = new Set<(event: ShellJobObservation) => void>();
  readonly #root = stateRoot();
  #closed = false;

  constructor(options: AsyncShellHostOptions) { this.#options = options; }

  observe(agentId: string | undefined, listener: (event: ShellJobObservation) => void) {
    const jobs: BackgroundShellJob[] = [];
    for (const [id, owner] of this.#owners) {
      if (agentId !== undefined && agentId !== id) continue;
      for (const task of owner.tasks.values()) if (task.observed && task.terminal === undefined) jobs.push({ ...task.job });
    }
    const forward = (event: ShellJobObservation) => {
      if (agentId === undefined || agentId === event.agentId) listener(event);
    };
    this.#observers.add(forward);
    return { jobs, unsubscribe: () => { this.#observers.delete(forward); } };
  }

  #emit(event: ShellJobObservation): void {
    for (const observer of this.#observers) {
      try { observer({ ...event }); } catch { /* Observers cannot affect task ownership or result delivery. */ }
    }
  }

  #background(task: OwnedTask): void {
    if (task.observed) return;
    task.observed = true;
    this.#emit({ phase: 'backgrounded', ...task.job });
    if (task.terminal !== undefined) this.#emit({ phase: 'finished', ...task.job, ...task.terminal });
  }

  #finish(task: OwnedTask, result: Pick<ShellResult, 'status' | 'exitCode' | 'truncated'>): void {
    if (task.terminal !== undefined || result.status === 'running') return;
    if (result.status !== 'completed' && result.status !== 'failed') {
      this.#owners.get(task.job.agentId)?.notifications.delete(task.job.jobId);
    }
    const terminal = { finishedAt: Date.now(), status: result.status, exitCode: result.exitCode, truncated: result.truncated };
    task.terminal = terminal;
    if (task.observed) this.#emit({ phase: 'finished', ...task.job, ...terminal });
  }

  #record(task: OwnedTask, entryId: string | undefined): void {
    try { this.#options.record?.({ id: task.job.jobId, agentId: task.job.agentId, startedAt: task.job.startedAt,
      ...(entryId === undefined ? {} : { entryId }) }); }
    catch { /* Evidence cannot affect ownership or delivery. */ }
  }

  #settle(id: string, agentId: string, status: ShellStatus): void {
    // A running result is not terminal, and an internal error remains a fence
    // whose cleanup is unproven: both keep their resume evidence.
    if (status === 'running' || status === 'internal_error') return;
    try { this.#options.settle?.({ id, agentId }); }
    catch { /* Evidence cannot affect ownership or delivery. */ }
  }

  /**
   * Release one owner entry after its terminal outcome reached the Actor or
   * after the native backend proved cleanup. Only an internal error keeps the
   * entry: its resource lease has no confirmed release yet.
   */
  #releaseTask(actorId: string, task: OwnedTask): void {
    const tasks = this.#owners.get(actorId)?.tasks;
    if (tasks?.get(task.job.jobId) !== task) return;
    tasks.delete(task.job.jobId);
    this.#options.wake(actorId);
  }

  environment(actorId: string): NodeJS.ProcessEnv {
    if (this.#closed || !this.#options.accepting()) throw new Error('The async shell host is retiring.');
    let owner = this.#owners.get(actorId);
    if (owner === undefined) {
      owner = { token: randomBytes(24).toString('hex'), tasks: new Map(), notifications: new Map(), launches: new Map(), retiring: false, release: null };
      this.#owners.set(actorId, owner);
    }
    if (owner.retiring) throw new Error('The previous async shell execution is still retiring.');
    return {
      PI_AGENT_ID: actorId,
      PI_AGENT_SOCKET: this.#options.mainAddress(),
      PI_ASYNC_SHELL_TOKEN: owner.token,
      PI_ASYNC_SHELL_ROOT: this.#root,
    };
  }

  hasPending(actorId: string): boolean {
    for (const task of this.#owners.get(actorId)?.tasks.values() ?? []) {
      if (task.status === 'running') return true;
    }
    return false;
  }

  /** Correlate registration with the admitted launch without exposing its lease. */
  async start(actorId: string, pty: boolean, args: readonly string[], cwd: string, env: NodeJS.ProcessEnv, signal?: AbortSignal, onRegister?: (directory: string) => void,
    display?: { readonly shell: string; readonly command: string; readonly entryId?: string | undefined }): Promise<ShellResult> {
    signal?.throwIfAborted();
    const owner = this.#owners.get(actorId);
    if (this.#closed || !this.#options.accepting() || !owner || owner.retiring || owner.token !== env.PI_ASYNC_SHELL_TOKEN) {
      throw new AsyncShellError('execution_rejected', 'The approved Job execution lease is no longer active.');
    }
    const callId = randomBytes(24).toString('hex');
    let registered: OwnedTask | undefined;
    let cancellation: Promise<NativeCancelStatus> | undefined;
    const abort = (): void => {
      if (registered === undefined || cancellation !== undefined || owner.retiring) return;
      // The native startup gate prevents cancellation from releasing an
      // unbound task that the create process could still start afterwards.
      cancellation = this.#options.cancel(registered.directory, this.#root);
      void cancellation.catch(() => {});
    };
    // Encode at most a preview's worth of characters, plus room for a surrogate pair.
    const command = display === undefined ? null : sliceUtf8Head(display.command.slice(0, 4098), 4096);
    owner.launches.set(callId, { pty, metadata: { shell: display?.shell ?? null, cwd, command,
      commandTruncated: display !== undefined && command !== display.command }, entryId: display?.entryId, registered: task => {
      registered = task;
      if (signal?.aborted) queueMicrotask(abort);
      else onRegister?.(task.directory);
    } });
    signal?.addEventListener('abort', abort, { once: true });
    let result: ShellResult;
    try {
      result = await runJobCommand(['create', ...args], { cwd, env: { ...env, PI_ASYNC_SHELL_CALL_ID: callId } });
    } finally {
      signal?.removeEventListener('abort', abort);
      owner.launches.delete(callId);
      await cancellation;
      // A confirmed foreground abort returns through the tool's own result.
      // Retirement still owns the notice if it began while cancellation waited.
      if (cancellation !== undefined && registered !== undefined && !owner.retiring && !this.#closed) {
        this.#settle(registered.job.jobId, registered.job.agentId, 'cancelled');
      }
      signal?.throwIfAborted();
    }
    if (result.status === 'running' && registered !== undefined && registered.job.jobId === result.id &&
      !this.#closed && !owner.retiring && this.#owners.get(actorId) === owner && this.#options.accepting()) this.#background(registered);
    if (result.status !== 'running' && registered !== undefined && registered.job.jobId === result.id &&
      owner.tasks.get(result.id) === registered) {
      // A synchronous terminal result is the Actor's delivery, so no completion
      // callback is needed to release the lease. An internal error still keeps
      // its fence while its wait ends, exactly like a reported one.
      this.#finish(registered, result);
      if (result.status === 'internal_error') registered.status = 'internal_error';
      else this.#releaseTask(actorId, registered);
    }
    this.#settle(registered?.job.jobId ?? result.id, registered?.job.agentId ?? actorId, result.status);
    return result;
  }

  #requireTask(actorId: string, id: string): OwnedTask {
    const owner = this.#owners.get(actorId);
    const task = owner?.tasks.get(id);
    if (!this.#closed && this.#options.accepting() && owner && !owner.retiring && task) return task;
    throw new AsyncShellError('execution_rejected', 'This execution does not own that Job.');
  }

  async stop(actorId: string, id: string, cwd: string): Promise<ShellResult> {
    const task = this.#requireTask(actorId, id);
    if (task.stopping) throw new AsyncShellError('execution_rejected', 'The Job is already stopping.');
    const stop: NonNullable<OwnedTask['stopping']> = {};
    task.stopping = stop;
    let reportedCancellation = false;
    let outcome: ShellResult | undefined;
    try {
      const result = await runJobCommand(['cancel', id], { cwd, env: { ...process.env, PI_ASYNC_SHELL_ROOT: this.#root } });
      reportedCancellation = result.status === 'cancelled';
      // A cancellation callback that arrived while stopping is the same result;
      // receive() kept it instead of delivering a second notification.
      outcome = stop.cancelled ?? result;
      this.#finish(task, outcome);
      this.#settle(task.job.jobId, task.job.agentId, outcome.status);
      return reportedCancellation ? outcome : result;
    } finally {
      delete task.stopping;
      // The captured completion is the Job's real outcome, so report it even
      // when the native release itself stays unconfirmed.
      if (stop.cancelled !== undefined) this.#finish(task, stop.cancelled);
      try {
        if (!reportedCancellation && stop.cancelled !== undefined && !this.#closed && this.#options.accepting() && !this.#owners.get(actorId)?.retiring) {
          await this.#options.deliver(actorId, stop.cancelled);
        }
      } finally {
        // A resolved native cancel proved cleanup, so the owner entry is no
        // longer needed even when no completion callback ever arrived. Only an
        // internal-error outcome or an unconfirmed (running) state keeps it.
        if (outcome !== undefined && outcome.status !== 'running' && outcome.status !== 'internal_error') {
          this.#releaseTask(actorId, task);
        }
      }
    }
  }

  async input(actorId: string, id: string, input: JobInput, cwd: string, signal: AbortSignal | undefined, approve: () => Promise<void>): Promise<void> {
    const task = this.#requireTask(actorId, id);
    const assertWritable = (): void => {
      signal?.throwIfAborted();
      if (this.#requireTask(actorId, id) !== task || !task.pty || task.status !== 'running' || task.terminal || task.stopping) {
        throw new AsyncShellError('execution_rejected', 'The Job is not accepting terminal input.');
      }
    };
    assertWritable();
    await approve();
    assertWritable();
    // Native load, paste and Enter are separate; serialize the entire input.
    const pending = (task.inputTail ?? Promise.resolve()).then(async () => {
      assertWritable();
      const env = { ...process.env, PI_ASYNC_SHELL_ROOT: this.#root };
      if ('key' in input) await runJobCommand(['key', id, input.key], { cwd, env });
      else await runJobCommand(['send', id, ...(input.enter ? ['--enter'] : [])], { cwd, env, input: input.text });
    });
    const tail = pending.then(() => {}, () => {});
    task.inputTail = tail;
    try { await pending; }
    finally { if (task.inputTail === tail) delete task.inputTail; }
  }

  /** Running tasks of one Actor, for the live status projection. */
  pending(actorId: string): { readonly since: number; readonly tasks: number } | null {
    let since: number | null = null;
    let tasks = 0;
    for (const task of this.#owners.get(actorId)?.tasks.values() ?? []) {
      if (task.status !== 'running') continue;
      tasks += 1;
      if (since === null || task.startedAt < since) since = task.startedAt;
    }
    return since === null ? null : { since, tasks };
  }

  /** Detach before SDK handoff, even when its outcome will be unknown. */
  takeNotifications(actorId: string, id?: string): { id: string; content: string }[] {
    const owner = this.#owners.get(actorId);
    if (!owner || owner.retiring || this.#closed || !owner.notifications.size || !this.#options.accepting()) return [];
    const batches = [];
    for (const job of id === undefined ? owner.notifications.keys() : [id]) {
      const queue = owner.notifications.get(job);
      if (!queue) continue;
      owner.notifications.delete(job);
      batches.push({ id: job, content: queue.render(job) });
    }
    return batches;
  }

  async receive(actorId: string, input: unknown): Promise<void> {
    const frame = validateAsyncShellFrame(input);
    // Routing already selected the owner; a frame naming another Actor was
    // mis-routed and is refused instead of being applied to the wrong lease.
    if (frame.agentId !== actorId) throw new AsyncShellError('execution_rejected', 'The async shell frame names another Agent.');
    const owner = this.#owners.get(actorId);
    function refuse(message: string): never {
      throw new AsyncShellError(frame.operation === 'register' ? 'registration_rejected' : 'execution_rejected', message);
    }
    if (owner === undefined || frame.token !== owner.token) {
      refuse('The async shell execution no longer owns this Agent context.');
    }
    if (this.#closed || owner.retiring) {
      // The original lease still owns cancellation. A completion that arrives
      // now is still the Job's real outcome: record it so retirement cannot
      // rewrite a natural completion as a synthetic cancellation, but never
      // deliver into a retiring context or a revived Actor.
      if (frame.operation === 'complete') {
        const task = owner.tasks.get(frame.id);
        if (task !== undefined) {
          this.#finish(task, frame.result);
          return;
        }
      }
      refuse('The async shell execution no longer owns this Agent context.');
    }
    if (frame.operation === 'register') {
      if (!this.#options.accepting()) refuse('The async shell host is retiring.');
      if (!samePath(frame.directory, taskDirectory(frame.id, this.#root))) refuse('The async shell task directory does not match its ID.');
      if (owner.tasks.has(frame.id)) refuse(`Async shell task ${frame.id} is already registered.`);
      const launch = frame.callId === undefined ? undefined : owner.launches.get(frame.callId);
      if (frame.callId !== undefined && launch === undefined) refuse('The Job launch no longer owns this registration.');
      const pty = launch?.pty ?? frame.pty;
      const task: OwnedTask = { directory: frame.directory, status: 'running', startedAt: performance.now(), pty, observed: false,
        job: { jobId: frame.id, agentId: actorId, pid: frame.pid, pty, startedAt: Date.now(), logPath: join(frame.directory, 'output.log'),
          ...(launch?.metadata ?? { shell: null, cwd: null, command: null, commandTruncated: false }) } };
      owner.tasks.set(frame.id, task);
      this.#record(task, launch?.entryId);
      if (launch !== undefined) launch.registered(task);
      else this.#background(task);
      return;
    }
    const task = owner.tasks.get(frame.id);
    if (frame.operation === 'notify') {
      const port = this.#options.notifications;
      if (!task || task.terminal || task.stopping || !port || !this.#options.accepting()) {
        refuse('The Job is not accepting notifications.');
      }
      const state = port.state(actorId);
      if (state === 'closed') refuse('The Agent no longer accepts notifications.');
      if (frame.ifIdle && state !== 'idle') return;
      const queue = owner.notifications.get(frame.id) ?? new ShellNotifications();
      queue.add(frame, Date.now());
      owner.notifications.set(frame.id, queue);
      port.queued(actorId, state === 'idle');
      return;
    }
    if (task === undefined) {
      // A completion without a notification carries a result the caller already
      // received synchronously, so its owner entry may be released before the
      // frame arrives; acknowledge it as settled. A notified completion never
      // outlives its lease.
      if (!frame.notify) return;
      throw new Error(`Unknown async shell task ${frame.id}.`);
    }
    if (frame.notify && frame.result.status === 'cancelled' && task.stopping) {
      owner.notifications.delete(frame.id);
      task.stopping.cancelled = frame.result;
      return;
    }
    // Seal admission before delivery can wait on compaction. Keep the task
    // owned until the result has been queued so a waiting child cannot exit.
    this.#finish(task, frame.result);
    try {
      // Queue the result before releasing the wait: the runner must observe
      // either an outstanding task or its completion entry, with no gap.
      if (frame.notify && this.#options.accepting()) {
        const handedOff = await this.#options.deliver(actorId, frame.result);
        // Only a queued result reaches the Actor; a failed delivery keeps the
        // evidence for resume. A callback that keeps settling rights does not.
        if (handedOff !== false) this.#settle(task.job.jobId, task.job.agentId, frame.result.status);
      }
    } finally {
      // An internal error ends the wait, but does not certify cleanup. The
      // existing owner release still holds and cancels that resource lease.
      if (frame.result.status === 'internal_error') task.status = 'internal_error';
      else owner.tasks.delete(frame.id);
      this.#options.wake(actorId);
    }
  }

  async release(actorId: string): Promise<void> {
    const owner = this.#owners.get(actorId);
    if (owner === undefined) return;
    if (owner.release !== null) return owner.release;
    // Revoke first and keep the resource lease until cancellation finishes.
    owner.retiring = true;
    owner.notifications.clear();
    owner.release = (async () => {
      const tasks = [...owner.tasks.values()];
      const settled = await Promise.allSettled(tasks.map(async task => {
        // Only the native release proves a terminal state; a rejected one
        // keeps the internal-error fence instead of reporting a cancellation.
        let outcome: NativeCancelStatus = { status: 'internal_error', exitCode: null, truncated: false };
        try { outcome = await this.#options.cancel(task.directory, this.#root); }
        finally { this.#finish(task, outcome); }
      }));
      this.#options.wake(actorId);
      const failures = settled.filter((result): result is PromiseRejectedResult => result.status === 'rejected');
      if (failures.length > 0) throw new AggregateError(failures.map(result => result.reason), 'Async shell tasks did not all stop.');
      this.#owners.delete(actorId);
    })();
    return owner.release;
  }

  async close(): Promise<void> {
    this.#closed = true;
    this.#observers.clear();
    const settled = await Promise.allSettled([...this.#owners.keys()].map(actor => this.release(actor)));
    const failures = settled.filter((result): result is PromiseRejectedResult => result.status === 'rejected');
    if (failures.length > 0) throw new AggregateError(failures.map(result => result.reason), 'The async shell host did not retire all tasks.');
  }
}
