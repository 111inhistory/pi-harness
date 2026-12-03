/**
 * Cancel one registered task through the native CLI. The host owns retirement;
 * the CLI owns the on-disk cancel protocol and server shutdown.
 */
import { existsSync } from "node:fs";
import path from "node:path";

import { runJobCommand } from "./job-command.ts";
import type { ShellResult, ShellStatus } from "./protocol.ts";

/**
 * The terminal state one successful release proves for a task.
 *
 * Native writes the task's own terminal state before it writes `closed`, so a
 * historical `internal_error` that a later release cleans up still reports
 * `internal_error`: retirement must show that outcome instead of inventing a
 * cancellation.
 */
export interface NativeCancelStatus {
  readonly status: Exclude<ShellStatus, "running">;
  readonly exitCode: number | null;
  readonly truncated: boolean;
}

/**
 * Every rejection is an unconfirmed cleanup, so the host keeps the owner/task
 * fence: a timeout, a nonzero exit, an unreadable reply and a missing task
 * directory all mean the native release never proved that the backend stopped.
 */
function unconfirmed(message: string, cause?: unknown): Error {
  const detail = `${message} (cleanup outcome unknown; the owner/task fence is retained)`;
  return cause === undefined ? new Error(detail) : new Error(detail, { cause });
}

export async function cancelTask(directory: string, root: string): Promise<NativeCancelStatus> {
  const id = path.basename(directory);
  // A missing task directory proves nothing: `pi-job cancel` verifies the
  // persisted ownership record and the backend state outside that directory
  // before it writes `closed`, so its absence is not a completed cancellation.
  if (!existsSync(directory)) {
    throw unconfirmed(`pi-job cancel ${id} failed: the task directory is missing`);
  }
  let result: ShellResult;
  try {
    // `--status` reads the terminal state the release just proved without
    // consuming the transcript window a model-facing delivery would own.
    result = await runJobCommand(["cancel", id, "--status"], {
      cwd: process.cwd(),
      env: { ...process.env, PI_ASYNC_SHELL_ROOT: root },
    });
  } catch (error) {
    throw unconfirmed(`pi-job cancel ${id} failed: ${error instanceof Error ? error.message : String(error)}`, error);
  }
  // A release that still reports a running task has not proven the outcome;
  // treating it as settled would fake both the status and the fence.
  if (result.status === "running") {
    throw unconfirmed(`pi-job cancel ${id} failed: the release reported a running task`);
  }
  return { status: result.status, exitCode: result.exitCode, truncated: result.truncated };
}
