import { execFile } from 'node:child_process';
import { piJobExecutable } from './executable.ts';
import { MAX_FOREGROUND_RESULT_BYTES, validateShellResult, type ShellResult } from './protocol.ts';

/**
 * Stdout carries one JSON result bounded by `protocol.ts`: at most
 * `MAX_FOREGROUND_RESULT_BYTES` of decoded output plus a 4096-character log
 * path and a 4096-character internal-error message. JSON escaping can expand a
 * single byte to six ASCII characters (`\u00XX`), so the transport buffer must
 * follow the encoded size; sizing it to the decoded cap would refuse a valid
 * maximal result.
 */
const MAX_RESULT_STDOUT_BYTES = 6 * (MAX_FOREGROUND_RESULT_BYTES + 2 * 4096) + 4096;

/**
 * One upper bound for every native command that may finalize a task, i.e. the
 * cancel release and the input controls that wait on it.
 *
 * Go owns the cleanup contract in `go/internal/asyncshell/release.go` and
 * `tmux.go`: a single `releaseTaskBackend` verifies persisted ownership, stops
 * the task's own pane process group before draining, probes the backend
 * tri-state, kills only after verification, and confirms stop with a bounded
 * post-kill probe. Its cancel budget is `CancelBudgetMs = 45_000` (conservative
 * static worst case ~44s on POSIX and ~42s on Windows, with cancel-scoped
 * controls at 5s); the POSIX PTY release alone allows 22s because cleanup now
 * proves the runner-led pane group is gone before it records the fact: a
 * stopped runner gives its command group a 1s grace and confirms the group
 * SIGKILL within 2s, so a tree that ignores TERM and HUP (and would have
 * outlived a bare server SIGHUP) costs about 1.3s instead of escaping. There is
 * no retry or supervisor, and an unknown outcome returns nonzero and never
 * writes `closed`.
 *
 * This TS timeout adds a fixed 5s process/exit margin over that native budget,
 * which leaves about 6s above the POSIX static worst case for process start and
 * exit. It is a timeout, never a retry, watchdog or second authority.
 */
export const NATIVE_CANCEL_TIMEOUT_MS = 50_000;

/** A single submission to the native backend; a missing reply is never replayed. */
export function runJobCommand(
  args: readonly string[],
  options: { readonly cwd: string; readonly env: NodeJS.ProcessEnv; readonly input?: string },
): Promise<ShellResult> {
  return new Promise((resolve, reject) => {
    const child = execFile(piJobExecutable(), ['__host', ...args], {
      cwd: options.cwd, env: options.env, encoding: 'utf8', windowsHide: true, maxBuffer: MAX_RESULT_STDOUT_BYTES,
      ...(args[0] === 'create' ? {} : { timeout: NATIVE_CANCEL_TIMEOUT_MS }),
    }, (error, stdout, stderr) => {
      if (error !== null) {
        const detail = stderr.trim() || error.message;
        reject(new Error(error.killed ? `${detail} (operation outcome unknown)` : detail, { cause: error }));
        return;
      }
      try {
        const result = validateShellResult(JSON.parse(stdout), args[0] === 'create' ? MAX_FOREGROUND_RESULT_BYTES : undefined);
        if (args[0] !== 'create' && result.id !== args[1]) throw new Error('Job ID mismatch.');
        resolve(result);
      }
      catch (cause) { reject(new Error('Invalid job backend response; operation outcome is unknown.', { cause })); }
    });
    // A backend refusal can close stdin before the input is flushed. The exit
    // callback still owns the command outcome.
    child.stdin?.on('error', () => {});
    child.stdin?.end(options.input);
  });
}
