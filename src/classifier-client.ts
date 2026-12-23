import { setTimeout as delay } from 'node:timers/promises';
import { isRetryableAssistantError, type ClassifierContext, type ClassifierResult } from '@earendil-works/pi-ai';
import type { ModelRegistry } from '@earendil-works/pi-coding-agent';
import type { ConfiguredModelRef } from './harness-config.ts';

export type ClassifierRun = {
  readonly outcome: 'answered'; readonly model: ConfiguredModelRef; readonly result: ClassifierResult;
} | {
  readonly outcome: 'failed'; readonly model: ConfiguredModelRef;
  readonly errorMessage: string;
} | {
  readonly outcome: 'aborted' | 'not_in_catalog';
};

interface ClassifierRequest {
  readonly registry: Pick<ModelRegistry, 'findOfType' | 'classify'>;
  readonly models: readonly ConfiguredModelRef[];
  readonly context: ClassifierContext;
  /** The caller owns the operation deadline and aborts this signal. */
  readonly signal?: AbortSignal | undefined;
  readonly maxAttemptsPerModel: number;
  readonly retryDelayMs: (attempt: number) => number;
  /** Reserve one physical SDK attempt, or throw the caller's budget refusal. */
  readonly debitAttempt: () => void;
}

function unavailable(error: unknown): boolean {
  if (typeof error !== 'object' || error === null || !('status' in error)) return false;
  return error.status === 401 || error.status === 403 || error.status === 404;
}

export async function runClassifier({ registry, models, context, signal, maxAttemptsPerModel, retryDelayMs, debitAttempt }: ClassifierRequest): Promise<ClassifierRun> {
  let lastFailure: { model: ConfiguredModelRef; errorMessage: string } | undefined;
  const aborted = (): ClassifierRun => ({ outcome: 'aborted' });
  for (const ref of models) {
    if (signal?.aborted) return aborted();
    const model = registry.findOfType('classifier', ref.provider, ref.id);
    if (!model) continue;
    for (let attempt = 1; attempt <= maxAttemptsPerModel; attempt++) {
      if (signal?.aborted) return aborted();
      debitAttempt();
      if (signal?.aborted) return aborted();
      let result: ClassifierResult | undefined;
      let failure: unknown;
      try {
        result = await registry.classify(model, context, { maxRetries: 0, ...(signal ? { signal } : {}) });
      } catch (error) {
        failure = error;
      }
      if (signal?.aborted || result?.stopReason === 'aborted') return aborted();
      if (result?.stopReason === 'stop') {
        const actual = { provider: result.provider, id: result.model };
        return { outcome: 'answered', model: actual, result };
      }
      const errorMessage = result?.errorMessage ?? (failure instanceof Error ? failure.message
        : failure === undefined ? 'the classifier returned no usable result' : String(failure));
      lastFailure = { model: ref, errorMessage };
      if (unavailable(failure)) break;
      // The SDK transient predicate only reads these two fields.
      const transient = (isRetryableAssistantError as (error: { stopReason: 'error'; errorMessage: string }) => boolean)(
        { stopReason: 'error', errorMessage },
      );
      if (!transient) return { outcome: 'failed', ...lastFailure };
      if (attempt < maxAttemptsPerModel) {
        try {
          await delay(retryDelayMs(attempt), undefined, { signal });
        } catch (error) {
          if (signal?.aborted) return aborted();
          throw error;
        }
      }
    }
  }
  if (signal?.aborted) return aborted();
  return lastFailure ? { outcome: 'failed', ...lastFailure } : { outcome: 'not_in_catalog' };
}
