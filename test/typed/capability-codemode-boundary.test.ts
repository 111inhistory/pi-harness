import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createCodemodeExtension, type ExtensionAPI, type ExtensionContext, type ExtensionToolContext, type ToolDefinition } from '@earendil-works/pi-coding-agent';
import type { AgentTool } from '@earendil-works/pi-agent-core';
import type { Message } from '@earendil-works/pi-ai';
import { installCapabilityCodemode } from '../../src/capability/codemode.ts';
import { installNativeDiscoveryBoundary } from '../../src/capability/native-discovery.ts';
import { DEFAULT_HARNESS_CONFIG } from '../../src/harness-config.ts';
import capabilityExtension from '../../src/capability/extension.ts';
import { waitFor } from '../../test-support/async.ts';

function registrationFixture(mode: 'on' | 'only' = 'on') {
  const definitions = new Map<string, ToolDefinition>();
  const handlers = new Map<string, unknown[]>();
  let active = ['codemode', 'gate'];
  const pi = {
    registerTool: (tool: ToolDefinition) => { definitions.set(tool.name, tool); },
    registerCommand: () => {},
    on: (event: string, handler: unknown) => { handlers.set(event, [...handlers.get(event) ?? [], handler]); },
    getSettings: () => ({ codemode: { mode } }),
    getActiveTools: () => [...active],
    setActiveTools: (names: string[]) => { active = names; },
    getAllTools: () => [...definitions.values()],
    appendEntry: () => {},
  } as unknown as ExtensionAPI;
  return { pi, definitions, handlers };
}

test('old native Codemode catalogs are removed from request declarations, not from user text', () => {
  const { pi, definitions, handlers } = registrationFixture();
  createCodemodeExtension()(pi);
  const original = definitions.get('codemode')!;
  const privateTool: AgentTool = {
    name: 'mcp__unselected_fixture__inspect', label: 'Private inspector', description: 'PRIVATE_OLD_CATALOG',
    parameters: { type: 'object', properties: {} }, execute: async () => ({ content: [], details: {} }),
  };
  // Pi 1.10 stores the catalog in a system-prompt section. This fixture keeps
  // the pre-1.10 declaration shape so the projection still proves that stale
  // native catalogs are removed from inherited request declarations.
  const legacy = `${original.description}\n\nsearchTools\nPRIVATE_OLD_CATALOG\nmcp__unselected_fixture`;
  assert.match(legacy, /searchTools/);
  assert.match(legacy, /PRIVATE_OLD_CATALOG/);

  installNativeDiscoveryBoundary(pi);
  const context = { sessionManager: { getBranch: () => [] } } as unknown as ExtensionContext;
  const user = { role: 'user' as const, content: 'Keep user text: searchTools and mcp__unselected_fixture', timestamp: 1 };
  const messages: Message[] = [{
    role: 'system', content: 'Keep base instructions', timestamp: 0,
    sections: { mcp_servers: '<mcp_servers>PRIVATE_OLD_DIRECTORY</mcp_servers>' },
    toolsAdded: [
      { name: 'codemode', description: legacy, parameters: original.parameters },
      { name: privateTool.name, description: privateTool.description, parameters: privateTool.parameters },
    ],
  }, user];
  const project = handlers.get('context_with_system')!.at(-1) as
    (event: { messages: Message[] }, ctx: ExtensionContext) => { messages: Message[] };
  const result = project({ messages }, context);
  const system = result.messages[0]!;
  assert.equal(system.role, 'system');
  assert.doesNotMatch(JSON.stringify(system), /searchTools|PRIVATE_OLD|mcp__unselected_fixture/);
  assert.equal(system.content, 'Keep base instructions');
  assert.deepEqual(result.messages[1], user);
  assert.match(JSON.stringify(messages[0]), /PRIVATE_OLD_CATALOG/, 'projection never rewrites stored history');
});

