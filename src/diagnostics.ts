import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { getAgentDir, type ExtensionContext } from '@earendil-works/pi-coding-agent';
import { toolCallEntryId } from './session/tool-call-entry.ts';

export type DiagnosticWriter = (type: string, data: Record<string, unknown>) => void;

type SessionContext = Pick<ExtensionContext, 'sessionManager'>;

/** Capture the destination before asynchronous work can switch the session or fork. */
export function diagnosticSource(ctx: SessionContext) {
  const sessionFile = ctx.sessionManager.getSessionFile();
  if (sessionFile === undefined) return undefined;
  const directory = join(getAgentDir(), 'stats');
  const sessionId = ctx.sessionManager.getSessionId();
  if (!/^[A-Za-z0-9_-]+$/.test(sessionId)) return undefined;
  const file = join(directory, `${sessionId}.jsonl`);
  let id: string | undefined;
  let pending: { type: string; data: Record<string, unknown> }[] | undefined = [];

  const append = (entryId: string, entry: { type: string; data: Record<string, unknown> }): void => {
    try {
      const line = JSON.stringify({ id: entryId, ...entry });
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      appendFileSync(file, `${line}\n`, { encoding: 'utf8', mode: 0o600 });
    } catch { /* Diagnostic I/O must not change the observed operation. */ }
  };

  const write: DiagnosticWriter = (type, data) => {
    // The producer passes completed data. An SDK entry ID can arrive later.
    if (id !== undefined) append(id, { type, data });
    else pending?.push({ type, data });
  };
  return {
    write,
    bind(entryId: string): void {
      if (pending === undefined) return;
      id = entryId;
      for (const payload of pending) append(entryId, payload);
      pending = undefined;
    },
    discard(): void { pending = undefined; },
  };
}

export function toolCallDiagnosticWriter(ctx: SessionContext, toolCallId: string): DiagnosticWriter | undefined {
  const source = diagnosticSource(ctx);
  if (source === undefined) return undefined;
  const entryId = toolCallEntryId(ctx.sessionManager, toolCallId);
  if (entryId === undefined) return undefined;
  source.bind(entryId);
  return source.write;
}
