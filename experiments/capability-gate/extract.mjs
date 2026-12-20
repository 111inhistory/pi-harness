import { readFileSync, writeFileSync } from 'node:fs';
import { getCurrentSystemMessage, getCurrentTools } from '@earendil-works/pi-ai/utils/transcript';

const [sessionPath, statsPath, outputPath, ...labels] = process.argv.slice(2);
if (!sessionPath || !statsPath || !outputPath) {
  throw new Error('Usage: node extract.mjs SESSION_JSONL STATS_JSONL_OR_DASH OUTPUT_JSON [ENTRY=skip|discover ...]');
}
const expected = new Map(labels.map(label => {
  const [id, choice] = label.split('=');
  if (!id || !['skip', 'discover'].includes(choice)) throw new Error(`Invalid label: ${label}`);
  return [id, choice];
}));

function lines(path) {
  return readFileSync(path, 'utf8').split('\n').filter(line => line.trim()).map(line => JSON.parse(line));
}

function dialogue(message) {
  if (typeof message.content === 'string') return message.content;
  return message.content.filter(block => block.type === 'text').map(block => block.text).join('\n');
}

const entries = new Map(lines(sessionPath).filter(entry => entry.type !== 'session').map(entry => [entry.id, entry]));
const samples = new Map();
const discoveryEntries = statsPath === '-' ? [] : lines(statsPath)
  .filter(record => record.type === 'capability.discovery' && record.data.trigger?.kind === 'tool_call')
  .map(record => record.id);
for (const id of new Set([...expected.keys(), ...discoveryEntries])) {
  const branch = [];
  for (let entry = entries.get(id); entry; entry = entries.get(entry.parentId)) branch.push(entry);
  branch.reverse();
  const userIndex = branch.findLastIndex(entry => entry.message?.role === 'user');
  if (userIndex < 0) {
    if (expected.has(id)) throw new Error(`No user ancestor for labelled entry ${id}`);
    continue;
  }
  const user = branch[userIndex];
  if (samples.has(user.id)) continue;

  // The sample models the start hook. A later discovery call locates the user
  // turn; tool state or dialogue after the user entry would leak future context.
  const prior = branch.slice(0, userIndex);
  const messages = prior.flatMap(entry => entry.message ? [entry.message] : []);
  const compaction = prior.findLastIndex(entry => entry.type === 'compaction');
  const firstKept = compaction < 0 ? 0 : prior.findIndex(entry => entry.id === prior[compaction].firstKeptEntryId);
  const recentDialogue = prior.slice(firstKept < 0 ? compaction + 1 : firstKept).flatMap(({ message }) => {
    if (message?.role !== 'user' && message?.role !== 'assistant') return [];
    const text = dialogue(message);
    return text ? [{ role: message.role, text }] : [];
  }).slice(-8);
  const system = getCurrentSystemMessage(messages);
  samples.set(user.id, {
    id: user.id,
    expected: expected.get(id) ?? null,
    task: dialogue(user.message),
    context: {
      recentDialogue,
      ...(compaction < 0 ? {} : { compactionSummary: prior[compaction].summary }),
      capabilityInstructions: system?.sections?.capabilities ?? null,
      tools: getCurrentTools(messages).filter(tool => tool.name !== 'capability')
        .map(({ name, description }) => ({ name, description })),
    },
  });
}

const draft = JSON.parse(readFileSync(new URL('./hook-prompt-draft.json', import.meta.url), 'utf8'));
const cases = [...samples.values()];
writeFileSync(outputPath, `${JSON.stringify({ instructions: draft.instructions, criteria: draft.criteria, cases }, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
console.log(`Extracted ${cases.length} historical requests; ${cases.filter(sample => sample.expected !== null).length} labelled.`);