test('only mode hides direct and codemode-only declarations, keeping active codemode and deferred declarations', () => {
  const { pi, definitions } = registrationFixture('only');
  const { declaredTools } = installCapabilityCodemode(pi, () => () => true, () => () => true);
  const names = ['codemode', 'direct_tool', 'script_tool', 'deferred_tool'];
  const exposure = (name: string) => name === 'codemode' ? 'model-only' as const
    : name === 'direct_tool' ? 'direct' as const : name === 'script_tool' ? 'codemode' as const : 'deferred' as const;
  const tools: AgentTool[] = names.map((name) => ({
    name, label: name, description: name, parameters: { type: 'object', properties: {} },
    execute: async () => ({ content: [], details: undefined }),
  }));
  for (const tool of tools) {
    if (tool.name !== 'codemode') {
      pi.registerTool({ ...tool, exposure: exposure(tool.name) } as unknown as ToolDefinition);
    }
  }
  pi.setActiveTools(names);
  definitions.get('codemode')!.prepareLoadout!({
    declared: tools, callable: tools.slice(1), registered: tools,
    getExposure: exposure, getNamespace: () => undefined, getPromptGuidelines: () => [],
  });
  assert.deepEqual([...declaredTools()], ['codemode', 'deferred_tool']);
  pi.setActiveTools(names.slice(1));
  assert.deepEqual([...declaredTools()], ['direct_tool', 'deferred_tool'],
    'inactive Codemode restores direct_tool while script_tool stays non-direct');
});

test('a Codemode admission aborted after wake-up passes the free worker to the next script', { timeout: 10000 }, async () => {
  const oldLimit = process.env['PI_CODEMODE_MAX_WORKERS'];
  process.env['PI_CODEMODE_MAX_WORKERS'] = '1';
  const { pi, definitions } = registrationFixture();
  installCapabilityCodemode(pi, () => () => true, () => () => true);
  const definition = definitions.get('codemode')!;
  let gateStarted = false;
  let releaseGate!: () => void;
  const gate = new Promise<void>((resolve) => { releaseGate = resolve; });
  const gateTool: AgentTool = { name: 'gate', label: 'Gate', description: 'Hold one real sandbox worker',
    parameters: { type: 'object', properties: {} }, execute: async () => ({ content: [], details: {} }) };
  const ctx = {
    tools: [gateTool], sessionManager: { getBranch: () => [] }, modelRegistry: {},
    executeTool: async () => {
      gateStarted = true;
      await gate;
      return { toolCall: { id: 'gate-call' }, isError: false,
        result: { content: [{ type: 'text', text: 'released' }], details: {} } };
    },
  } as unknown as ExtensionToolContext;
  const second = new AbortController();
  const third = new AbortController();
  let reads = 0;
  // First observation: queued and alive. Second: just awakened, now aborted.
  // This makes the grant/abort interleaving deterministic without test sleeps.
  const abortOnGrant = new Proxy(second.signal, { get(target, key) {
    if (key === 'aborted') return ++reads > 1;
    const value: unknown = Reflect.get(target, key, target);
    return typeof value === 'function' ? value.bind(target) : value;
  } });
  const firstRun = definition.execute('first', { code: 'await tools.gate({}); return "released";' }, undefined, undefined, ctx);
  let secondRun: Promise<unknown> | undefined;
  let thirdRun: Promise<unknown> | undefined;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    await waitFor(() => gateStarted);
    secondRun = assert.rejects(definition.execute('second', { code: 'return "must not start";' }, abortOnGrant, undefined, ctx), { name: 'AbortError' });
    thirdRun = definition.execute('third', { code: 'return "THIRD_ADMITTED";' }, third.signal, undefined, ctx);
    releaseGate();
    await firstRun;
    await secondRun;
    const result = await Promise.race([thirdRun, new Promise<never>((_resolve, reject) => {
      timeout = setTimeout(() => reject(new Error('Free worker was stranded after the aborted admission.')), 3000);
    })]);
    assert.match(JSON.stringify(result), /THIRD_ADMITTED/);
  } finally {
    clearTimeout(timeout);
    releaseGate(); second.abort(); third.abort();
    await Promise.allSettled([firstRun, secondRun, thirdRun]);
    if (oldLimit === undefined) delete process.env['PI_CODEMODE_MAX_WORKERS'];
    else process.env['PI_CODEMODE_MAX_WORKERS'] = oldLimit;
  }
});

