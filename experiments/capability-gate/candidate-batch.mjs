import { readFile, writeFile } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { classify } from '@earendil-works/pi-ai/api/typesafe-system-one';
import MiniSearch from 'minisearch';

const args = process.argv.slice(2);
const preview = args.includes('--preview');
const [input, output, cachedRecall] = args.filter(arg => arg !== '--preview' && arg !== '--recall-only');
if (!input || !output || (preview && !cachedRecall)) {
  throw new Error('Usage: node candidate-batch.mjs INPUT_JSON RECALL_JSON [EXISTING_RECALL_JSON] [--preview]');
}
const { cases, documents } = JSON.parse(await readFile(input, 'utf8'));
const root = (process.env.MAGPIE_BASE_URL ?? 'http://127.0.0.1:3425/v1').replace(/\/$/, '');
const apiKey = process.env.MAGPIE_API_KEY ?? 'magpie';
const rules = { cosineMin: 0.45, bm25Min: 4, limitPerSourceAndKind: 5, bm25: { k: 0.9, b: 0.9, d: 0.5 } };
const bucket = hit => hit.kind === 'namespace' ? 'tool' : hit.kind;
const memberNames = new Set(documents.filter(doc => doc.kind === 'namespace' || doc.kind === 'mcp').flatMap(doc => doc.members ?? []));
if (documents.some(doc => doc.kind === 'tool' && memberNames.has(doc.name))) {
  throw new Error('Namespace members must not be standalone candidates');
}

async function embeddings(inputs) {
  const vectors = [];
  let tokens = 0;
  for (let start = 0; start < inputs.length; start += 24) {
    const input = inputs.slice(start, start + 24);
    const response = await fetch(`${root}/embeddings`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({ model: 'siliconflow/BAAI/bge-m3', input }), signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) throw new Error(`Embeddings: HTTP ${response.status}`);
    const data = await response.json();
    const batch = data.data.toSorted((a, b) => a.index - b.index);
    if (batch.length !== input.length || batch.some((row, i) => row.index !== i)) throw new Error('Incomplete embedding batch');
    for (const { embedding } of batch) {
      const length = Math.hypot(...embedding);
      if (!Number.isFinite(length) || length === 0) throw new Error('Invalid embedding vector');
      vectors.push(embedding.map(value => value / length));
    }
    tokens += data.usage?.total_tokens ?? 0;
  }
  return { vectors, tokens };
}

function byKind(hits) {
  const counts = new Map();
  return hits.filter(hit => {
    const kind = bucket(hit);
    const count = counts.get(kind) ?? 0;
    if (count === rules.limitPerSourceAndKind) return false;
    counts.set(kind, count + 1);
    return true;
  });
}

function bestPerCandidate(hits) {
  const best = new Map();
  for (const hit of hits) {
    if (hit.score > (best.get(hit.id)?.score ?? -Infinity)) best.set(hit.id, hit);
  }
  return [...best.values()].sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
}

function availableIn(available, doc) {
  if (doc.kind === 'tool') return available.has(doc.name);
  const members = doc.members ?? (doc.kind === 'mcp'
    ? doc.text.split('\n').map(line => line.split(':', 1)[0]).filter(name => name.startsWith(`${doc.name}__`))
    : []);
  return members.length > 0 && members.every(name => available.has(name));
}

async function recall() {
  const segmenter = new Intl.Segmenter(undefined, { granularity: 'word' });
  const tokenize = value => [...segmenter.segment(value.replaceAll('_', ' '))].filter(part => part.isWordLike).map(part => part.segment);
  const terms = new MiniSearch({ fields: ['text'], tokenize, searchOptions: { bm25: rules.bm25 } });
  const metadata = [...new Map(documents.map(doc => [doc.id, doc.metadata])).entries()];
  terms.addAll(metadata.map(([id, text]) => ({ id, text })));
  const index = await embeddings(documents.map(doc => doc.text));
  const queries = await embeddings(cases.map(sample => sample.query));
  console.log(JSON.stringify({ type: 'index', documents: documents.length, corpusTokens: index.tokens, queryTokens: queries.tokens, rules }));
  return cases.map((sample, i) => {
    const query = queries.vectors[i];
    const available = new Set(sample.state.available_capabilities.map(tool => typeof tool === 'string' ? tool : tool.name));
    const unavailable = new Set(documents.filter(doc => !availableIn(available, doc)).map(doc => doc.id));
    const vectorRanked = bestPerCandidate(documents.map((doc, j) => {
      const vector = index.vectors[j];
      if (vector.length !== query.length) throw new Error('Embedding dimension mismatch');
      return { ...doc, score: vector.reduce((sum, v, k) => sum + v * query[k], 0) };
    }).filter(hit => unavailable.has(hit.id)));
    const vectorHits = byKind(vectorRanked.filter(hit => hit.score >= rules.cosineMin));
    const bestChunks = new Map(vectorRanked.map(hit => [hit.id, hit]));
    const keywordQuery = sample.query;
    const lexicalHits = byKind(bestPerCandidate(terms.search(keywordQuery).filter(hit => unavailable.has(hit.id) && Number.isFinite(hit.score) && hit.score >= rules.bm25Min)
      .map(hit => ({ ...bestChunks.get(hit.id), score: hit.score, terms: hit.terms }))));
    const union = new Map();
    for (const [source, hits] of [['vector', vectorHits], ['bm25', lexicalHits]]) {
      for (const hit of hits) {
        const existing = union.get(hit.id);
        if (existing) existing[source] = { score: hit.score, terms: hit.terms };
        else union.set(hit.id, { id: hit.id, kind: hit.kind, name: hit.name, text: hit.text, [source]: { score: hit.score, terms: hit.terms } });
      }
    }
    return { id: sample.id, candidates: [...union.values()] };
  });
}

