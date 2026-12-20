/**
 * Attribute the model usage a separate session spent to the session that owns it.
 *
 * Capability retrieval and Subagent Jobs run on their own SessionManager, so
 * their cost never reaches the caller's footer. `pi.appendUsage()` is the Pi
 * surface for exactly that gap: a usage entry is counted in the session's token
 * and cost totals without entering LLM context.
 */

import type { AgentMessage } from '@earendil-works/pi-agent-core';
import type { Usage } from '@earendil-works/pi-ai';
import type { SessionEntry } from '@earendil-works/pi-coding-agent';

import { groupModelUsage, type ModelUsageRecord } from './model-usage.ts';

/**
 * The provider/model pair Pi's own cost breakdown uses for usage that carries no
 * model identity: tool results and compaction/summary generation.
 */
const TOOL_USAGE = ['Tools', 'summaries'] as const;

function* attributedParts(entries: Iterable<SessionEntry>): Generator<readonly [string, string, Usage | undefined]> {
  for (const entry of entries) {
    if (entry.type === 'message') {
      const message: AgentMessage = entry.message;
      if (message.role === 'assistant') {
        yield [message.provider, message.responseModel ?? message.model, message.usage];
      } else if (message.role === 'toolResult') {
        yield [...TOOL_USAGE, message.usage];
      }
    } else if (entry.type === 'usage') {
      yield [entry.provider, entry.model, entry.usage];
    } else if (entry.type === 'compaction' || entry.type === 'branch_summary') {
      yield [...TOOL_USAGE, entry.usage];
    }
  }
}

/**
 * Usage one session recorded in `entries`, grouped for its caller's session.
 *
 * Callers pass only the entries their own run produced. Assistant messages keep
 * their provider/model attribution; tool-result, compaction and summary usage
 * has no model identity and stays in Pi's `Tools/summaries` bucket. Usage
 * entries are kept as recorded: a nested run inside this session — a Job's own
 * Capability retrieval — already attributed them here, so dropping them would
 * lose that cost.
 */
export function attributedUsage(entries: Iterable<SessionEntry>): ModelUsageRecord[] {
  return groupModelUsage(attributedParts(entries));
}

/**
 * Usage a session recorded after `boundary`, grouped for its caller's session.
 *
 * The boundary is what keeps an inherited seed out: a captured parent
 * conversation already reported its usage on the session that recorded it, so
 * projecting it here would count the same model calls, tool results and
 * compactions twice.
 */
export function usageAfterBoundary(branch: readonly SessionEntry[], boundary: string | null): ModelUsageRecord[] {
  let start = 0;
  if (boundary !== null) {
    const at = branch.findIndex((entry) => entry.id === boundary);
    if (at === -1) return [];
    start = at + 1;
  }
  return attributedUsage(fromIndex(branch, start));
}

function* fromIndex(entries: readonly SessionEntry[], start: number): Generator<SessionEntry> {
  for (let index = start; index < entries.length; index += 1) yield entries[index]!;
}
