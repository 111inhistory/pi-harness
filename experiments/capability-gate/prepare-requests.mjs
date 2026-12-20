import { readFileSync, writeFileSync } from 'node:fs';
import { getCurrentSystemMessage, getCurrentTools } from '@earendil-works/pi-ai/utils/transcript';
import MiniSearch from 'minisearch';
import { DEFAULT_HARNESS_CONFIG } from '../../src/harness-config.ts';
import { extractBranchToolObservations, parseCodemodeToolDetails } from '../../src/tool-observation.ts';

const [sessionPath, outputPath, leafId] = process.argv.slice(2);
if (!sessionPath || !outputPath) {
  throw new Error('Usage: node --import tsx prepare-requests.mjs SESSION_JSONL OUTPUT_JSON [LEAF_ENTRY_ID]');
}
const questions = JSON.parse(readFileSync(new URL('./tool-questions-draft.json', import.meta.url), 'utf8'));
const minSkillScore = Number(process.env.SKILL_BM25_MIN_SCORE ?? '4');
if (!Number.isFinite(minSkillScore) || minSkillScore < 0) {
  throw new Error('SKILL_BM25_MIN_SCORE must be a finite nonnegative number');
}
const entries = readFileSync(sessionPath, 'utf8').split('\n').filter(line => line.trim()).map(line => JSON.parse(line));
const byId = new Map(entries.filter(entry => entry.id).map(entry => [entry.id, entry]));
if (leafId && !byId.has(leafId)) throw new Error(`Unknown leaf entry: ${leafId}`);
const branch = [];
const visited = new Set();
for (let entry = leafId ? byId.get(leafId) : entries.findLast(item => item.id); entry; entry = byId.get(entry.parentId)) {
  if (visited.has(entry.id)) throw new Error(`Cycle at entry ${entry.id}`);
  visited.add(entry.id);
  branch.push(entry);
}
branch.reverse();

function contentText(message) {
  if (typeof message?.content === 'string') return message.content;
  return (message?.content ?? []).filter(block => block.type === 'text').map(block => block.text).join('\n');
}

function firstParagraph(description = '') {
  return description.trim().split(/\r?\n\s*\r?\n/, 1)[0];
}