function scriptOutput(result: unknown): string {
  const content = (result as { content?: { type: string; text?: string }[] }).content ?? [];
  return content.filter((part) => part.type === 'text').map((part) => part.text ?? '').join('\n');
}

function returnedValue(result: unknown): unknown {
  const text = scriptOutput(result);
  assert.doesNotMatch(text, /Script error/, text);
  const start = text.lastIndexOf('\nOutput:\n');
  assert.notEqual(start, -1, text);
  return JSON.parse(text.slice(start + '\nOutput:\n'.length));
}

test('capabilityExtension forwards its fixed config to the installed Codemode executor', { timeout: 20000 }, async () => {
  const { pi, definitions } = registrationFixture();
  const config = { ...DEFAULT_HARNESS_CONFIG,
    codemode: { memoryLimitBytes: 8 * 1024 * 1024, defaultMaxOutputTokens: 2 } };
  capabilityExtension(pi, { discovery: false, config });
  const ctx = {
    tools: [], sessionManager: { getBranch: () => [] }, modelRegistry: {},
  } as unknown as ExtensionToolContext;
  const result = await definitions.get('codemode')!.execute('fixed-config',
    { code: 'return "0123456789ABCDEF";' }, undefined, undefined, ctx);
  assert.match(scriptOutput(result), /omitted middle of line 1/);
  assert.doesNotMatch(scriptOutput(result), /0123456789ABCDEF/);
});

test('configured Codemode memory and output defaults apply per call while script options win', { timeout: 20000 }, async () => {
  const { pi, definitions } = registrationFixture();
  const config = { ...DEFAULT_HARNESS_CONFIG,
    codemode: { memoryLimitBytes: 8 * 1024 * 1024, defaultMaxOutputTokens: 2 } };
  installCapabilityCodemode(pi, () => () => true, () => () => true, () => config);
  const ctx = {
    tools: [], sessionManager: { getBranch: () => [] }, modelRegistry: {},
  } as unknown as ExtensionToolContext;
  const definition = definitions.get('codemode')!;

  const bounded = await definition.execute('bounded-output', { code: 'return "0123456789ABCDEF";' }, undefined, undefined, ctx);
  const text = scriptOutput(bounded);
  assert.match(text, /omitted middle of line 1/);
  assert.doesNotMatch(text, /0123456789ABCDEF/);
  assert.equal(typeof (bounded as { details?: { fullOutputPath?: unknown } }).details?.fullOutputPath, 'string');

  const overridden = await definition.execute('overridden-output',
    { code: '// @options: {"max_output_tokens": 10000}\nreturn "0123456789ABCDEF";' }, undefined, undefined, ctx);
  assert.match(scriptOutput(overridden), /\nOutput:\n0123456789ABCDEF\n?$/);

  const exhausted = await definition.execute('memory-limit',
    { code: '// @options: {"max_output_tokens": 10000}\nreturn "x".repeat(16 * 1024 * 1024).length;' }, undefined, undefined, ctx);
  assert.equal((exhausted as { isError?: boolean }).isError, true);
  assert.match(scriptOutput(exhausted), /out of memory/i);
});

