import type { Usage } from '@earendil-works/pi-ai';

export interface ModelUsageRecord {
  readonly provider: string;
  readonly model: string;
  readonly usage: Usage;
}

/** Match Pi's usage aggregation, including provider-attributed totals and optional token splits. */
export function combineModelUsage(first: Usage | undefined, next: Usage): Usage {
  if (first === undefined) return { ...next, cost: { ...next.cost } };
  const sum: Usage = {
    input: first.input + next.input,
    output: first.output + next.output,
    cacheRead: first.cacheRead + next.cacheRead,
    cacheWrite: first.cacheWrite + next.cacheWrite,
    totalTokens: first.totalTokens + next.totalTokens,
    cost: {
      input: first.cost.input + next.cost.input,
      output: first.cost.output + next.cost.output,
      cacheRead: first.cost.cacheRead + next.cost.cacheRead,
      cacheWrite: first.cost.cacheWrite + next.cost.cacheWrite,
      total: first.cost.total + next.cost.total,
      totalFromProvider: first.cost.totalFromProvider === true && next.cost.totalFromProvider === true,
    },
  };
  for (const field of ['cacheWrite1h', 'reasoning', 'imageOutput'] as const) {
    if (first[field] !== undefined || next[field] !== undefined) sum[field] = (first[field] ?? 0) + (next[field] ?? 0);
  }
  return sum;
}

/** Group usage for Pi's per-model session totals. */
export function groupModelUsage(parts: Iterable<readonly [provider: string, model: string, usage: Usage | undefined]>): ModelUsageRecord[] {
  const groups = new Map<string, ModelUsageRecord>();
  for (const [provider, model, usage] of parts) {
    if (usage === undefined || (usage.totalTokens === 0 && usage.cost.total === 0)) continue;
    const key = JSON.stringify([provider, model]);
    groups.set(key, { provider, model, usage: combineModelUsage(groups.get(key)?.usage, usage) });
  }
  return [...groups.values()];
}