function recordedInventory(systemMessages) {
  const tools = getCurrentTools(systemMessages);
  const inventory = new Map(tools.filter(tool => !['codemode', 'capability'].includes(tool.name))
    .map(tool => [tool.name, { name: tool.name, description: firstParagraph(tool.description), source: 'declared' }]));
  const codemode = tools.find(tool => tool.name === 'codemode');
  if (codemode) {
    const catalog = codemode.description.split(/^Nested tools:\s*$/m)[1] ?? '';
    for (const match of catalog.matchAll(/^### `([^`\n]+)`(?: \(`([^`\n]+)`\))?[^\n]*\n([\s\S]*?)(?=^#{2,3} |(?![\s\S]))/gm)) {
      const name = match[2] ?? match[1];
      if (name === 'capability' || inventory.has(name)) continue;
      const prose = match[3].split(/^```/m, 1)[0].trim();
      inventory.set(name, { name, description: firstParagraph(prose), source: 'codemode_catalog' });
    }
  }
  return {
    tools: [...inventory.values()],
    // The transcript never proves that unlisted or deferred Codemode tools were absent.
    scope: codemode ? 'recorded_declarations_and_inline_codemode_catalog' : 'recorded_declarations',
  };
}

function recordedSkills(systemMessages) {
  const sections = getCurrentSystemMessage(systemMessages)?.sections ?? {};
  const names = new Set([...String(sections.skills ?? '').matchAll(/<name>([^<]+)<\/name>/g)].map(match => match[1]));
  const capabilitySection = String(sections.capabilities ?? '');
  const jsonStart = capabilitySection.indexOf('\n[');
  if (jsonStart !== -1) {
    try {
      for (const item of JSON.parse(capabilitySection.slice(jsonStart + 1))) {
        if (item.category === 'skills' && typeof item.name === 'string') names.add(item.name);
      }
    } catch { /* A non-JSON historical section supplies no structured titles. */ }
  }
  return [...names];
}

const segmenter = new Intl.Segmenter(undefined, { granularity: 'word' });
function tokenize(text) {
  return [...segmenter.segment(text.replaceAll('_', ' '))].filter(token => token.isWordLike).map(token => token.segment);
}

function matchSkillTitles(query, names) {
  const index = new MiniSearch({
    fields: ['name'], tokenize,
    searchOptions: { bm25: { ...DEFAULT_HARNESS_CONFIG.capability.search.bm25, d: 0.5 } },
  });
  index.addAll(names.map((name, id) => ({ name, id })));
  return index.search(query).filter(hit => Number.isFinite(hit.score) && hit.score >= minSkillScore)
    .slice(0, 8).map(hit => ({ name: names[hit.id], bm25_score: hit.score, matched_terms: hit.terms }));
}

function toolFacts(window, includeInput = false) {
  const legacy = new Map(window.flatMap(({ message }) => {
    if (message?.role !== 'toolResult' || message.toolName !== 'codemode') return [];
    const details = parseCodemodeToolDetails(message.details);
    return details ? [[message.toolCallId, details.calls]] : [];
  }));
  const observations = extractBranchToolObservations(window);
  const typedParents = new Set(observations.filter(call => call.isNested).map(call => call.parentCallId));
  const calls = [];
  let unresolved_codemode_calls = 0;
  for (const call of observations) {
    if (call.toolName === 'codemode') {
      if (!typedParents.has(call.callId)) {
        for (const child of legacy.get(call.callId) ?? []) {
          if (child.name === 'capability') continue;
          calls.push({ name: child.name, status: child.status, via: 'codemode' });
        }
      }
      if (call.nestedCompleteness === 'unknown') {
        unresolved_codemode_calls += 1;
      }
      continue;
    }
    if (call.toolName === 'capability') continue;
    calls.push({
      name: call.toolName,
      status: call.status,
      ...(call.isNested ? { via: 'codemode' } : {}),
      ...(includeInput && call.input !== undefined ? { input: call.input } : {}),
    });
  }
  return { calls, unresolved_codemode_calls };
}

function historicalDiscovery(window) {
  for (const entry of window) {
    if (entry.type === 'custom' && entry.customType === 'capability-discovery') return true;
    const message = entry.message;
    if (message?.role === 'assistant' && message.content.some(part => part.type === 'toolCall' && (
      part.name === 'capability' || (part.name === 'codemode' && /\btools\s*(?:\.\s*capability\b|\[\s*['"]capability['"]\s*\])/.test(part.arguments?.code ?? ''))
    ))) return true;
    if (message?.role === 'toolResult' && (
      message.toolName === 'capability'
      || message.nestedCalls?.calls?.some(call => call.name === 'capability')
      || (message.toolName === 'codemode' && parseCodemodeToolDetails(message.details)?.calls.some(call => call.name === 'capability'))
    )) return true;
  }
  return false;
}

function usage(window) {
  const { calls, unresolved_codemode_calls } = toolFacts(window);
  const counts = new Map();
  for (const call of calls) counts.set(call.name, (counts.get(call.name) ?? 0) + 1);
  return { tools: [...counts].map(([name, count]) => ({ name, count })), unresolved_codemode_calls };
}

function assistants(from, to) {
  const result = [];
  for (let index = from; index < to; index += 1) {
    if (branch[index].message?.role === 'assistant') result.push(index);
  }
  return result;
}

const userIndices = branch.flatMap((entry, index) => entry.message?.role === 'user' ? [index] : []);
const requests = [];
let systemCursor = 0;
const systemMessages = [];
for (const [turn, userIndex] of userIndices.entries()) {
  const user = branch[userIndex];
  const previousIndex = userIndices[turn - 1];
  const previous = previousIndex === undefined ? [] : assistants(previousIndex + 1, userIndex);
  const previousFinal = branch[previous.at(-1)]?.message;
  const previousEnded = previousFinal?.stopReason === 'stop' && !previousFinal.content.some(part => part.type === 'toolCall');
  const nextUserIndex = userIndices[turn + 1] ?? branch.length;
  const current = assistants(userIndex + 1, nextUserIndex);
  let checkpoint = userIndex;
  let observedAssistant;
  let resultIndices = [];
  let boundary = 'before_agent_start';
  if (previousIndex !== undefined && (!previousEnded || previous.length <= 5)) {
    // A later response confirms continuation, but neither it nor updates prepared
    // for that request belong to the completed tool batch used as input.
    observedAssistant = current.slice(0, -1).find(index => {
      const message = branch[index].message;
      return message.stopReason === 'toolUse' && message.content.some(part => part.type === 'toolCall');
    });
    if (observedAssistant === undefined) {
      requests.push({ user_entry_id: user.id, boundary: 'skipped', reason: 'no_observed_nonterminal_tool_batch', previous_assistant_count: previous.length });
      continue;
    }
    const nextAssistant = current[current.indexOf(observedAssistant) + 1];
    const pending = new Set(branch[observedAssistant].message.content.filter(part => part.type === 'toolCall').map(part => part.id));
    for (let index = observedAssistant + 1; index < nextAssistant; index += 1) {
      const message = branch[index].message;
      if (message?.role !== 'toolResult' || !pending.delete(message.toolCallId)) continue;
      resultIndices.push(index);
      if (pending.size === 0) break;
    }
    if (pending.size > 0) {
      requests.push({ user_entry_id: user.id, boundary: 'skipped', reason: 'incomplete_tool_batch', previous_assistant_count: previous.length });
      continue;
    }
    checkpoint = resultIndices.at(-1);
    // Hiding the discovery tool changes this history. Do not advance to a later
    // checkpoint: its tools and outputs could depend on the old discovery.
    if (historicalDiscovery(branch.slice(userIndex + 1, checkpoint + 1))) {
      requests.push({ user_entry_id: user.id, boundary: 'skipped', reason: 'historical_discovery', previous_assistant_count: previous.length });
      continue;
    }
    boundary = 'turn_end';
  }
  const until = boundary === 'before_agent_start' ? userIndex : checkpoint + 1;
  for (; systemCursor < until; systemCursor += 1) {
    const message = branch[systemCursor].message;
    if (message?.role === 'system') systemMessages.push(message);
  }
  const { tools, scope } = recordedInventory(systemMessages);
  const current_user_message = contentText(user.message);
  const conversation = {
    current_user_message,
    recent_user_messages: userIndices.slice(Math.max(0, turn - 5), turn).map(i => contentText(branch[i].message)),
    previous_assistant_reply: previousEnded ? contentText(previousFinal) : null,
    ...(observedAssistant === undefined ? {} : {
      current_assistant_output: { text: contentText(branch[observedAssistant].message), tool_calls: toolFacts(branch.slice(observedAssistant, checkpoint + 1), true) },
      current_tool_results: resultIndices.map(index => branch[index].message).map(message => {
        const text = contentText(message);
        return { name: message.toolName, is_error: message.isError === true, text: text.slice(0, 4096), clipped: text.length > 4096 };
      }),
    }),
  };
  const skillMatches = matchSkillTitles(current_user_message, recordedSkills(systemMessages));
  requests.push({
    user_entry_id: user.id,
    boundary,
    checkpoint_entry_id: branch[checkpoint].id,
    previous_assistant_count: previous.length,
    inventory_scope: scope,
    recorded_skill_title_matches: skillMatches,
    first_pass: {
      state: { ...conversation, available_tool_names: tools.map(tool => tool.name) }, questions: questions.firstPass,
    },
    second_pass_if_eligible: {
      state: {
        ...conversation,
        available_capabilities: tools,
        recent_tool_usage: usage(branch.slice(userIndices[Math.max(0, turn - 50)], userIndex)),
      },
      questions: questions.secondPass,
    },
  });
}
writeFileSync(outputPath, `${JSON.stringify(requests, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
console.log(`Prepared ${requests.filter(request => request.first_pass).length} checkpoints across ${requests.length} user turns.`);