const recalled = cachedRecall ? JSON.parse(await readFile(cachedRecall, 'utf8')) : await recall();
if (recalled.some(row => row.candidates.some(doc => doc.kind === 'tool' && memberNames.has(doc.name)))) {
  throw new Error('Cached recall contains standalone namespace members');
}
if (!cachedRecall) await writeFile(output, `${JSON.stringify(recalled, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
if (args.includes('--recall-only')) process.exit(0);
const modelId = process.env.SKILL_DECISION_MODEL ?? 'google/gemini-decision-1';
const intervalMs = Number(process.env.CLASSIFIER_INTERVAL_MS ?? '5000');
if (!Number.isFinite(intervalMs) || intervalMs < 0) throw new Error('Invalid CLASSIFIER_INTERVAL_MS');
const model = { id: modelId, provider: 'magpie-systemone', api: 'typesafe-system-one', type: 'classifier', baseUrl: root,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
let nextStart = 0;

async function decide(sample, candidates, ids, mode) {
  const selected = ids.map(id => candidates[id]);
  const state = { ...sample.state, candidates: Object.fromEntries(ids.map((id, index) => {
    const { kind, name, text } = selected[index];
    return [`item_${id}`, { kind, name, text }];
  })) };
  const questions = Object.fromEntries(ids.map(id => [`item_${id}`, {
    type: 'bool',
    instructions: `Would adding \`candidates.item_${id}\` provide a capability or procedure directly useful for this user's current task, beyond what is already available in the conversation? Use the supplied conversation to resolve references. Judge this candidate individually by its actual purpose.`,
    criteria: { true: 'Adds directly useful capability or guidance the current conversation does not already have.', false: 'Irrelevant to the requested work, duplicates what is available, or gives no concrete benefit for the task.' },
  }]));
  if (preview) {
    console.log(JSON.stringify({ type: 'preview', case: sample.id, mode, candidate_count: ids.length,
      request_bytes: Buffer.byteLength(JSON.stringify({ model: modelId, state, questions })) }));
    return;
  }
  for (let attempt = 0; ; attempt += 1) {
    const wait = nextStart - performance.now();
    if (wait > 0) await sleep(Math.ceil(wait));
    nextStart = performance.now() + intervalMs;
    const result = await classify(model, { state, questions }, { apiKey, maxRetries: 0, signal: AbortSignal.timeout(25_000) });
    const probabilities = ids.map(id => {
      const answer = result.answers?.[`item_${id}`];
      return result.stopReason === 'stop' && answer?.type === 'bool' ? answer.probability : null;
    });
    const http = result.errorMessage?.match(/\b(429|502|503|504)\b/)?.[1];
    if (probabilities.includes(null) && http && attempt < 2) {
      console.error(`${sample.id} ${mode}: HTTP ${http}; retrying`);
      await sleep(5000);
      continue;
    }
    console.log(JSON.stringify({ type: 'decision', case: sample.id, mode, ids: ids.map(id => candidates[id].id), probabilities,
      usage: result.usage, error: probabilities.includes(null) ? http ?? result.stopReason : undefined }));
    return;
  }
}

const retryPath = process.env.CANDIDATE_BATCH_RETRY_JSONL;
const retryRows = retryPath ? (await readFile(retryPath, 'utf8')).trim().split('\n').map(JSON.parse)
  .filter(row => row.type === 'decision' && row.mode === 'single' && row.error) : null;

for (const sample of cases) {
  const candidates = recalled.find(row => row.id === sample.id)?.candidates;
  if (!candidates?.length) continue;
  const ids = candidates.map((_, i) => i);
  if (retryRows) {
    for (const row of retryRows.filter(row => row.case === sample.id)) {
      const id = candidates.findIndex(candidate => candidate.id === row.ids[0]);
      if (id < 0) throw new Error(`Missing retry candidate: ${row.ids[0]}`);
      await decide(sample, candidates, [id], 'single');
    }
    continue;
  }
  console.error(`${sample.id}: ${ids.length} candidates`);
  await decide(sample, candidates, ids, 'batch');
  for (const id of ids) await decide(sample, candidates, [id], 'single');
}
