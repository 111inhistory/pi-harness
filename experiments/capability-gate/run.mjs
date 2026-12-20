import { readFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { classify } from '@earendil-works/pi-ai/api/typesafe-system-one';

const [input, ...models] = process.argv.slice(2);
if (!input) throw new Error('Usage: node run.mjs INPUT_JSON [MODEL_ID ...]');
const { instructions, criteria, cases } = JSON.parse(readFileSync(input, 'utf8'));
if (models.length === 0) models.push('~typesafe/jev-latest', 'google/gemini-decision-1');
const questions = { gate: { type: 'choice', instructions, criteria } };
const intervalMs = Number(process.env.CLASSIFIER_INTERVAL_MS ?? '5000');
if (!Number.isSafeInteger(intervalMs) || intervalMs < 0 || intervalMs > 2_147_483_647) {
  throw new Error('CLASSIFIER_INTERVAL_MS must be a nonnegative integer within the Node timer range');
}
let nextStart = 0;

for (const id of models) {
  const model = {
    type: 'classifier', provider: 'magpie-systemone', id, name: id,
    api: 'typesafe-system-one', baseUrl: process.env.MAGPIE_BASE_URL ?? 'http://127.0.0.1:3425/v1',
    input: ['text'], contextWindow: 64000,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  };
  const rows = [];
  for (const sample of cases) {
    const wait = nextStart - performance.now();
    if (wait > 0) await sleep(Math.ceil(wait));
    const start = performance.now();
    nextStart = start + intervalMs;
    let http;
    const result = await classify(model, { state: { task: sample.task, context: sample.context }, questions }, {
      apiKey: process.env.MAGPIE_API_KEY ?? 'magpie', maxRetries: 0, signal: AbortSignal.timeout(15_000),
      fetch: async (url, init) => {
        const response = await fetch(url, init);
        http = response.status;
        return response;
      },
    });
    const answer = result.answers?.gate;
    const choice = result.stopReason === 'stop' && answer?.type === 'choice' && Object.hasOwn(criteria, answer.choice)
      ? answer.choice : null;
    const row = {
      model: id, id: sample.id, expected: sample.expected, choice,
      probabilities: choice === null ? undefined : answer.probabilities,
      ms: Math.round(performance.now() - start),
      http,
      error: choice === null ? (result.stopReason === 'stop' ? 'invalid_answer' : result.stopReason) : undefined,
    };
    rows.push(row);
    console.log(JSON.stringify(row));
  }
  const answered = rows.filter(row => row.choice !== null);
  const labelled = answered.filter(row => row.expected !== null);
  const ms = answered.map(row => row.ms).sort((a, b) => a - b);
  const mid = Math.floor(ms.length / 2);
  console.log(JSON.stringify({
    model: id, total: rows.length, labelled: rows.filter(row => row.expected !== null).length,
    correct: labelled.filter(row => row.choice === row.expected).length,
    falseTriggers: answered.filter(row => row.expected === 'skip' && row.choice === 'discover').length,
    missedTriggers: answered.filter(row => row.expected === 'discover' && row.choice === 'skip').length,
    errors: rows.length - answered.length,
    latencyMs: ms.length === 0 ? null : { min: ms[0], median: ms.length % 2 ? ms[mid] : (ms[mid - 1] + ms[mid]) / 2, max: ms.at(-1) },
  }));
  if (answered.length !== rows.length) process.exitCode = 1;
}
