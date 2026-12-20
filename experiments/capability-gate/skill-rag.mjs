import { readFile } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { classify } from '@earendil-works/pi-ai/api/typesafe-system-one';
import { getAgentDir } from '@earendil-works/pi-coding-agent';
import MiniSearch from 'minisearch';
import { discoverSessionSkills } from '../../src/capability/skills.ts';

const args = process.argv.slice(2);
const compareDecision = args.includes('--decision');
const [casesFile, cwd = process.cwd()] = args.filter(arg => arg !== '--decision');
if (!casesFile) throw new Error('Usage: node --import tsx skill-rag.mjs CASES_JSON [TRUSTED_PROJECT_CWD] [--decision]');
const cases = JSON.parse(await readFile(casesFile, 'utf8'));
const root = process.env.MAGPIE_BASE_URL ?? 'http://127.0.0.1:3425/v1';
const embeddingModel = 'siliconflow/BAAI/bge-m3';
const rerankModel = 'siliconflow/BAAI/bge-reranker-v2-m3';
const batchSize = 24;
const chunkSize = 1600;
const overlap = 160;
const shortlistSize = 5;
const apiKey = process.env.MAGPIE_API_KEY ?? 'magpie';

async function request(path, body) {
  for (let attempt = 0; ; attempt += 1) {
    const response = await fetch(`${root.replace(/\/$/, '')}/${path}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body), signal: AbortSignal.timeout(30_000),
    });
    if (response.ok) return response.json();
    if (path === 'rerank' && response.status === 400) {
      const detail = await response.text();
      if (/query is too long/i.test(detail)) throw new Error('rerank_query_too_long');
      throw new Error('rerank: HTTP 400');
    }
    await response.body?.cancel();
    if (attempt >= 2 || ![429, 502, 503, 504].includes(response.status)) throw new Error(`${path}: HTTP ${response.status}`);
    const retryAfterSeconds = Number(response.headers.get('retry-after'));
    const delay = Math.max(response.status === 429 ? 5000 : 2000, Math.min(15000, (retryAfterSeconds || 0) * 1000));
    console.error(`${path}: HTTP ${response.status}, retrying after ${delay} ms`);
    await sleep(delay);
  }
}

function chunks(text) {
  const result = [];
  for (let offset = 0; offset < text.length;) {
    let end = Math.min(offset + chunkSize, text.length);
    if (end < text.length) {
      const paragraph = text.lastIndexOf('\n\n', end);
      if (paragraph > offset + chunkSize / 2) end = paragraph;
    }
    result.push(text.slice(offset, end));
    if (end === text.length) break;
    offset = end - overlap;
  }
  return result;
}

async function embed(texts) {
  const vectors = [];
  let tokens = 0;
  for (let from = 0; from < texts.length; from += batchSize) {
    const input = texts.slice(from, from + batchSize);
    const result = await request('embeddings', { model: embeddingModel, input });
    const batch = result.data.toSorted((a, b) => a.index - b.index);
    if (batch.length !== input.length || batch.some((row, index) => row.index !== index || !Array.isArray(row.embedding))) {
      throw new Error('Invalid embedding batch');
    }
    for (const { embedding } of batch) {
      const norm = Math.hypot(...embedding);
      if (!Number.isFinite(norm) || norm === 0) throw new Error('Invalid embedding vector');
      vectors.push(embedding.map(value => value / norm));
    }
    tokens += result.usage?.total_tokens ?? 0;
  }
  return { vectors, tokens };
}

function rank(query, documents, vectors) {
  const best = new Map();
  for (const [i, doc] of documents.entries()) {
    const vector = vectors[i];
    if (vector.length !== query.length) throw new Error('Embedding dimension mismatch');
    const score = vector.reduce((sum, value, j) => sum + value * query[j], 0);
    if (!best.has(doc.name) || score > best.get(doc.name).score) best.set(doc.name, { ...doc, score });
  }
  return [...best.values()].sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));
}

async function rerank(query, candidates) {
  if (candidates.length === 0) return [];
  const body = { model: rerankModel, query, documents: candidates.map(hit => hit.text), top_n: Math.min(4, candidates.length) };
  let result;
  try {
    result = await request('rerank', body);
  } catch (error) {
    if (error.message !== 'rerank_query_too_long') throw error;
    const chars = Array.from(query);
    body.query = `${chars.slice(0, 300).join('')}\n…\n${chars.slice(-700).join('')}`;
    console.error('Reranker rejected the query length; retrying with a 1,000-character excerpt');
    result = await request('rerank', body);
  }
  return result.results.map(hit => ({ ...candidates[hit.index], score: hit.relevance_score }));
}

async function runDecisionComparison(metadata, full, bodyIndex, queryIndex, retrievalQueries) {
  const decisionId = process.env.SKILL_DECISION_MODEL ?? 'google/gemini-decision-1';
  const model = {
    type: 'classifier', provider: 'magpie-systemone', id: decisionId,
    api: 'typesafe-system-one', baseUrl: root, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  };
  const draft = JSON.parse(await readFile(new URL('./tool-questions-draft.json', import.meta.url), 'utf8'));
  const segmenter = new Intl.Segmenter(undefined, { granularity: 'word' });
  const tokenize = text => [...segmenter.segment(text.replaceAll('_', ' '))].filter(part => part.isWordLike).map(part => part.segment);
  const lexical = new MiniSearch({ fields: ['text'], tokenize, searchOptions: { bm25: { k: 0.9, b: 0.9, d: 0.5 } } });
  lexical.addAll(metadata.map(({ text }, id) => ({ id, text })));
  const summary = Object.fromEntries(['vector', 'hybrid'].map(arm => [arm, {
    positive: 0, retrieved: 0, retained: 0, selected: 0, extra_selections: 0, negative: 0, rejected: 0, decision_errors: 0, decision_tokens: 0,
  }]));
  let nextStart = 0;
  const priorResults = process.env.SKILL_DECISION_RESUME_JSONL;
  const completed = new Set(priorResults ? (await readFile(priorResults, 'utf8')).split('\n').filter(Boolean).map(JSON.parse)
    .filter(row => row.type === 'decision' && !row.error).map(row => `${row.id}:${row.arm}`) : []);
  for (const [i, sample] of cases.entries()) {
    const bodyMatches = rank(queryIndex.vectors[i], full, bodyIndex.vectors);
    const bestChunks = new Map(bodyMatches.map(hit => [hit.name, hit]));
    const vector = bodyMatches.slice(0, shortlistSize);
    const lexicalQuery = sample.keywords ?? retrievalQueries[i].match(/[a-zA-Z][a-zA-Z0-9_-]*/g)?.join(' ') ?? '';
    const lexicalMatches = lexical.search(lexicalQuery)
      .filter(hit => Number.isFinite(hit.score) && hit.score >= 4).slice(0, shortlistSize)
      .map(hit => ({ name: metadata[hit.id].name, score: hit.score, terms: hit.terms }));
    const hybrid = new Map(vector.map(hit => [hit.name, hit]));
    for (const hit of lexicalMatches) {
      if (!hybrid.has(hit.name)) hybrid.set(hit.name, bestChunks.get(hit.name) ?? metadata.find(doc => doc.name === hit.name));
    }
    for (const [arm, pool] of [['vector', vector], ['hybrid', [...hybrid.values()]]]) {
      if (completed.has(`${sample.id}:${arm}`)) continue;
      const retained = (await rerank(retrievalQueries[i], pool)).filter(hit => hit.score >= 0.005);
      const knownSkills = new Set(sample.known_skills ?? []);
      const state = {
        current_user_message: sample.query,
        recent_user_messages: sample.recent_user_messages ?? [],
        previous_assistant_reply: sample.previous_assistant_reply ?? null,
        recent_dialogue: sample.recent_dialogue,
        available_capabilities: sample.available_capabilities ?? [],
        current_assistant_output: sample.current_assistant_output,
        current_tool_results: sample.current_tool_results,
        recent_tool_usage: sample.recent_tool_usage,
        skill_candidates: retained.map(hit => sample.known_skills === undefined
          ? { name: hit.name, text: hit.text }
          : { name: hit.name, text: hit.text, already_known: knownSkills.has(hit.name) }),
      };
      const questions = { task_change: draft.firstPass.task_change, task_evidence: draft.firstPass.task_evidence, ...draft.secondPass };
      for (const [index] of retained.entries()) {
        questions[`skill_${index}`] = {
          type: 'bool',
          instructions: `Do the instructions in \`skill_candidates[${index}]\` provide a procedure or guidance directly applicable to the operation requested in \`current_user_message\`? Use the supplied conversation to resolve references. Consider the candidate's actual purpose, not just shared terms.`,
          criteria: { true: 'The candidate supplies directly applicable guidance.', false: 'The candidate does not supply directly applicable guidance or the request does not identify an applicable operation.' },
        };
      }
      const wait = nextStart - performance.now();
      if (wait > 0) await sleep(Math.ceil(wait));
      nextStart = performance.now() + 5_000;
      const result = await classify(model, { state, questions }, { apiKey, maxRetries: 0, signal: AbortSignal.timeout(15_000) });
      const complete = result.stopReason === 'stop' && Object.keys(questions).every(key => result.answers?.[key]?.type === questions[key].type);
      const selections = complete ? retained.flatMap((hit, index) => {
        const probability = result.answers[`skill_${index}`].probability;
        return probability > 0.5 ? [{ name: hit.name, probability }] : [];
      }) : [];
      const totals = summary[arm];
      totals.decision_tokens += result.usage?.totalTokens ?? 0;
      if (!complete) totals.decision_errors += 1;
      if (typeof sample.expected === 'string') {
        totals.positive += 1;
        if (pool.some(hit => hit.name === sample.expected)) totals.retrieved += 1;
        if (retained.some(hit => hit.name === sample.expected)) totals.retained += 1;
        if (selections.some(hit => hit.name === sample.expected)) totals.selected += 1;
        totals.extra_selections += selections.filter(hit => hit.name !== sample.expected).length;
      } else if (sample.expected === null) {
        totals.negative += 1;
        if (complete && selections.length === 0) totals.rejected += 1;
      }
      console.log(JSON.stringify({ type: 'decision', arm, id: sample.id, boundary: sample.boundary, expected: sample.expected,
        pool: pool.map(hit => hit.name), lexical: arm === 'hybrid' ? lexicalMatches : undefined, retained: top(retained),
        selections, new_skill_hints: selections.filter(hit => !knownSkills.has(hit.name)), answers: result.answers, usage: result.usage,
        error: complete ? undefined : result.stopReason === 'stop' ? 'invalid_answers' : result.stopReason }));
    }
  }
  console.log(JSON.stringify({ type: 'decision_summary', model: decisionId, ...summary }));
  if (Object.values(summary).some(arm => arm.decision_errors > 0)) process.exitCode = 1;
}

