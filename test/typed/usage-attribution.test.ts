/**
 * Usage attribution for sessions that report cost their caller's session does
 * not carry (Capability retrieval, Subagent Jobs).
 *
 * The expectations are independent of the projection: each case states which
 * recorded entry Pi itself counts and under which key its cost breakdown shows
 * it, and the boundary cases state exactly which entries a Job may claim.
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import type { AgentMessage } from '@earendil-works/pi-agent-core';
import type { AssistantMessage, Usage } from '@earendil-works/pi-ai';
import type { SessionEntry } from '@earendil-works/pi-coding-agent';

import { attributedUsage, usageAfterBoundary } from '../../src/usage-attribution.ts';

function usage(input: number, output: number): Usage {
  return {
    input, output, cacheRead: 0, cacheWrite: 0, totalTokens: input + output,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

let entryId = 0;

/** The attribution facts a caller of `pi.appendUsage()` decides on. */
function shape(records: readonly { provider: string; model: string; usage: Usage }[]) {
  return records.map((record) => ({
    provider: record.provider, model: record.model,
    input: record.usage.input, output: record.usage.output, totalTokens: record.usage.totalTokens,
  }));
}

function messageEntry(message: AgentMessage): SessionEntry {
  entryId += 1;
  return { type: 'message', id: `e${entryId}`, parentId: null, timestamp: new Date(0).toISOString(), message };
}

function assistant(options: { provider?: string; model?: string; responseModel?: string; usage?: Usage } = {}): SessionEntry {
  const message: AssistantMessage = {
    role: 'assistant',
    api: 'fake-api',
    provider: options.provider ?? 'fake-provider',
    model: options.model ?? 'fake-model',
    ...(options.responseModel === undefined ? {} : { responseModel: options.responseModel }),
    content: [{ type: 'text', text: 'answer' }],
    stopReason: 'stop',
    timestamp: 0,
    usage: options.usage ?? usage(1, 1),
  };
  return messageEntry(message);
}

function toolResult(usage_: Usage): SessionEntry {
  return messageEntry({
    role: 'toolResult', toolCallId: 'call-1', toolName: 'codemode', isError: false,
    content: [{ type: 'text', text: 'nested model call' }], timestamp: 0, usage: usage_,
  });
}

function usageEntry(kind: string, provider: string, model: string, usage_: Usage): SessionEntry {
  entryId += 1;
  return { type: 'usage', id: `e${entryId}`, parentId: null, timestamp: new Date(0).toISOString(), kind, provider, model, usage: usage_ };
}

test('assistant messages keep the provider/model that produced them', () => {
  assert.deepEqual(shape(attributedUsage([assistant({ usage: usage(4, 2) })])), [
    { provider: 'fake-provider', model: 'fake-model', input: 4, output: 2, totalTokens: 6 },
  ]);
});

test('a provider-reported response model is attributed instead of the requested model', () => {
  assert.deepEqual(
    shape(attributedUsage([assistant({ model: 'requested-model', responseModel: 'served-model', usage: usage(3, 1) })])),
    [{ provider: 'fake-provider', model: 'served-model', input: 3, output: 1, totalTokens: 4 }],
  );
});

test('usage without a model identity stays in the same Tools/summaries bucket as Pi', () => {
  entryId += 1;
  const compaction: SessionEntry = {
    type: 'compaction', id: `e${entryId}`, parentId: null, timestamp: new Date(0).toISOString(),
    summary: 'summary', firstKeptEntryId: 'e1', tokensBefore: 10, usage: usage(2, 1),
  };
  entryId += 1;
  const branchSummary: SessionEntry = {
    type: 'branch_summary', id: `e${entryId}`, parentId: null, timestamp: new Date(0).toISOString(),
    fromId: 'e1', summary: 'abandoned branch', usage: usage(3, 1),
  };
  assert.deepEqual(shape(attributedUsage([toolResult(usage(5, 1)), compaction, branchSummary])), [
    { provider: 'Tools', model: 'summaries', input: 10, output: 3, totalTokens: 13 },
  ]);
});

test('a usage entry keeps the source it was recorded under', () => {
  assert.deepEqual(shape(attributedUsage([usageEntry('capability', 'cap-provider', 'cap-model', usage(7, 3))])), [
    { provider: 'cap-provider', model: 'cap-model', input: 7, output: 3, totalTokens: 10 },
  ]);
});

test('grouping merges calls of one model and preserves provider split fields', () => {
  const first: Usage = { ...usage(2, 1), cacheWrite1h: 5, reasoning: 1 };
  const second: Usage = { ...usage(4, 2), reasoning: 1, cacheWrite1h: 0, cost: { ...usage(0, 0).cost, total: 3, totalFromProvider: true } };
  const merged = attributedUsage([assistant({ usage: first }), assistant({ usage: second })]);
  assert.equal(merged.length, 1);
  assert.equal(merged[0]!.usage.input, 6);
  assert.equal(merged[0]!.usage.output, 3);
  assert.equal(merged[0]!.usage.totalTokens, 9);
  assert.equal(merged[0]!.usage.cacheWrite1h, 5);
  assert.equal(merged[0]!.usage.reasoning, 2);
  assert.equal(merged[0]!.usage.cost.total, 3);
  assert.equal(merged[0]!.usage.cost.totalFromProvider, false, 'one provider estimate cannot make the sum provider-attributed');
});

test('usage that spent neither tokens nor cost is not reported', () => {
  assert.deepEqual(attributedUsage([assistant({ usage: usage(0, 0) })]), []);
});

test('a boundary claims only the entries a run appended after it', () => {
  const seed = assistant({ usage: usage(100, 100) });
  entryId += 1;
  const boundary: SessionEntry = { type: 'label', id: `e${entryId}`, parentId: null, timestamp: new Date(0).toISOString(), targetId: seed.id, label: 'sep' };
  const own = assistant({ usage: usage(6, 1) });
  const branch = [seed, boundary, own];
  assert.deepEqual(shape(usageAfterBoundary(branch, boundary.id)), [
    { provider: 'fake-provider', model: 'fake-model', input: 6, output: 1, totalTokens: 7 },
  ]);
  const whole = usageAfterBoundary(branch, null);
  assert.equal(whole.length, 1, 'without a captured context every entry belongs to the run');
  assert.equal(whole[0]!.usage.input, 106);
  assert.equal(whole[0]!.usage.output, 101);
  assert.equal(whole[0]!.usage.totalTokens, 207);
  assert.deepEqual(usageAfterBoundary(branch, 'not-in-this-branch'), [],
    'an anchor from another branch claims nothing rather than the whole history');
});
