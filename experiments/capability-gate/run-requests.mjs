import { readFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { classify } from '@earendil-works/pi-ai/api/typesafe-system-one';

const [input, ...modelIds] = process.argv.slice(2);
if (!input) throw new Error('Usage: node run-requests.mjs REQUESTS_JSON [MODEL_ID ...]');
if (modelIds.length === 0) modelIds.push('google/gemini-decision-1', '~typesafe/jev-latest');
const rows = JSON.parse(readFileSync(input, 'utf8'));
const intervalMs = Number(process.env.CLASSIFIER_INTERVAL_MS ?? '5000');
if (!Number.isSafeInteger(intervalMs) || intervalMs < 0 || intervalMs > 2_147_483_647) {
  throw new Error('CLASSIFIER_INTERVAL_MS must be a nonnegative integer within the Node timer range');
}
let nextStart = 0;

function evidence(answers, key) {
  const answer = answers[key];
  if (answer?.type !== 'bool' || !Number.isFinite(answer.probability) || answer.probability < 0 || answer.probability > 1) return null;
  return answer.probability > 0.5;
}

function choice(answers, key, questions) {
  const answer = answers[key];
  if (answer?.type !== 'choice' || !Object.hasOwn(questions[key].criteria, answer.choice)) return null;
  return answer.choice;
}

async function send(model, context) {
  const wait = nextStart - performance.now();
  if (wait > 0) await sleep(Math.ceil(wait));
  const start = performance.now();
  nextStart = start + intervalMs;
  let http;
  const result = await classify(model, context, {
    apiKey: process.env.MAGPIE_API_KEY ?? 'magpie', maxRetries: 0, signal: AbortSignal.timeout(15_000),
    fetch: async (url, init) => {
      const response = await fetch(url, init);
      http = response.status;
      return response;
    },
  });
  return {
    http, ms: Math.round(performance.now() - start),
    ...(result.stopReason === 'stop' ? { answers: result.answers } : { error: result.stopReason }),
  };
}

for (const id of modelIds) {
  const model = {
    type: 'classifier', provider: 'magpie-systemone', id, name: id,
    api: 'typesafe-system-one', baseUrl: process.env.MAGPIE_BASE_URL ?? 'http://127.0.0.1:3425/v1',
    input: ['text'], contextWindow: 64000, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  };
  const counts = { checks: 0, skipped_by_timing: 0, escalated: 0, covered: 0, list_gap: 0, undecided: 0, errors: 0, rate_limited: 0 };
  for (const row of rows) {
    if (!row.first_pass) {
      counts.skipped_by_timing += 1;
      continue;
    }
    counts.checks += 1;
    const first = await send(model, row.first_pass);
    const output = { type: 'checkpoint', model: id, user_entry_id: row.user_entry_id, boundary: row.boundary, first };
    const taskEvidence = evidence(first.answers ?? {}, 'task_evidence');
    const toolEvidence = evidence(first.answers ?? {}, 'tool_evidence');
    const taskChange = choice(first.answers ?? {}, 'task_change', row.first_pass.questions);
    const toolCoverage = choice(first.answers ?? {}, 'candidate_coverage', row.first_pass.questions);
    if (first.error || [taskEvidence, toolEvidence, taskChange, toolCoverage].includes(null)) {
      output.outcome = 'errors';
    } else {
      const reasons = [];
      if (taskEvidence && row.first_pass.state.recent_user_messages.length > 0 && ['material_change', 'execution_change'].includes(taskChange)) reasons.push(taskChange);
      if (!toolEvidence) reasons.push('tool_evidence_insufficient');
      else if (['partial_match', 'no_match'].includes(toolCoverage)) reasons.push(toolCoverage);
      if (reasons.length === 0) output.outcome = 'covered';
      else {
        counts.escalated += 1;
        output.reasons = reasons;
        const second = await send(model, row.second_pass_if_eligible);
        output.second = second;
        const coverage = choice(second.answers ?? {}, 'available_coverage', row.second_pass_if_eligible.questions);
        const coverageEvidence = evidence(second.answers ?? {}, 'coverage_evidence');
        if (second.error || coverage === null || coverageEvidence === null) output.outcome = 'errors';
        else if (!coverageEvidence) output.outcome = 'undecided';
        else output.outcome = coverage === 'capability_gap' ? 'list_gap' : 'covered';
      }
    }
    counts[output.outcome] += 1;
    if (first.http === 429 || output.second?.http === 429) counts.rate_limited += 1;
    console.log(JSON.stringify(output));
  }
  console.log(JSON.stringify({ type: 'summary', model: id, ...counts }));
  if (counts.errors > 0) process.exitCode = 1;
}