const { skills } = await discoverSessionSkills({ getCommands: () => [] }, { cwd, agentDir: getAgentDir(), projectTrusted: true });
const metadata = [];
const full = [];
for (const skill of skills) {
  const heading = `${skill.name}\n${skill.description}`;
  const original = await readFile(skill.filePath, 'utf8');
  // Front matter is represented by the heading. Index the full body without sending its local path.
  const body = original.replace(/^\uFEFF?---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/, '').trim();
  metadata.push({ name: skill.name, text: heading });
  for (const [position, text] of chunks(body).entries()) {
    full.push({ name: skill.name, text: `${heading}\n\n${text}`, chunk: position + 1 });
  }
}
console.error(`Embedding ${metadata.length} Skill descriptions and ${full.length} body chunks`);
const metadataIndex = compareDecision ? undefined : await embed(metadata.map(doc => doc.text));
const bodyIndex = await embed(full.map(doc => doc.text));
const retrievalQueries = cases.map(sample => compareDecision ? [...(sample.recent_user_messages ?? []).slice(-2), sample.query].join('\n') : sample.query);
const queryIndex = await embed(retrievalQueries);
console.log(JSON.stringify({ type: 'index', skills: metadata.length, chunks: full.length, embedding_tokens: { metadata: metadataIndex?.tokens ?? 0, body: bodyIndex.tokens, queries: queryIndex.tokens } }));