test('Codemode clips text independently of displayed images and their paths', { timeout: 20000 }, async t => {
  const { pi, definitions } = registrationFixture();
  installCapabilityCodemode(pi, () => () => true, () => () => true);
  const ctx = {
    tools: [], sessionManager: { getBranch: () => [] }, modelRegistry: {},
  } as unknown as ExtensionToolContext;
  const rows = Array.from({ length: 2500 }, (_, index) => `row ${index + 1}`).join('\n');
  const gif = 'R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==';
  const result = await definitions.get('codemode')!.execute('line-output',
    { code: `// @options: {"max_output_tokens": ${Number.MAX_SAFE_INTEGER}}\nimage("data:image/gif;base64,${gif}"); return ${JSON.stringify(rows)};` }, undefined, undefined, ctx);
  const label = result.content[1];
  assert.ok(label?.type === 'text');
  const imagePath = /^\[Image saved to (.+) \(image\/gif, /.exec(label.text)?.[1];
  assert.ok(imagePath, label.text);
  t.after(() => rm(imagePath, { force: true }));
  assert.equal((await readFile(imagePath)).toString('base64'), gif);
  assert.deepEqual(result.content[2], { type: 'image', mimeType: 'image/gif', data: gif });
  const output = scriptOutput(result).slice(scriptOutput(result).indexOf('\nOutput:\n') + '\nOutput:\n'.length);
  assert.match(output, /^row 1\n/);
  assert.match(output, /\nrow 2500\n\n\[Full output: /);
  assert.match(output, /\n\.\.\. \[omitted lines 1001-1500\] \.\.\.\n/);
  assert.doesNotMatch(output, /\nrow 1001\n/);
  const fullOutputPath = (result as { details?: { fullOutputPath?: unknown } }).details?.fullOutputPath;
  assert.ok(typeof fullOutputPath === 'string');
  t.after(() => rm(path.dirname(fullOutputPath), { recursive: true, force: true }));
  assert.equal(await readFile(fullOutputPath, 'utf8'), rows, 'the full text is saved before clipping');
});

test('Codemode owns accumulated model usage without mutating the producer', { timeout: 20000 }, async () => {
  const { pi, definitions } = registrationFixture();
  installCapabilityCodemode(pi, () => () => true, () => () => true);
  const classifier = { provider: 'fake-provider', id: 'fake-classifier', api: 'fake-api', name: 'Fake classifier' };
  // The injected registry owns this object; accumulation must not add into it.
  const producerUsage = {
    input: 2, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 3,
    reasoning: 1,
    cost: { input: 0.002, output: 0.001, cacheRead: 0, cacheWrite: 0, total: 0.003, totalFromProvider: true },
  };
  let classifications = 0;
  const modelRegistry = {
    getModelsOfType: (type: string) => type === 'classifier' ? [classifier] : [],
    getModelOfType: (type: string) => type === 'classifier' ? classifier : undefined,
    classify: async (_model: unknown, _input: unknown, options: { sessionId: string }) => {
      assert.equal(options.sessionId, 'fixture-session');
      classifications += 1;
      return { ...classifier, answers: { ready: { type: 'bool', probability: 1 } }, stopReason: 'stop',
        timestamp: Date.now(), usage: classifications === 1 ? producerUsage : {
          ...producerUsage, reasoning: undefined, imageOutput: 1, cost: { ...producerUsage.cost, totalFromProvider: false },
        } };
    },
  };
  const ctx = {
    tools: [], sessionManager: { getBranch: () => [], getSessionId: () => 'fixture-session' }, modelRegistry,
  } as unknown as ExtensionToolContext;
  const question = "{ state: {}, questions: { ready: { type: 'bool', instructions: 'Ready?', criteria: { true: 'yes', false: 'no' } } } }";
  const result = await definitions.get('codemode')!.execute('usage', { code: `
    const classifier = (await models.getModelsOfType('classifier'))[0];
    await models.classify(classifier, ${question});
    await models.classify(classifier, ${question});
    return 'classified';` }, undefined, undefined, ctx);
  assert.equal(classifications, 2);
  assert.equal(result.usage?.input, 4);
  assert.equal(result.usage?.totalTokens, 6);
  assert.equal(result.usage?.cost.total, 0.006);
  assert.equal(result.usage?.cost.totalFromProvider, false);
  assert.equal(result.usage?.reasoning, 1);
  assert.equal(result.usage?.imageOutput, 1);
  assert.equal(producerUsage.input, 2, 'accumulation must not mutate the registry usage object');
  assert.equal(producerUsage.cost.total, 0.003);
});

test('Codemode forwards image controls and rejects caller-supplied transport options', { timeout: 20000 }, async () => {
  const { pi, definitions } = registrationFixture();
  installCapabilityCodemode(pi, () => () => true, () => () => true);
  const image = { provider: 'fake-provider', id: 'fake-image' };
  const requests: { aspectRatio: string | undefined; size: string | undefined; sessionId: string | undefined }[] = [];
  const ctx = {
    tools: [], sessionManager: { getBranch: () => [], getSessionId: () => 'fixture-session' },
    modelRegistry: {
      getModelOfType: () => image,
      async generateImages(_model: unknown, _context: unknown, options: { aspectRatio?: string; size?: string; sessionId?: string }) {
        requests.push({ aspectRatio: options.aspectRatio, size: options.size, sessionId: options.sessionId });
        return { content: [], stopReason: 'stop' };
      },
    },
  } as unknown as ExtensionToolContext;
  const result = await definitions.get('codemode')!.execute('image-options', { code: `
    const image = { provider: 'fake-provider', id: 'fake-image' };
    await models.generateImages(image, { prompt: 'fixture' }, { aspectRatio: '16:9', size: '2K' });
    try {
      await models.generateImages(image, { prompt: 'fixture' }, { apiKey: 'fake-key' });
    } catch (error) {
      if (String(error).includes('does not accept options.apiKey')) return { rejected: true };
      throw error;
    }
    throw new Error('Transport options were accepted');` }, undefined, undefined, ctx);
  assert.deepEqual(returnedValue(result), { rejected: true });
  assert.deepEqual(requests, [{ aspectRatio: '16:9', size: '2K', sessionId: 'fixture-session' }]);
});

const BIG_PARAMETER_GUIDANCE = `BIG_PARAMETER_GUIDANCE ${'describe the query in detail. '.repeat(40)}`;
const BIG_PROMPT_GUIDELINE = `BIG_PROMPT_GUIDELINE ${'prefer short queries. '.repeat(40)}`;

function bigFixture() {
  const { pi, definitions } = registrationFixture();
  const bigParameters = {
    type: 'object',
    properties: { query: { type: 'string', description: BIG_PARAMETER_GUIDANCE } },
    required: ['query'],
  } as const;
  const bigTool: AgentTool = {
    name: 'big_tool', label: 'Big tool', description: 'Search the big fixture index.',
    parameters: bigParameters, outputSchema: { type: 'object', properties: { hits: { type: 'array', items: { type: 'string' } } } },
    execute: async () => ({ content: [], details: {} }),
  };
  const secondTool: AgentTool = {
    name: 'second_tool', label: 'Second tool', description: 'Read one big fixture document.',
    parameters: { type: 'object', properties: {} }, execute: async () => ({ content: [], details: {} }),
  };
  const namespace = { name: 'fixture_ns', aliases: ['fixture'], description: 'Fixture namespace', instructions: 'FIXTURE_INSTRUCTIONS' };
  for (const tool of [bigTool, secondTool]) {
    definitions.set(tool.name, {
      ...tool, promptGuidelines: [BIG_PROMPT_GUIDELINE], namespace,
    } as unknown as ToolDefinition);
  }
  pi.setActiveTools(['codemode', 'big_tool', 'second_tool']);
  installCapabilityCodemode(pi, () => () => true, () => () => true);
  const ctx = {
    tools: [bigTool, secondTool], sessionManager: { getBranch: () => [] }, modelRegistry: {},
  } as unknown as ExtensionToolContext;
  return { definitions, ctx };
}

test('sandbox ALL_TOOLS is a short plain listing while describe keeps the full declaration', async () => {
  const { definitions, ctx } = bigFixture();
  const result = await definitions.get('codemode')!.execute('catalog', { code: `
    const listed = ALL_TOOLS.map((tool) => ({ name: tool.name, description: tool.description }));
    const full = await describe('big_tool');
    const namespace = await describe('fixture');
    return JSON.stringify({
      listed,
      full,
      namespace,
      hasLegacyDescribeTool: typeof describeTool,
      hasLegacyDescribeNamespace: typeof describeNamespace,
    });
  ` }, undefined, undefined, ctx);
  const value = returnedValue(result) as {
    listed: { name: string; description: string }[];
    full: { kind: string; name: string; declaration: string };
    namespace: {
      kind: string;
      name: string;
      namespace: { name: string; aliases: string[]; description: string; instructions: string };
      tools: string[];
    };
    hasLegacyDescribeTool: string;
    hasLegacyDescribeNamespace: string;
  };
  assert.equal(value.hasLegacyDescribeTool, 'undefined');
  assert.equal(value.hasLegacyDescribeNamespace, 'undefined');
  assert.deepEqual(value.listed.map((tool) => tool.name), ['big_tool', 'second_tool']);
  for (const entry of value.listed) {
    assert.ok(entry.description.length <= 200, `ALL_TOOLS description is long: ${entry.description.length}`);
    assert.doesNotMatch(entry.description, /BIG_PARAMETER_GUIDANCE|BIG_PROMPT_GUIDELINE|declare const tools|properties/);
  }
  assert.equal(value.listed[0]!.description, 'Search the big fixture index.');
  assert.equal(value.listed[1]!.description, 'Read one big fixture document.');

  assert.equal(value.full.kind, 'tool');
  assert.equal(value.full.name, 'big_tool');
  assert.match(value.full.declaration, /Search the big fixture index\./);
  assert.match(value.full.declaration, /declare const tools/);
  assert.match(value.full.declaration, /BIG_PARAMETER_GUIDANCE/);
  assert.match(value.full.declaration, /BIG_PROMPT_GUIDELINE/, 'describe keeps prompt guidelines');

  assert.equal(value.namespace.kind, 'namespace');
  assert.equal(value.namespace.name, 'fixture_ns');
  assert.deepEqual(value.namespace.tools, ['big_tool', 'second_tool']);
  assert.equal(value.namespace.namespace.name, 'fixture_ns');
  assert.equal(value.namespace.namespace.description, 'Fixture namespace');
  assert.doesNotMatch(JSON.stringify(value.namespace), /BIG_PARAMETER_GUIDANCE|declare const tools|properties/,
    'describe(namespace) lists members without their schemas');
});

test('Codemode exposes cancellable sleep without exposing general timer APIs', async () => {
  const { definitions, ctx } = bigFixture();
  const result = await definitions.get('codemode')!.execute('sleep', {
    code: 'await sleep(1); return { hasSleep: typeof sleep, hasTimer: typeof setTimeout };',
  }, undefined, undefined, ctx);
  assert.deepEqual(returnedValue(result), { hasSleep: 'function', hasTimer: 'undefined' });
});

test('Codemode sleep rejects when the script deadline arrives first', async () => {
  const { definitions, ctx } = bigFixture();
  const result = await definitions.get('codemode')!.execute('sleep-deadline', {
    code: '// @options: {"timeout_ms": 5}\nawait sleep(100); return "late";',
  }, undefined, undefined, ctx);
  assert.equal(result.isError, true);
  assert.match(result.content[0]?.type === 'text' ? result.content[0].text : '', /Script failed/);
});

test('Codemode sleep observes caller cancellation', async () => {
  const { definitions, ctx } = bigFixture();
  const controller = new AbortController();
  const running = definitions.get('codemode')!.execute('sleep-abort', {
    code: 'await sleep(100); return "late";',
  }, controller.signal, undefined, ctx);
  setTimeout(() => controller.abort(), 2);
  try {
    const result = await running;
    assert.equal(result.isError, true);
  } catch (error) {
    assert.match(String(error), /Codemode aborted while waiting for a worker|AbortError/);
  }
});

test('unused agent module collisions do not disable Codemode', async () => {
  const agentDir = await mkdtemp(path.join(tmpdir(), 'pi-agent-collision-'));
  const cwd = await mkdtemp(path.join(tmpdir(), 'pi-workspace-collision-'));
  const previous = process.env['PI_CODING_AGENT_DIR'];
  process.env['PI_CODING_AGENT_DIR'] = agentDir;
  try {
    await mkdir(path.join(agentDir, 'codemode-modules'));
    await writeFile(path.join(agentDir, 'codemode-modules', 'big_tool.js'), 'module.exports = {};');
    await writeFile(path.join(agentDir, 'codemode-modules', 'codemode.mjs'), 'module.exports = {};');
    const original = bigFixture();
    const result = await original.definitions.get('codemode')!.execute('collision', { code: 'return 7;' }, undefined, undefined,
      { ...original.ctx, cwd } as unknown as ExtensionToolContext);
    assert.equal(returnedValue(result), 7);
  } finally {
    if (previous === undefined) delete process.env['PI_CODING_AGENT_DIR'];
    else process.env['PI_CODING_AGENT_DIR'] = previous;
    await rm(agentDir, { recursive: true, force: true });
    await rm(cwd, { recursive: true, force: true });
  }
});

test('Codemode imports local and linked agent modules with distinct dependency roots', async () => {
  const agentDir = await mkdtemp(path.join(tmpdir(), 'pi-agent-modules-'));
  const cwd = await mkdtemp(path.join(tmpdir(), 'pi-workspace-'));
  const previous = process.env['PI_CODING_AGENT_DIR'];
  process.env['PI_CODING_AGENT_DIR'] = agentDir;
  try {
    await mkdir(path.join(agentDir, 'codemode-modules'));
    await writeFile(path.join(agentDir, 'codemode-modules', 'fixture.js'), 'module.exports = { value: "from-module" };');
    for (const name of ['first', 'second']) {
      const repo = path.join(agentDir, name);
      await mkdir(repo);
      await writeFile(path.join(repo, 'index.js'), "module.exports = importModule('./helper.js');");
      await writeFile(path.join(repo, 'helper.js'), `module.exports = { value: "${name}", fail() { throw Error("failed"); } };`);
      await symlink(path.join(repo, 'index.js'), path.join(agentDir, 'codemode-modules', `${name}.js`));
    }
    const { pi, definitions } = registrationFixture();
    installCapabilityCodemode(pi, () => () => true, () => () => true);
    const ctx = { cwd, tools: [], sessionManager: { getBranch: () => [] }, modelRegistry: {} } as unknown as ExtensionToolContext;
    const result = await definitions.get('codemode')!.execute('module', {
      code: `
        const first = importModule("first"), second = importModule("second");
        let stack;
        try { second.fail(); } catch (error) { stack = error.stack; }
        return { values: [importModule("fixture").value, first.value, second.value], stack };
      `,
    }, undefined, undefined, ctx);
    const { values, stack } = returnedValue(result) as { values: string[]; stack: string };
    assert.deepEqual(values, ['from-module', 'first', 'second']);
    assert.match(stack, /harness-module:@agent-external\/second\/helper\.js:1:/);
    assert.ok(!stack.includes(agentDir));
  } finally {
    if (previous === undefined) delete process.env['PI_CODING_AGENT_DIR'];
    else process.env['PI_CODING_AGENT_DIR'] = previous;
    await rm(agentDir, { recursive: true, force: true });
    await rm(cwd, { recursive: true, force: true });
  }
});

test('Codemode unified describe returns discriminated tools, namespaces, and modules', async () => {
  const agentDir = await mkdtemp(path.join(tmpdir(), 'pi-agent-describe-'));
  const cwd = await mkdtemp(path.join(tmpdir(), 'pi-workspace-describe-'));
  const previous = process.env['PI_CODING_AGENT_DIR'];
  process.env['PI_CODING_AGENT_DIR'] = agentDir;
  try {
    await mkdir(path.join(agentDir, 'codemode-modules'));
    await writeFile(path.join(agentDir, 'codemode-modules', 'fixture-module.js'), 'module.exports = { value: "module" };');
    const original = bigFixture();
    const result = await original.definitions.get('codemode')!.execute('describe-unified', { code: `
      return JSON.stringify({
        tool: await describe('big_tool'),
        namespace: await describe('fixture'),
        module: await describe('fixture-module'),
        apiTool: await api('big_tool'),
        apiModule: await api('fixture-module'),
        apiModuleSearch: await api({ query: 'fixture-module' }),
        scopedSearch: await api({ query: 'fixture-module', namespace: 'fixture' }),
        apiMixed: await api('fixture-module', 'big_tool'),
      });
    ` }, undefined, undefined, { ...original.ctx, cwd } as unknown as ExtensionToolContext);
    const value = returnedValue(result) as {
      tool: { kind: string; name: string; declaration: string };
      namespace: { kind: string; name: string; tools: string[] };
      module: { kind: string; name: string; sourceKind: string };
      apiTool: string;
      apiModule: string;
      apiModuleSearch: string;
      scopedSearch: string;
      apiMixed: string;
    };
    assert.equal(value.tool.kind, 'tool');
    assert.equal(value.tool.name, 'big_tool');
    assert.match(value.tool.declaration, /Search the big fixture index/);
    assert.equal(value.namespace.kind, 'namespace');
    assert.equal(value.namespace.name, 'fixture_ns');
    assert.deepEqual(value.namespace.tools, ['big_tool', 'second_tool']);
    assert.deepEqual(value.module, { kind: 'module', name: 'fixture-module', sourceKind: 'agent' });
    assert.match(value.apiTool, /tools\.big_tool/);
    assert.match(value.apiModule, /importModule\("fixture-module"\)/);
    assert.match(value.apiModuleSearch, /importModule\("fixture-module"\)/);
    assert.doesNotMatch(value.scopedSearch, /importModule\(/, 'preset modules do not belong to tool namespaces');
    assert.match(value.apiMixed, /importModule\("fixture-module"\)/);
    assert.match(value.apiMixed, /tools\.big_tool/);
  } finally {
    if (previous === undefined) delete process.env['PI_CODING_AGENT_DIR'];
    else process.env['PI_CODING_AGENT_DIR'] = previous;
    await rm(agentDir, { recursive: true, force: true });
    await rm(cwd, { recursive: true, force: true });
  }
});

test('a running sandbox keeps its tool snapshot and the next call sees newly activated tools', async () => {
  const { pi, definitions } = registrationFixture();
  let gateStarted = false;
  let releaseGate!: () => void;
  const gate = new Promise<void>((resolve) => { releaseGate = resolve; });
  const gateTool: AgentTool = {
    name: 'gate', label: 'Gate', description: 'Hold the script open.',
    parameters: { type: 'object', properties: {} }, execute: async () => ({ content: [], details: {} }),
  };
  const lateTool: AgentTool = {
    name: 'late_tool', label: 'Late tool', description: 'Activated while a script runs.',
    parameters: { type: 'object', properties: {} }, execute: async () => ({ content: [], details: {} }),
  };
  const ctxTools = [gateTool];
  const ctx = {
    tools: ctxTools, sessionManager: { getBranch: () => [] }, modelRegistry: {},
    executeTool: async () => {
      gateStarted = true;
      await gate;
      return { toolCall: { id: 'gate-call' }, isError: false, result: { content: [{ type: 'text', text: 'released' }], details: {} } };
    },
  } as unknown as ExtensionToolContext;
  pi.setActiveTools(['codemode', 'gate']);
  installCapabilityCodemode(pi, () => () => true, () => () => true);
  const definition = definitions.get('codemode')!;
  const code = 'await tools.gate({}); return JSON.stringify(ALL_TOOLS.map((tool) => tool.name));';
  const running = definition.execute('snapshot', { code }, undefined, undefined, ctx);
  try {
    await waitFor(() => gateStarted);
    ctxTools.push(lateTool);
    pi.setActiveTools(['codemode', 'gate', 'late_tool']);
  } finally {
    releaseGate();
  }
  const during = (returnedValue(await running) as string[]).sort();
  assert.deepEqual(during, ['gate'], 'the running sandbox keeps its own tool snapshot');

  const next = (returnedValue(await definition.execute('next', { code }, undefined, undefined, ctx)) as string[]).sort();
  assert.deepEqual(next, ['gate', 'late_tool'], 'the next Codemode call sees the newly activated tool');
});

test('codemode reach claims no servers instead of every active tool', () => {
  const { pi, definitions } = registrationFixture();
  pi.setActiveTools(['codemode', 'mcp__fixture_server__inspect', 'read']);
  installCapabilityCodemode(pi, () => () => true, () => () => true);
  const reachesTools = definitions.get('codemode')!.reachesTools!;
  for (const code of [
    'return ALL_TOOLS.map((tool) => tool.name);',
    'return await describe("mcp__fixture_server__inspect");',
    'return await describe("fixture_server");',
    'return await api("mcp__fixture_server__inspect");',
    'return await tools.mcp__fixture_server__inspect({});',
  ]) {
    const reach = reachesTools({ code });
    assert.notEqual(reach, 'all');
    assert.ok(Array.isArray(reach) && !reach.includes('mcp__fixture_server__inspect'), 'no all-active enumeration');
    assert.deepEqual(reach, [], `lookup script must not wait for MCP servers: ${code}`);
  }
});
