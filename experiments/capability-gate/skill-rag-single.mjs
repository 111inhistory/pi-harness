import { readFile } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { classify } from '@earendil-works/pi-ai/api/typesafe-system-one';
import { getAgentDir } from '@earendil-works/pi-coding-agent';
import { discoverSessionSkills } from '../../src/capability/skills.ts';

const [input] = process.argv.slice(2);
if (!input) throw new Error('Usage: node --import tsx skill-rag-single.mjs INPUT_JSON');
const { cases, capabilities, cwd } = JSON.parse(await readFile(input, 'utf8'));
const apiKey = process.env.MAGPIE_API_KEY ?? 'magpie';
const root = (process.env.MAGPIE_BASE_URL ?? 'http://127.0.0.1:3425/v1').replace(/\/$/, '');
const id = process.env.SKILL_DECISION_MODEL ?? 'google/gemini-decision-1';
const interval = Number(process.env.CLASSIFIER_INTERVAL_MS ?? '5000');
const model = { type: 'classifier', api: 'typesafe-system-one', provider: 'magpie-systemone', id, baseUrl: root,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };

async function embed(texts) {
  const vectors = [];
  let tokens = 0;
  for (let i = 0; i < texts.length; i += 24) {
    const input = texts.slice(i, i + 24);
    const response = await fetch(`${root}/embeddings`, {
      method: 'POST', headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'siliconflow/BAAI/bge-m3', input }), signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) throw new Error(`Embeddings: HTTP ${response.status}`);
    const data = await response.json();
    const batch = data.data.toSorted((a, b) => a.index - b.index);
    if (batch.length !== input.length || batch.some((row, j) => row.index !== j)) throw new Error('Incomplete embedding batch');
    for (const { embedding } of batch) {
      const norm = Math.hypot(...embedding);
      if (!Number.isFinite(norm) || norm <= 0) throw new Error('Invalid embedding');
      vectors.push(embedding.map(value => value / norm));
    }
    tokens += data.usage?.total_tokens ?? 0;
  }
  return { vectors, tokens };
}

const { skills } = await discoverSessionSkills({ getCommands: () => [] }, { cwd, agentDir: getAgentDir(), projectTrusted: true });
const docs = [...capabilities];
for (const { name, description, filePath } of skills) {
  const body = (await readFile(filePath, 'utf8')).replace(/^\uFEFF?---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/, '').trim();
  for (let offset = 0; offset < body.length; offset += 1440) {
    docs.push({ kind: 'skill', name, text: `${name}\n${description}\n\n${body.slice(offset, offset + 1600)}` });
  }
}
const catalog = await embed(docs.map(doc => doc.text));
const queries = await embed(cases.map(sample => [...(sample.recent_user_messages ?? []).slice(-2), sample.query].join('\n')));
console.log(JSON.stringify({ type: 'index', documents: docs.length, cases: cases.length, catalogTokens: catalog.tokens, queryTokens: queries.tokens }));

const questions = { worth_adding: {
  type: 'bool',
  instructions: 'Would adding the candidate in `candidate` provide concrete capability or guidance that is directly useful for `current_user_message` and not already available in this conversation? Interpret the user request with the preceding messages. Judge the stated purpose of this candidate and the named available tools and known skills. Similar terminology or general usefulness is insufficient.',
  criteria: { true: 'Adding this specific candidate contributes directly useful new capability or guidance to the current request.', false: 'It is already available, duplicates a known capability or skill, or lacks direct usefulness for the current request.' },
} };
let nextStart = 0;
let errors = 0;
for (const [index, sample] of cases.entries()) {
  const hits = new Map();
  for (const [i, doc] of docs.entries()) {
    const vector = catalog.vectors[i];
    const query = queries.vectors[index];
    if (vector.length !== query.length) throw new Error('Embedding dimension mismatch');
    const score = vector.reduce((sum, value, j) => sum + value * query[j], 0);
    const key = `${doc.kind}:${doc.name}`;
    if (score > (hits.get(key)?.score ?? -Infinity)) hits.set(key, { ...doc, score });
  }
  const ranked = [...hits.values()].sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));
  const limits = { skill: 3, tool: 2, mcp: 2 };
  const candidates = Object.entries(limits).flatMap(([kind, limit]) => ranked.filter(x => x.kind === kind).slice(0, limit));
  console.log(JSON.stringify({ type: 'recall', case: sample.id, candidates: candidates.map(({ kind, name, score }) => ({ kind, name, score })) }));
  for (const { kind, name, text, score } of candidates) {
    const until = nextStart - performance.now();
    if (until > 0) await sleep(Math.ceil(until));
    nextStart = performance.now() + interval;
    const { id: caseId, query, ...context } = sample;
    const result = await classify(model, { state: { ...context, current_user_message: query, candidate: { kind, name, text } }, questions }, {
      apiKey, maxRetries: 0, signal: AbortSignal.timeout(15_000),
    });
    const answer = result.answers?.worth_adding;
    const probability = result.stopReason === 'stop' && answer?.type === 'bool' ? answer.probability : null;
    if (probability === null) errors += 1;
    console.log(JSON.stringify({ type: 'decision', case: caseId, kind, name, score, probability, tokens: result.usage?.totalTokens,
      error: probability === null ? result.errorMessage?.match(/\b(?:400|429|502|503|504)\b/)?.[0] ?? result.stopReason : undefined }));
  }
}
console.log(JSON.stringify({ type: 'summary', model: id, cases: cases.length, errors }));
if (errors) process.exitCode = 1;