const top = hits => hits.slice(0, 4).map(({ name, score, chunk }) => ({ name, score: Number(score.toFixed(4)), chunk }));
if (compareDecision) {
  await runDecisionComparison(metadata, full, bodyIndex, queryIndex, retrievalQueries);
} else {
  const summary = { cases: cases.length, labelled: 0, metadata_at4: 0, body_at4: 0, rerank_at4: 0 };
  for (const [i, sample] of cases.entries()) {
    const metaMatches = rank(queryIndex.vectors[i], metadata, metadataIndex.vectors);
    const bodyMatches = rank(queryIndex.vectors[i], full, bodyIndex.vectors);
    const pool = new Map(bodyMatches.slice(0, shortlistSize).map(hit => [hit.name, hit]));
    for (const hit of metaMatches.slice(0, shortlistSize)) if (!pool.has(hit.name)) pool.set(hit.name, hit);
    const reranked = await rerank(sample.query, [...pool.values()]);
    const row = { type: 'case', id: sample.id, expected: sample.expected, metadata: top(metaMatches), body: top(bodyMatches), reranked: top(reranked) };
    if (typeof sample.expected === 'string') {
      summary.labelled += 1;
      if (row.metadata.some(hit => hit.name === sample.expected)) summary.metadata_at4 += 1;
      if (row.body.some(hit => hit.name === sample.expected)) summary.body_at4 += 1;
      if (row.reranked.some(hit => hit.name === sample.expected)) summary.rerank_at4 += 1;
    }
    console.log(JSON.stringify(row));
  }
  console.log(JSON.stringify({ type: 'summary', ...summary }));
}
