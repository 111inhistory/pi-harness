import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import test from 'node:test';
import type { AgentTool } from '@earendil-works/pi-agent-core';
import {
  initTheme,
  type ExtensionAPI,
  type ExtensionContext,
  type ExtensionToolContext,
  type PendingNamespace,
  type Theme,
  type ToolDefinition,
} from '@earendil-works/pi-coding-agent';
import { Container, visibleWidth } from '@earendil-works/pi-tui';
import capabilityExtension from '../../src/capability/extension.ts';
import { installCapabilityCodemode } from '../../src/capability/codemode.ts';
import { installNativeDiscoveryBoundary } from '../../src/capability/native-discovery.ts';
import { codemodeRenderers } from '../../src/capability/codemode-renderer.ts';
import { capabilityHost } from './support/capability-host.ts';
import { setCapabilityParent } from '../../src/capability/scope.ts';
import { TOOL_BASE_RECORD, TOOL_BLACKLIST_RECORD, TOOL_DYNAMIC_RECORD } from '../../src/capability/tool-access.ts';
import {
  createMcpSurfaceLedger,
  publishMcpSurfaceLedger,
  recordMcpConfigServers,
} from '../../src/capability/tool-surface.ts';
import { DEFAULT_HARNESS_CONFIG } from '../../src/harness-config.ts';
import { waitFor } from '../../test-support/async.ts';

type EventHandler = (event: never, ctx: ExtensionContext) => unknown;

function createHostHarness(options: { mode?: 'on' | 'only'; branch?: unknown[]; cwd?: string; trusted?: boolean } = {}) {
  const definitions = new Map<string, ToolDefinition>();
  const handlers = new Map<string, EventHandler[]>();
  const entries: { type: string; customType: string; data?: unknown }[] = [...(options.branch ?? [])] as {
    type: string;
    customType: string;
    data?: unknown;
  }[];
  const registry: ToolDefinition[] = [];
  let active: string[] = [];
  let mode: 'on' | 'only' = options.mode ?? 'on';
  let pending: PendingNamespace[] = [];
  const listeners = new Map<string, Set<(data: unknown) => void>>();

  const pi = {
    registerTool(tool: ToolDefinition) {
      definitions.set(tool.name, tool);
      const idx = registry.findIndex((entry) => entry.name === tool.name);
      if (idx >= 0) registry[idx] = tool;
      else registry.push(tool);
    },
    registerCommand() {},
    on(event: string, handler: EventHandler) {
      handlers.set(event, [...(handlers.get(event) ?? []), handler]);
      return () => {};
    },
    events: {
      emit(event: string, data?: unknown) {
        for (const listener of listeners.get(event) ?? []) listener(data);
      },
      on(event: string, listener: (data: unknown) => void) {
        const set = listeners.get(event) ?? new Set();
        set.add(listener);
        listeners.set(event, set);
        return () => { set.delete(listener); };
      },
    },
    getSettings: () => ({ codemode: { mode } }),
    getActiveTools: () => [...active],
    setActiveTools(names: string[]) { active = [...names]; },
    getAllTools: () => [...registry],
    getPendingNamespaces: () => pending,
    appendEntry(customType: string, data?: unknown) {
      entries.push({ type: 'custom', customType, data });
    },
  } as unknown as ExtensionAPI;

  const sessionManager = {
    getBranch: () => entries,
    getSessionId: () => 'host-acceptance-session',
  };

  const makeCtx = (): ExtensionToolContext => {
    const ctx = {
      cwd: options.cwd ?? '/tmp/project',
      tools: registry as unknown as AgentTool[],
      sessionManager,
      modelRegistry: {},
      isProjectTrusted: () => options.trusted ?? true,
      ui: { notify() {}, addAutocompleteProvider() {} },
      executeTool: async (name: string, args: unknown, execOpts?: { signal?: AbortSignal; parentToolCallId?: string }) => {
        const parentToolCallId = execOpts?.parentToolCallId ?? activeInvocationId;
        for (const handler of handlers.get('tool_call') ?? []) {
          const verdict = await handler({ toolName: name, input: args ?? {}, parentToolCallId } as never, ctx);
          if (verdict && typeof verdict === 'object' && 'block' in verdict && (verdict as { block?: boolean }).block) {
            return {
              toolCall: { id: `blocked-${name}` },
              isError: true,
              result: { content: [{ type: 'text', text: String((verdict as { reason?: string }).reason ?? 'blocked') }], details: {} },
            };
          }
        }
        const tool = registry.find((entry) => entry.name === name);
        if (!tool) {
          return {
            toolCall: { id: `missing-${name}` },
            isError: true,
            result: { content: [{ type: 'text', text: `Unknown tool ${name}` }], details: {} },
          };
        }
        const result = await tool.execute(`nested-${name}`, (args ?? {}) as never, execOpts?.signal, undefined, ctx);
        return { toolCall: { id: `call-${name}` }, isError: false, result };
      },
    } as unknown as ExtensionToolContext;
    return ctx;
  };

  let activeInvocationId: string | undefined;

  const emit = async (event: string, payload: unknown, ctx = makeCtx()): Promise<unknown> => {
    let last: unknown;
    for (const handler of handlers.get(event) ?? []) {
      const result = await handler(payload as never, ctx);
      if (result !== undefined) last = result;
    }
    return last;
  };

  const runToolCallBoundary = async (toolName: string, input: Record<string, unknown> = {}, parentToolCallId?: string) =>
    emit('tool_call', { toolName, input, parentToolCallId }, makeCtx());

  const runCodemode = async (toolCallId: string, code: string, signal?: AbortSignal) => {
    const def = definitions.get('codemode');
    assert.ok(def, 'codemode tool must be registered');
    const prev = activeInvocationId;
    activeInvocationId = toolCallId;
    try {
      return await def.execute(toolCallId, { code }, signal, undefined, makeCtx());
    } finally {
      activeInvocationId = prev;
    }
  };

  const startTurn = async () => {
    const payload = {
      systemPromptOptions: {
        skills: [] as unknown[],
        selectedTools: [...active],
        sections: {} as Record<string, string | undefined>,
      },
    };
    await emit('before_agent_start', payload, makeCtx());
    return payload;
  };

  return {
    pi,
    definitions,
    entries,
    registry,
    setMode(next: 'on' | 'only') { mode = next; },
    setPending(next: PendingNamespace[]) { pending = next; },
    makeCtx,
    emit,
    runToolCallBoundary,
    runCodemode,
    startTurn,
  };
}

function scriptText(result: unknown): string {
  const content = (result as { content?: { type: string; text?: string }[] }).content ?? [];
  return content.filter((part) => part.type === 'text').map((part) => part.text ?? '').join('\n');
}

function scriptJson<T>(result: unknown): T {
  const text = scriptText(result);
  assert.doesNotMatch(text, /Script error/, text);
  const idx = text.lastIndexOf('\nOutput:\n');
  assert.notEqual(idx, -1, text);
  return JSON.parse(text.slice(idx + '\nOutput:\n'.length)) as T;
}

function isBlocked(verdict: unknown): verdict is { block: true; reason?: string } {
  return typeof verdict === 'object' && verdict !== null && (verdict as { block?: unknown }).block === true;
}

test('saveImage requires native write in the script snapshot and rechecks current eligibility', async t => {
  const cwd = await mkdtemp(path.join(tmpdir(), 'pi-save-admission-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const host = createHostHarness({ cwd, mode: 'only' });
  capabilityExtension(host.pi, { discovery: false, config: DEFAULT_HARNESS_CONFIG });
  const base = ['codemode', 'change_access'];
  const writable = [...base, 'write'];
  const write = {
    name: 'write', label: 'write', description: 'Write text', sourceInfo: { source: 'builtin' },
    parameters: { type: 'object' as const, properties: {} },
    execute: async () => assert.fail('saveImage must not execute text write'),
  };
  host.pi.registerTool(write);
  let change: () => void;
  host.pi.registerTool({
    name: 'change_access', label: 'change', description: 'Change access during a script',
    parameters: { type: 'object', properties: {} },
    async execute() { change(); return { content: [], details: {} }; },
  });
  const save = (name: string) => `return await saveImage(${JSON.stringify(`${name}.gif`)}, {
    type: 'image', mimeType: 'image/gif', data: 'R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw=='
  });`;
  const denied = async (name: string, action: () => void) => {
    change = action;
    const result = await host.runCodemode(name, `await tools.change_access({}); ${save(name)}`);
    assert.match(scriptText(result), /saveImage.*built-in write/);
  };
  host.pi.setActiveTools(base);
  await denied('late', () => host.pi.setActiveTools(writable));
  const next = await host.runCodemode('next', save('next'));
  assert.equal(scriptJson<{ path: string }>(next).path, path.join(cwd, 'next.gif'));
  const relative = path.relative(process.cwd(), path.join(cwd, 'no-cwd'));
  const noCwd = await host.definitions.get('codemode')!.execute('no-cwd', { code: save(relative) },
    undefined, undefined, { ...host.makeCtx(), cwd: '' });
  assert.match(scriptText(noCwd), /saveImage.*session cwd/);
  await denied('disabled', () => host.pi.setActiveTools(base));
  host.pi.setActiveTools(writable);
  await denied('replaced', () => host.pi.registerTool({ ...write, sourceInfo: { source: 'extension' } } as ToolDefinition));
  host.pi.registerTool(write);
  const parent = createHostHarness();
  await denied('scope', () => setCapabilityParent(host.pi, parent.pi, ['write']));
  setCapabilityParent(host.pi, parent.pi);
  await denied('blacklist', () => host.pi.appendEntry(TOOL_BLACKLIST_RECORD, { version: 1, add: ['write'] }));
  assert.deepEqual(await readdir(cwd), ['next.gif']);
});

test('Probe 1: surface matrix enforced at both top-level tool_call and Codemode nested execution', async () => {
  const host = createHostHarness({
    mode: 'on',
    branch: [
      { type: 'custom', customType: TOOL_BASE_RECORD, data: { version: 1, baseline: [], load: ['mcp://cm_srv'], add: ['mcp__cm_srv__run'] } },
    ],
  });
  const ledger = createMcpSurfaceLedger();
  recordMcpConfigServers(ledger, [{ name: 'cm_srv', config: { exposure: 'codemode' } }]);
  publishMcpSurfaceLedger(host.pi, ledger);
  capabilityExtension(host.pi, { discovery: false, config: DEFAULT_HARNESS_CONFIG });

  const registerSimple = (
    name: string,
    exposure: 'model-only' | 'codemode' | 'direct' | 'deferred' | 'hidden',
    namespace?: { name: string; aliases?: string[] },
  ) => {
    host.pi.registerTool({
      name,
      label: name,
      description: `${name} description`,
      exposure,
      ...(namespace ? { namespace } : {}),
      parameters: { type: 'object', properties: {} },
      execute: async () => ({ content: [{ type: 'text', text: `OK:${name}` }], details: {} }),
    } as unknown as ToolDefinition);
  };

  registerSimple('direct_only_tool', 'model-only');
  registerSimple('ext_codemode_tool', 'codemode');
  // Pi maps MCP codemode -> deferred; Harness ledger restores codemode-only.
  registerSimple('mcp__cm_srv__run', 'deferred', { name: 'mcp__cm_srv', aliases: ['cm_srv'] });
  registerSimple('direct_both_tool', 'direct');
  registerSimple('deferred_both_tool', 'deferred');
  registerSimple('hidden_tool', 'hidden');

  const allTestTools = [
    'codemode',
    'direct_only_tool',
    'ext_codemode_tool',
    'mcp__cm_srv__run',
    'direct_both_tool',
    'deferred_both_tool',
    'hidden_tool',
  ];
  host.pi.setActiveTools(allTestTools);
  await host.emit('session_start', {});

  // 1) codemode.mode === 'on'
  assert.equal(await host.runToolCallBoundary('direct_only_tool'), undefined, 'direct-only passes top-level');
  assert.equal(await host.runToolCallBoundary('direct_both_tool'), undefined, 'both(direct) passes top-level in on mode');
  assert.equal(await host.runToolCallBoundary('deferred_both_tool'), undefined, 'both(deferred) passes top-level in on mode');
  assert.equal(isBlocked(await host.runToolCallBoundary('hidden_tool')), true, 'hidden blocked top-level');

  for (const cmOnly of ['ext_codemode_tool', 'mcp__cm_srv__run']) {
    const verdict = await host.runToolCallBoundary(cmOnly);
    assert.equal(isBlocked(verdict), true, `${cmOnly} blocked top-level`);
    if (isBlocked(verdict)) {
      assert.match(verdict.reason ?? '', /Codemode/i);
      assert.doesNotMatch(verdict.reason ?? '', /\bexposure\b|"direct"|"deferred"/i);
    }
  }

  const nestedOn = await host.runCodemode('cm-on', `
    const toolKeys = Object.keys(tools);
    const directOnlyPresent = toolKeys.includes('direct_only_tool') ? 'present' : 'undefined';
    const hiddenPresent = toolKeys.includes('hidden_tool') ? 'present' : 'undefined';
    let directOnlyThrew = false;
    try { await tools.direct_only_tool({}); } catch { directOnlyThrew = true; }
    let hiddenThrew = false;
    try { await tools.hidden_tool({}); } catch { hiddenThrew = true; }
    const [extCm, mcpCm, dirBoth, defBoth] = await Promise.all([
      tools.ext_codemode_tool({}),
      tools.mcp__cm_srv__run({}),
      tools.direct_both_tool({}),
      tools.deferred_both_tool({}),
    ]);
    return JSON.stringify({ directOnlyPresent, hiddenPresent, directOnlyThrew, hiddenThrew, extCm, mcpCm, dirBoth, defBoth });
  `);
  const parsedOn = scriptJson<Record<string, unknown>>(nestedOn);
  assert.equal(parsedOn.directOnlyPresent, 'undefined', 'direct-only is omitted from sandbox tools');
  assert.equal(parsedOn.hiddenPresent, 'undefined', 'hidden is omitted from sandbox tools');
  assert.equal(parsedOn.directOnlyThrew, true, 'direct-only throws if called from sandbox');
  assert.equal(parsedOn.hiddenThrew, true, 'hidden throws if called from sandbox');
  assert.equal(parsedOn.extCm, 'OK:ext_codemode_tool');
  assert.equal(parsedOn.mcpCm, 'OK:mcp__cm_srv__run');
  assert.equal(parsedOn.dirBoth, 'OK:direct_both_tool');
  assert.equal(parsedOn.defBoth, 'OK:deferred_both_tool');

  // Even if direct-only or hidden is passed into tool_call with an active Codemode token, it is blocked.
  let directOnlyNestedBlocked = false;
  let hiddenNestedBlocked = false;
  host.pi.registerTool({
    name: 'nested_token_probe',
    label: 'probe',
    description: 'probe',
    exposure: 'codemode',
    parameters: { type: 'object', properties: {} },
    execute: async () => {
      directOnlyNestedBlocked = isBlocked(await host.runToolCallBoundary('direct_only_tool', {}, 'cm-probe'));
      hiddenNestedBlocked = isBlocked(await host.runToolCallBoundary('hidden_tool', {}, 'cm-probe'));
      return { content: [{ type: 'text', text: 'probed' }], details: {} };
    },
  } as unknown as ToolDefinition);
  host.pi.setActiveTools([...allTestTools, 'nested_token_probe']);
  await host.runCodemode('cm-probe', 'return await tools.nested_token_probe({});');
  assert.equal(directOnlyNestedBlocked, true, 'direct-only blocked at Codemode nested boundary');
  assert.equal(hiddenNestedBlocked, true, 'hidden blocked at Codemode nested boundary');

  // 2) codemode.mode === 'only' with codemode active
  host.setMode('only');
  assert.equal(await host.runToolCallBoundary('direct_only_tool'), undefined, 'direct-only stays top-level callable in only mode');
  assert.equal(await host.runToolCallBoundary('deferred_both_tool'), undefined, 'deferred stays top-level callable in only mode');
  const directInOnly = await host.runToolCallBoundary('direct_both_tool');
  assert.equal(isBlocked(directInOnly), true, 'direct becomes codemode-only when codemode.mode === only and codemode is active');
  if (isBlocked(directInOnly)) {
    assert.match(directInOnly.reason ?? '', /Codemode/i);
    assert.doesNotMatch(directInOnly.reason ?? '', /\bexposure\b|"direct"|"deferred"/i);
  }
  const nestedOnly = await host.runCodemode('cm-only', `
    return JSON.stringify({
      dirBoth: await tools.direct_both_tool({}),
      defBoth: await tools.deferred_both_tool({}),
      extCm: await tools.ext_codemode_tool({}),
      mcpCm: await tools.mcp__cm_srv__run({}),
    });
  `);
  assert.deepEqual(scriptJson(nestedOnly), {
    dirBoth: 'OK:direct_both_tool',
    defBoth: 'OK:deferred_both_tool',
    extCm: 'OK:ext_codemode_tool',
    mcpCm: 'OK:mcp__cm_srv__run',
  });

  // 3) codemode inactive -> direct_both_tool is top-level callable again even in only mode
  host.pi.setActiveTools(allTestTools.filter((name) => name !== 'codemode'));
  assert.equal(await host.runToolCallBoundary('direct_both_tool'), undefined,
    'inactive codemode leaves direct_both_tool top-level callable');
});

test('Probe 3: active Codemode invocation token rejects non-Codemode nested calls and expired tokens', async () => {
  const host = createHostHarness();
  capabilityExtension(host.pi, { discovery: false, config: DEFAULT_HARNESS_CONFIG });

  let nonCodemodeVerdict: unknown;
  let concurrentNonCodemodeVerdict: unknown;

  host.pi.registerTool({
    name: 'codemode_only_tool',
    label: 'codemode_only_tool',
    description: 'Script-only tool',
    exposure: 'codemode',
    parameters: { type: 'object', properties: {} },
    execute: async () => {
      // While cm-active is executing, another non-Codemode parentToolCallId is still rejected.
      concurrentNonCodemodeVerdict = await host.runToolCallBoundary('codemode_only_tool', {}, 'other-tool-call');
      return { content: [{ type: 'text', text: 'SCRIPT_OK' }], details: {} };
    },
  } as unknown as ToolDefinition);

  host.pi.registerTool({
    name: 'other_tool',
    label: 'other_tool',
    description: 'Another tool trying to invoke codemode-only tool',
    exposure: 'model-only',
    parameters: { type: 'object', properties: {} },
    execute: async (id: string, _args: unknown, _signal: AbortSignal | undefined, _update: unknown, ctx: ExtensionToolContext) => {
      nonCodemodeVerdict = await ctx.executeTool('codemode_only_tool', {}, { parentToolCallId: id } as never);
      return { content: [{ type: 'text', text: 'OTHER_DONE' }], details: {} };
    },
  } as unknown as ToolDefinition);

  host.pi.setActiveTools(['codemode', 'codemode_only_tool', 'other_tool']);
  await host.emit('session_start', {});

  // Non-Codemode tool attempting nested execution must be blocked.
  const otherOutcome = await host.makeCtx().executeTool('other_tool', {});
  assert.equal(otherOutcome.isError, false);
  assert.equal((nonCodemodeVerdict as { isError?: boolean })?.isError, true,
    'non-Codemode nested call must be blocked');

  // Active Codemode invocation succeeds with its own token while non-Codemode token stays blocked.
  const cmResult = await host.runCodemode('cm-active', 'return await tools.codemode_only_tool({});');
  assert.match(scriptText(cmResult), /\nOutput:\nSCRIPT_OK\n?$/);
  assert.equal(isBlocked(concurrentNonCodemodeVerdict), true,
    'non-Codemode parentToolCallId remains blocked even while a Codemode invocation is active');

  // Reusing the finished Codemode toolCallId must be blocked.
  assert.equal(isBlocked(await host.runToolCallBoundary('codemode_only_tool', {}, 'cm-active')), true,
    'finished Codemode token cannot authorize later calls');
});

test('Probe 4: api() and describe() enforce admission and deterministic resource name priority', async () => {
  const cwd = await mkdtemp(path.join(tmpdir(), 'pi-probe4-'));
  const agentDir = path.join(cwd, 'agent');
  const prevAgentDir = process.env['PI_CODING_AGENT_DIR'];
  process.env['PI_CODING_AGENT_DIR'] = agentDir;
  try {
    await mkdir(path.join(agentDir, 'codemode-modules'), { recursive: true });
    // Collides with core tool `capability` (core must win) and with extension `shared_mod` (agent module must win).
    await writeFile(path.join(agentDir, 'codemode-modules', 'capability.js'),
      '/** Agent shadow of capability */\nmodule.exports = { shadow: true };');
    await writeFile(path.join(agentDir, 'codemode-modules', 'shared_mod.js'),
      '/** Agent shared module */\nmodule.exports = { source: "agent" };');

    const host = createHostHarness({
      cwd,
      branch: [
        {
          type: 'custom',
          customType: TOOL_BASE_RECORD,
          data: {
            version: 1,
            baseline: [],
            load: ['mcp://srv_zfirst', 'mcp://srv_second', 'mcp://srv_ext_collide'],
            add: ['mcp__srv_zfirst__ping', 'mcp__srv_second__pong', 'mcp__srv_ext_collide__op'],
          },
        },
        {
          type: 'custom',
          customType: TOOL_BLACKLIST_RECORD,
          data: { version: 1, add: ['blacklisted_tool'] },
        },
      ],
    });
    const ledger = createMcpSurfaceLedger();
    recordMcpConfigServers(ledger, [
      { name: 'srv_zfirst', config: { exposure: 'codemode' } },
      { name: 'srv_second', config: { exposure: 'codemode' } },
      { name: 'srv_ext_collide', config: { exposure: 'codemode' } },
    ]);
    publishMcpSurfaceLedger(host.pi, ledger);
    capabilityExtension(host.pi, { discovery: false, config: DEFAULT_HARNESS_CONFIG });

    let extensionSharedCalls = 0;
    const reg = (
      name: string,
      exposure: 'model-only' | 'codemode' | 'direct' | 'deferred' | 'hidden',
      namespace?: { name: string; aliases?: string[]; description?: string },
      execute?: () => Promise<{ content: { type: 'text'; text: string }[]; details: Record<string, never> }>,
    ) => {
      host.pi.registerTool({
        name,
        label: name,
        description: `${name} desc`,
        exposure,
        ...(namespace ? { namespace } : {}),
        parameters: { type: 'object', properties: {} },
        execute: execute ?? (async () => ({ content: [{ type: 'text', text: name }], details: {} })),
      } as unknown as ToolDefinition);
    };

    // Extension collides with agent module `shared_mod` -> agent module wins.
    reg('shared_mod', 'codemode', undefined, async () => {
      extensionSharedCalls++;
      return { content: [{ type: 'text', text: 'extension-shared-called' }], details: {} };
    });
    // Extension owns namespace `ext_ns` -> MCP namespace claiming alias `ext_ns` loses.
    reg('ext_tool', 'codemode', { name: 'ext_ns', aliases: ['ext_alias'], description: 'Extension ns' });
    reg('srv_zfirst__ping', 'direct');
    // Register srv_second BEFORE srv_zfirst to prove config order (not registration order) decides collision.
    reg('mcp__srv_second__pong', 'deferred', { name: 'mcp__srv_second', aliases: ['dup_alias'], description: 'Second MCP' });
    reg('mcp__srv_zfirst__ping', 'deferred', { name: 'mcp__srv_zfirst', aliases: ['dup_alias'], description: 'First MCP' });
    reg('mcp__srv_ext_collide__op', 'deferred', { name: 'mcp__srv_ext_collide', aliases: ['ext_ns'], description: 'Colliding MCP' });
    reg('direct_only', 'model-only');
    reg('hidden_tool', 'hidden');
    reg('inactive_tool', 'codemode');
    reg('inactive_deferred', 'deferred');
    reg('blacklisted_tool', 'codemode');

    host.pi.setActiveTools([
      'codemode',
      'capability',
      'shared_mod',
      'ext_tool',
      'srv_zfirst__ping',
      'mcp__srv_second__pong',
      'mcp__srv_zfirst__ping',
      'mcp__srv_ext_collide__op',
      'direct_only',
      'hidden_tool',
      'blacklisted_tool',
    ]);
    await host.emit('session_start', {});

    const turn = await host.startTurn();
    const section = turn.systemPromptOptions.sections['codemode'] ?? '';
    assert.doesNotMatch(section, /direct_only|hidden_tool|blacklisted_tool|inactive_tool|inactive_deferred/,
      'inactive or denied extension tools never appear in the Codemode prompt section');
    assert.doesNotMatch(section, /shared_mod/, 'agent module shadows the same-name extension tool in the prompt');
    assert.match(section, /ext_tool/, 'active extension tools stay in the prompt');

    const result = await host.runCodemode('probe4', `
      let sharedCallBlocked = false;
      try { await tools.shared_mod({}); } catch { sharedCallBlocked = true; }
      let secondCallBlocked = false;
      try { await tools.mcp__srv_second__pong({}); } catch { secondCallBlocked = true; }
      let collideCallBlocked = false;
      try { await tools.mcp__srv_ext_collide__op({}); } catch { collideCallBlocked = true; }
      return JSON.stringify({
        cap: await describe('capability'),
        shared: await describe('shared_mod'),
        sharedApi: await api('shared_mod'),
        sharedListed: ALL_TOOLS.some((tool) => tool.name === 'shared_mod'),
        sharedInTools: 'shared_mod' in tools,
        sharedCallBlocked,
        sharedModule: importModule('shared_mod').source,
        listed: ALL_TOOLS.map((tool) => tool.name),
        inactiveDeferred: await describe('inactive_deferred'),
        secondCallBlocked,
        collideCallBlocked,
        extNs: await describe('ext_ns'),
        dupAlias: await describe('dup_alias'),
        srvSecond: await describe('mcp__srv_second'),
        srvSecondTool: await describe('mcp__srv_second__pong'),
        srvExtCollide: await describe('mcp__srv_ext_collide'),
        directOnly: await describe('direct_only'),
        hidden: await describe('hidden_tool'),
        inactive: await describe('inactive_tool'),
        blacklisted: await describe('blacklisted_tool'),
        apiDirect: await api('direct_only'),
        apiBlacklisted: await api('blacklisted_tool'),
        exactExt: await api('srv_zfirst__ping'),
        exactMcp: await api('mcp__srv_zfirst__ping'),
        apiCap: await api('capability'),
      });
    `);
    const out = scriptJson<{
      cap: unknown;
      shared: { kind: string; name: string; sourceKind: string };
      sharedApi: string;
      sharedListed: boolean;
      sharedInTools: boolean;
      sharedCallBlocked: boolean;
      sharedModule: string;
      listed: string[];
      inactiveDeferred: unknown;
      secondCallBlocked: boolean;
      collideCallBlocked: boolean;
      extNs: { kind: string; name: string };
      dupAlias: { kind: string; name: string };
      srvSecond: unknown;
      srvSecondTool: unknown;
      srvExtCollide: unknown;
      directOnly: unknown;
      hidden: unknown;
      inactive: unknown;
      blacklisted: unknown;
      apiDirect: string;
      apiBlacklisted: string;
      exactExt: string;
      exactMcp: string;
      apiCap: string;
    }>(result);

    assert.equal(out.cap, undefined, 'core tool capability blocks colliding agent module without becoming Codemode-callable');
    assert.match(out.exactExt, /tools\.srv_zfirst__ping/);
    assert.doesNotMatch(out.exactExt, /tools\.mcp__srv_zfirst__ping/);
    assert.match(out.exactMcp, /tools\.mcp__srv_zfirst__ping/);
    assert.doesNotMatch(out.exactMcp, /tools\.srv_zfirst__ping/);
    assert.doesNotMatch(out.apiCap, /importModule\("capability"\)/);
    assert.equal(out.shared.kind, 'module', 'agent module keeps priority over extension tool');
    assert.equal(out.shared.sourceKind, 'agent');
    assert.match(out.sharedApi, /importModule\("shared_mod"\)/);
    assert.equal(out.sharedListed, false, 'shadowed extension tool is not advertised in ALL_TOOLS');
    assert.equal(out.sharedInTools, false, 'shadowed extension tool is not injected into the sandbox');
    assert.equal(out.sharedCallBlocked, true, 'shadowed extension tool cannot be called from Codemode');
    assert.equal(out.sharedModule, 'agent', 'the winning agent module stays importable');
    assert.equal(extensionSharedCalls, 0, 'the shadowed extension execute never runs');
    assert.equal(out.inactiveDeferred, undefined);
    assert.equal(out.secondCallBlocked, true, 'rejected colliding MCP namespace is not callable in the sandbox');
    assert.equal(out.collideCallBlocked, true, 'MCP namespace colliding with extension namespace is not callable in the sandbox');
    assert.ok(!out.listed.includes('shared_mod'));
    assert.ok(!out.listed.includes('mcp__srv_second__pong'));
    assert.ok(!out.listed.includes('mcp__srv_ext_collide__op'));
    assert.ok(out.listed.includes('ext_tool'));
    assert.ok(out.listed.includes('mcp__srv_zfirst__ping'));
    assert.equal(out.extNs.kind, 'namespace', 'extension namespace keeps priority over MCP namespace');
    assert.equal(out.extNs.name, 'ext_ns');
    assert.equal(out.srvExtCollide, undefined, 'MCP namespace colliding with extension namespace is rejected');
    assert.equal(out.dupAlias.kind, 'namespace');
    assert.equal(out.dupAlias.name, 'mcp__srv_zfirst', 'first MCP in config order wins colliding alias over earlier-registered second MCP');
    assert.equal(out.srvSecond, undefined, 'lower-priority colliding MCP namespace is rejected without renaming');
    assert.equal(out.srvSecondTool, undefined);
    assert.equal(out.directOnly, undefined);
    assert.equal(out.hidden, undefined);
    assert.equal(out.inactive, undefined);
    assert.equal(out.blacklisted, undefined);
    assert.match(out.apiDirect, /nothing matches|no namespace or tool/i);
    assert.match(out.apiBlacklisted, /nothing matches|no namespace or tool/i);
  } finally {
    if (prevAgentDir === undefined) delete process.env['PI_CODING_AGENT_DIR'];
    else process.env['PI_CODING_AGENT_DIR'] = prevAgentDir;
    await rm(cwd, { recursive: true, force: true });
  }
});

test('registered Harness tools keep priority over same-name agent modules', async () => {
  const cwd = await mkdtemp(path.join(tmpdir(), 'pi-harness-tool-module-'));
  const agentDir = path.join(cwd, 'agent');
  const prevAgentDir = process.env['PI_CODING_AGENT_DIR'];
  process.env['PI_CODING_AGENT_DIR'] = agentDir;
  try {
    await mkdir(path.join(agentDir, 'codemode-modules'), { recursive: true });
    await writeFile(path.join(agentDir, 'codemode-modules', 'job_send.js'), 'module.exports = { source: "module" };');
    await writeFile(path.join(agentDir, 'codemode-modules', 'job_key.js'), 'module.exports = { source: "module" };');

    const host = createHostHarness({ cwd });
    capabilityExtension(host.pi, { discovery: false, config: DEFAULT_HARNESS_CONFIG });
    host.pi.registerTool({
      name: 'job_send',
      label: 'job_send',
      description: 'Send input to a Shell Job',
      exposure: 'codemode',
      parameters: { type: 'object', properties: {} },
      execute: async () => ({ content: [{ type: 'text', text: 'HARNESS_JOB_SEND' }], details: {} }),
    } as unknown as ToolDefinition);
    host.pi.setActiveTools(['codemode', 'job_send']);
    await host.emit('session_start', {});

    const result = await host.runCodemode('harness-tool', `
      return JSON.stringify({
        desc: await describe('job_send'),
        api: await api('job_send'),
        listed: ALL_TOOLS.map((tool) => tool.name),
        output: await tools.job_send({}),
      });
    `);
    const out = scriptJson<{
      desc: { kind: string; name: string };
      api: string;
      listed: string[];
      output: string;
    }>(result);
    assert.equal(out.desc.kind, 'tool', 'registered Harness tool stays the catalog entry');
    assert.equal(out.desc.name, 'job_send');
    assert.match(out.api, /tools\.job_send/);
    assert.doesNotMatch(out.api, /importModule\("job_send"\)/);
    assert.ok(out.listed.includes('job_send'));
    assert.equal(out.output, 'HARNESS_JOB_SEND');

    await assert.rejects(
      host.runCodemode('harness-tool-shadowed', 'return JSON.stringify({ source: importModule("job_send").source });'),
      { code: 'module_not_found' },
      'agent module cannot shadow the registered Harness tool',
    );
    const unregistered = await host.runCodemode('harness-tool-unregistered', 'return JSON.stringify({ source: importModule("job_key").source });');
    assert.deepEqual(scriptJson(unregistered), { source: 'module' },
      'unregistered Harness-owned name remains available to an agent module');
  } finally {
    if (prevAgentDir === undefined) delete process.env['PI_CODING_AGENT_DIR'];
    else process.env['PI_CODING_AGENT_DIR'] = prevAgentDir;
    await rm(cwd, { recursive: true, force: true });
  }
});

test('module catalog collision decisions govern named imports but keep relative files', async () => {
  const cwd = await mkdtemp(path.join(tmpdir(), 'pi-module-catalog-'));
  const agentDir = path.join(cwd, 'agent');
  const prevAgentDir = process.env['PI_CODING_AGENT_DIR'];
  process.env['PI_CODING_AGENT_DIR'] = agentDir;
  try {
    await mkdir(path.join(agentDir, 'codemode-modules'), { recursive: true });
    const writeModule = (name: string, source: string) =>
      writeFile(path.join(agentDir, 'codemode-modules', name), source);
    await writeModule('Foo.mjs', 'module.exports = { name: "Foo" };');
    await writeModule('foo.js', 'module.exports = { name: "foo" };');
    await writeModule('foo-bar.js', 'module.exports = { name: "foo-bar" };');
    await writeModule('foo_bar.js', 'module.exports = { name: "foo_bar" };');
    await writeModule('uses_upper.js', 'module.exports = { name: importModule("Foo").name };');
    await writeModule('uses_lower.js', 'module.exports = { name: importModule("foo").name };');
    await writeModule('rel_user.js', [
      'const dash = importModule("./foo-bar.js");',
      'const underscore = importModule("./foo_bar.js");',
      'module.exports = { dash: dash.name, underscore: underscore.name };',
    ].join('\n'));

    const host = createHostHarness({ cwd });
    capabilityExtension(host.pi, { discovery: false, config: DEFAULT_HARNESS_CONFIG });
    host.pi.setActiveTools(['codemode']);
    await host.emit('session_start', {});

    const lookup = await host.runCodemode('module-lookup', `
      return JSON.stringify([(await describe("foo")).name, (await describe("foo-bar")).name]);
    `);
    const [caseWinner, formattedWinner] = scriptJson<[string, string]>(lookup);
    for (const [winner, a, b] of [[caseWinner, 'Foo', 'foo'], [formattedWinner, 'foo-bar', 'foo_bar']] as const) {
      assert.ok(winner === a || winner === b);
      const loser = winner === a ? b : a;
      const run = (id: string) => host.runCodemode(id, `return JSON.stringify(importModule("${id}").name);`);
      assert.equal(scriptJson(await run(winner)), winner);
      await assert.rejects(run(loser), { code: 'module_not_found' });
      if (winner === caseWinner) {
        assert.equal(scriptJson(await run(winner === 'Foo' ? 'uses_upper' : 'uses_lower')), winner);
        await assert.rejects(run(loser === 'Foo' ? 'uses_upper' : 'uses_lower'), { code: 'module_not_found' });
      }
    }

    const relative = await host.runCodemode('module-relative', `
      const mod = importModule("rel_user");
      return JSON.stringify({ dash: mod.dash, underscore: mod.underscore });
    `);
    assert.deepEqual(scriptJson(relative), { dash: 'foo-bar', underscore: 'foo_bar' },
      'relative dependencies still resolve as files regardless of catalog name rejection');
  } finally {
    if (prevAgentDir === undefined) delete process.env['PI_CODING_AGENT_DIR'];
    else process.env['PI_CODING_AGENT_DIR'] = prevAgentDir;
    await rm(cwd, { recursive: true, force: true });
  }
});

test('Probe 5: pending namespace api() waits, unpermitted pending is invisible, and generation invalidation aborts pending wait + store', async () => {
  const host = createHostHarness({
    branch: [
      { type: 'custom', customType: TOOL_BASE_RECORD, data: { version: 1, baseline: ['codemode'], load: ['mcp://docs', 'mcp://slow'] } },
    ],
  });
  capabilityExtension(host.pi, { discovery: false, config: DEFAULT_HARNESS_CONFIG });
  host.pi.setActiveTools(['codemode']);

  let resolveDocs!: () => void;
  const docsReady = new Promise<void>((resolve) => { resolveDocs = resolve; });
  const neverResolves = new Promise<void>(() => {});

  host.setPending([
    { namespace: { name: 'mcp__docs', aliases: ['docs'], description: 'Docs server' }, ready: docsReady },
    { namespace: { name: 'mcp__unpermitted', aliases: ['unpermitted'], description: 'Unpermitted server' }, ready: neverResolves },
    { namespace: { name: 'mcp__slow', aliases: ['slow'], description: 'Slow server' }, ready: neverResolves },
  ]);
  await host.emit('session_start', {});

  const turn = await host.startTurn();
  const section = turn.systemPromptOptions.sections['codemode'] ?? '';
  assert.match(section, /docs/);
  assert.doesNotMatch(section, /unpermitted/);

  setTimeout(() => {
    host.pi.registerTool({
      name: 'mcp__docs__find',
      label: 'Find docs',
      description: 'Search docs',
      exposure: 'deferred',
      namespace: { name: 'mcp__docs', aliases: ['docs'], description: 'Docs server' },
      parameters: { type: 'object', properties: { q: { type: 'string' } } },
      execute: async () => ({ content: [{ type: 'text', text: 'DOCS_FOUND' }], details: {} }),
    } as unknown as ToolDefinition);
    resolveDocs();
  }, 15);

  const settled = await host.runCodemode('p5-wait', `
    const docsApi = await api('docs');
    const unpermittedDesc = await describe('unpermitted');
    const unpermittedApi = await api('unpermitted');
    let unpermittedCallBlocked = false;
    try {
      await tools.mcp__unpermitted__ping({});
    } catch {
      unpermittedCallBlocked = true;
    }
    return JSON.stringify({ docsApi, unpermittedDesc, unpermittedApi, unpermittedCallBlocked });
  `);
  const parsed = scriptJson<{
    docsApi: string;
    unpermittedDesc: unknown;
    unpermittedApi: string;
    unpermittedCallBlocked: boolean;
  }>(settled);
  assert.match(parsed.docsApi, /mcp__docs__find/);
  assert.equal(parsed.unpermittedDesc, undefined);
  assert.match(parsed.unpermittedApi, /nothing matches|no namespace or tool/i);
  assert.equal(parsed.unpermittedCallBlocked, true);

  // Generation invalidation aborts pending wait and prevents late store() writes.
  const storeCountBefore = host.entries.filter((entry) => entry.customType === 'codemode-store').length;
  const startedAt = performance.now();
  const pendingRun = host.runCodemode('p5-gen', `
    store('late_pending', true);
    await api('slow');
    return 'should-not-finish';
  `);
  setTimeout(() => { void host.emit('session_before_tree', {}); }, 20);
  const abortedResult = await pendingRun;
  assert.ok(performance.now() - startedAt < 5000, 'generation invalidation aborted pending wait promptly');
  assert.equal(abortedResult.isError, true);
  assert.equal(
    host.entries.filter((entry) => entry.customType === 'codemode-store').length,
    storeCountBefore,
    'aborted pending wait must not commit store() writes',
  );
});

test('pending settlement admits pre-registered members, freezes ordinary tools and filters errors', async () => {
  const host = createHostHarness({
    branch: [
      { type: 'custom', customType: TOOL_BASE_RECORD, data: { version: 1, baseline: ['codemode'], load: ['mcp://docs'] } },
      { type: 'custom', customType: TOOL_BLACKLIST_RECORD, data: { version: 1, add: ['mcp__docs__secret'] } },
    ],
  });
  capabilityExtension(host.pi, { discovery: false, config: DEFAULT_HARNESS_CONFIG });

  let resolveDocs!: () => void;
  const docsReady = new Promise<void>((resolve) => { resolveDocs = resolve; });
  let lateCalls = 0;
  let secretCalls = 0;
  host.pi.registerTool({
    name: 'gate',
    label: 'gate',
    description: 'Release pending server and activate an unrelated tool',
    exposure: 'direct',
    parameters: { type: 'object', properties: {} },
    execute: async () => {
      host.pi.registerTool({
        name: 'late_tool',
        label: 'Late tool',
        description: 'Activated while the script is running',
        exposure: 'direct',
        parameters: { type: 'object', properties: {} },
        execute: async () => {
          lateCalls++;
          return { content: [{ type: 'text', text: 'LATE' }], details: {} };
        },
      } as unknown as ToolDefinition);
      host.pi.setActiveTools(['codemode', 'gate', 'late_tool']);
      resolveDocs();
      return { content: [{ type: 'text', text: 'GATE_OK' }], details: {} };
    },
  } as unknown as ToolDefinition);
  host.pi.setActiveTools(['codemode', 'gate']);
  host.setPending([{
    namespace: { name: 'mcp__docs', aliases: ['docs'], description: 'Docs server' },
    ready: docsReady,
  }]);
  await host.emit('session_start', {});

  // Pi registers these deferred tools before resolving the pending namespace.
  // Start in that gap and settle deterministically through the gate tool.
  host.pi.registerTool({
    name: 'mcp__docs__search',
    label: 'Search docs',
    description: 'Search docs',
    exposure: 'deferred',
    namespace: { name: 'mcp__docs', aliases: ['docs'], description: 'Docs server' },
    parameters: { type: 'object', properties: {} },
    execute: async () => ({ content: [{ type: 'text', text: 'DOCS_SEARCH_OK' }], details: {} }),
  } as unknown as ToolDefinition);
  host.pi.registerTool({
    name: 'mcp__docs__secret',
    label: 'Secret docs',
    description: 'Secret docs',
    exposure: 'deferred',
    namespace: { name: 'mcp__docs', aliases: ['docs'], description: 'Docs server' },
    parameters: { type: 'object', properties: {} },
    execute: async () => {
      secretCalls++;
      return { content: [{ type: 'text', text: 'SECRET' }], details: {} };
    },
  } as unknown as ToolDefinition);

  const result = await host.runCodemode('pending-freeze', `
    const before = ALL_TOOLS.map((tool) => tool.name);
    const lateBefore = 'late_tool' in tools;
    const gateOut = await tools.gate({});
    const after = ALL_TOOLS.map((tool) => tool.name);
    const lateInTools = 'late_tool' in tools;
    const lateDescribe = await describe('late_tool');
    const docsDescribe = await describe('docs');
    const docsApi = await api('docs');
    const searchOut = await tools.mcp__docs__search({});
    let missingMessage = '';
    try { await tools.mcp__docs__missing({}); } catch (error) { missingMessage = error.message; }
    let secretBlocked = false;
    let secretMessage = '';
    try { await tools.mcp__docs__secret({}); } catch (error) { secretBlocked = true; secretMessage = error.message; }
    return JSON.stringify({ before, gateOut, after, lateBefore, lateInTools, lateDescribe, docsDescribe, docsApi, searchOut, missingMessage, secretBlocked, secretMessage });
  `);
  const out = scriptJson<{
    before: string[];
    gateOut: string;
    after: string[];
    lateBefore: boolean;
    lateInTools: boolean;
    lateDescribe: unknown;
    docsDescribe: { kind: string; name: string; namespace: { pending?: boolean }; tools: string[] };
    docsApi: string;
    searchOut: string;
    missingMessage: string;
    secretBlocked: boolean;
    secretMessage: string;
  }>(result);

  assert.equal(out.gateOut, 'GATE_OK');
  assert.ok(!out.before.includes('mcp__docs__search'), 'inactive pending tool is not an ordinary tool');
  assert.deepEqual(out.after, out.before, 'ordinary sandbox tools stay frozen after pending settlement');
  assert.equal(out.lateBefore, false);
  assert.equal(out.lateInTools, false, 'unrelated mid-script activation never enters the running sandbox');
  assert.equal(out.lateDescribe, undefined, 'unrelated mid-script activation never enters the running discovery catalog');
  assert.equal(out.docsDescribe.kind, 'namespace');
  assert.equal(out.docsDescribe.namespace.pending, undefined, 'settled pending namespace stops being connecting');
  assert.deepEqual(out.docsDescribe.tools, ['mcp__docs__search'], 'only admitted newly ready members populate the settled namespace');
  assert.match(out.docsApi, /mcp__docs__search/);
  assert.doesNotMatch(out.docsApi, /mcp__docs__secret/);
  assert.equal(out.searchOut, 'DOCS_SEARCH_OK');
  assert.match(out.missingMessage, /has no such tool/);
  assert.match(out.missingMessage, /mcp__docs__search/);
  assert.doesNotMatch(out.missingMessage, /mcp__docs__secret/, 'pending errors never list blacklisted registry tools');
  assert.equal(out.secretBlocked, true);
  assert.doesNotMatch(out.secretMessage, /not available in this session/, 'pending errors never resolve against unfiltered ctx.tools');
  assert.match(out.secretMessage, /has no such tool/);
  assert.match(out.secretMessage, /Its tools: mcp__docs__search$/);
  assert.equal(secretCalls, 0);
  assert.equal(lateCalls, 0);
});

test('module preflight rejects unauthorized or shadowed dependencies without observing MCP readiness', async (t) => {
  const cwd = await mkdtemp(path.join(tmpdir(), 'pi-module-admission-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const namespace = { name: 'mcp__my_srv', aliases: ['my-srv'], description: 'Pending server' };
  const cases = [
    { trusted: false, reason: /trusted project/ },
    { ban: 'mcp://my-srv', reason: /blacklisted/ },
    { denied: 'mcp://my-srv', reason: /denied by session scope/ },
    { shadow: true, reason: /shadowed/ },
    { ban: 'mcp__my_srv__find', ref: 'tool://mcp__my_srv__find', reason: /blacklisted/ },
    { ban: 'sibling', reason: /sibling.*blacklisted/ },
  ];
  for (const entry of cases) {
    const host = createHostHarness({ cwd, trusted: entry.trusted ?? true });
    if (entry.denied) setCapabilityParent(host.pi, createHostHarness().pi, [entry.denied]);
    capabilityExtension(host.pi, { discovery: false, config: DEFAULT_HARNESS_CONFIG });
    for (const name of ['sibling', 'my-srv']) {
      host.pi.registerTool({
        name, label: name, description: name,
        parameters: { type: 'object', properties: {} },
        execute: async () => ({ content: [], details: {} }),
      } as unknown as ToolDefinition);
    }
    host.pi.setActiveTools(entry.shadow ? ['codemode', 'my-srv'] : ['codemode']);
    await host.emit('session_start', {});
    if (entry.ban) host.pi.appendEntry(TOOL_BLACKLIST_RECORD, { version: 1, add: [entry.ban] });
    let observed = false;
    const ready = Promise.resolve();
    host.setPending([{ namespace, get ready() { observed = true; return ready; } }]);
    await writeFile(path.join(cwd, 'job.js'),
      `/**\n * @requires ${entry.ref ?? 'mcp://my-srv'}\n * @requires tool://sibling\n */`);
    await assert.rejects(host.runCodemode('blocked', 'importModule("./job.js");'), entry.reason);
    assert.equal(observed, false);
    assert.ok(!host.entries.some(({ customType }) => customType === TOOL_DYNAMIC_RECORD));
  }
});

test('module preparation waits for required MCP servers and admits only current eligible members', async (t) => {
  const cwd = await mkdtemp(path.join(tmpdir(), 'pi-module-ready-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  await writeFile(path.join(cwd, 'batch.js'), '/** @requires mcp://docs */\nmodule.exports = () => tools.mcp.docs.find({});');
  const code = 'return importModule("./batch.js")();';
  const host = createHostHarness({ cwd, mode: 'only' });
  const parent = createHostHarness();
  setCapabilityParent(host.pi, parent.pi, ['mcp__docs__denied']);
  capabilityExtension(host.pi, { discovery: false, config: DEFAULT_HARNESS_CONFIG });
  host.pi.setActiveTools(['codemode']);
  await host.emit('session_start', {});
  const namespace = { name: 'mcp__docs', aliases: ['docs'], description: 'Docs server' };
  const records = () => host.entries.filter(({ customType }) => customType === TOOL_DYNAMIC_RECORD);
  let ready!: () => void;
  host.setPending([{ namespace, ready: new Promise<void>((resolve) => { ready = resolve; }) }]);
  const controller = new AbortController();
  const cancelled = host.runCodemode('cancel', code, controller.signal);
  controller.abort();
  await assert.rejects(cancelled, /aborted/);
  await assert.rejects(host.runCodemode('deadline', '// @options: {"timeout_ms": 10}\n' + code), /deadline|timed out/);
  const previous = host.runCodemode('old', code);
  await host.emit('session_before_tree', {});
  await assert.rejects(previous, /aborted/);
  for (const member of ['find', 'denied', 'blocked']) {
    host.pi.registerTool({
      name: 'mcp__docs__' + member, label: member, description: member, namespace, exposure: 'deferred',
      parameters: { type: 'object', properties: {} },
      execute: async () => ({ content: [{ type: 'text', text: 'FOUND' }], details: {} }),
    } as unknown as ToolDefinition);
  }
  host.setPending([{ namespace, ready: Promise.resolve() }]);
  const revoked = host.runCodemode('revoked', code);
  host.setPending([]);
  setCapabilityParent(host.pi, parent.pi, ['mcp://docs']);
  await assert.rejects(revoked, /denied by session scope/);
  assert.equal(records().length, 0);
  setCapabilityParent(host.pi, parent.pi, ['mcp__docs__denied']);
  host.setPending([{ namespace, ready: Promise.resolve() }]);
  const reconnect = host.runCodemode('reconnect', code);
  host.setPending([{ namespace, ready: Promise.resolve() }]);
  await assert.rejects(reconnect, /connection changed/);
  assert.equal(records().length, 0);
  host.setPending([{ namespace, ready: Promise.reject(new Error('private transport detail')) }]);
  await assert.rejects(host.runCodemode('failed', code), /batch\.js:1:5.*MCP connection failed\.$/);
  let finish!: () => void;
  host.setPending([{ namespace, ready: new Promise<void>((resolve) => { finish = resolve; }) }]);
  const current = host.runCodemode('current', code);
  assert.equal(records().length, 0, 'pre-registered members still wait for readiness');
  host.pi.appendEntry(TOOL_BLACKLIST_RECORD, { version: 1, add: ['mcp__docs__blocked'] });
  host.setPending([]);
  ready();
  finish();
  const result = await current;
  assert.match(scriptText(result), /Output:\nFOUND/);
  assert.deepEqual(host.pi.getActiveTools(), ['codemode', 'mcp__docs__find']);
  assert.equal(records().length, 1, 'no late activation from invalidated attempts');
});

test('module preflight rejects unavailable tools before writing and retains a selection after SDK refusal', async (t) => {
  const cwd = await mkdtemp(path.join(tmpdir(), 'pi-module-refusal-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const host = createHostHarness({ cwd });
  capabilityExtension(host.pi, { discovery: false, config: DEFAULT_HARNESS_CONFIG });
  for (const [name, exposure] of [['valid', 'direct'], ['native', 'model-only']] as const) {
    host.pi.registerTool({
      name, label: name, description: name, exposure, parameters: { type: 'object', properties: {} },
      execute: async () => ({ content: [], details: {} }),
    } as unknown as ToolDefinition);
  }
  host.pi.setActiveTools(['codemode']);
  await host.emit('session_start', {});
  const file = path.join(cwd, 'job.js');
  const run = () => host.runCodemode('preflight', 'return importModule("./job.js");');
  const records = () => host.entries.filter(({ customType }) => customType === TOOL_DYNAMIC_RECORD);
  for (const [name, reason] of [['native', /not callable/], ['unknown', /not registered/]] as const) {
    await writeFile(file, `/**\n * @requires tool://valid\n * @requires tool://${name}\n */`);
    await assert.rejects(run(), reason);
    assert.equal(records().length, 0);
  }
  await writeFile(file, '/** @requires tool://valid */\nthrow new Error("must not run");');
  host.pi.setActiveTools = () => { throw new Error('private host detail'); };
  await assert.rejects(run(), /SDK activation failed; recorded selections are retained\.$/);
  assert.equal(records().length, 1);
  assert.deepEqual(host.pi.getActiveTools(), ['codemode']);
});

test('Probe 6 & 8: workspace modules obey branch, blacklist, surface, subagent scope, and report error lines', async () => {
  const cwd = await mkdtemp(path.join(tmpdir(), 'pi-probe6-8-'));
  try {
    await mkdir(path.join(cwd, 'workflows'), { recursive: true });
    await writeFile(path.join(cwd, 'workflows', 'helper.js'), [
      'module.exports = {',
      '  callTool(fn, arg) { return fn(arg); },',
      '};',
    ].join('\n'));
    await writeFile(path.join(cwd, 'workflows', 'main.js'), [
      "const helper = importModule('./helper.js');",
      'module.exports = {',
      '  async runAllowed() { return await helper.callTool(tools.allowed_tool, {}); },',
      '  async runBlacklisted() { return await tools.blacklisted_tool({}); },',
      '  async runDirectOnly() { return await tools.direct_only_tool({}); },',
      '  async runScopedDenied() { return await tools.scoped_tool({}); },',
      '  failHere() {',
      '    throw new Error("MODULE_BOOM");',
      '  },',
      '};',
    ].join('\n'));

    const host = createHostHarness({
      cwd,
      branch: [
        { type: 'custom', customType: TOOL_BLACKLIST_RECORD, data: { version: 1, add: ['blacklisted_tool'] } },
      ],
    });
    capabilityExtension(host.pi, { discovery: false, config: DEFAULT_HARNESS_CONFIG });
    for (const [name, exposure] of [
      ['allowed_tool', 'direct'],
      ['blacklisted_tool', 'direct'],
      ['direct_only_tool', 'model-only'],
      ['scoped_tool', 'codemode'],
    ] as const) {
      host.pi.registerTool({
        name,
        label: name,
        description: name,
        exposure,
        parameters: { type: 'object', properties: {} },
        execute: async () => ({ content: [{ type: 'text', text: `OK:${name}` }], details: {} }),
      } as unknown as ToolDefinition);
    }
    host.pi.setActiveTools(['codemode', 'allowed_tool', 'blacklisted_tool', 'direct_only_tool', 'scoped_tool']);
    await host.emit('session_start', {});

    const res = await host.runCodemode('p6-8', `
      const mod = importModule('./workflows/main.js');
      const allowed = await mod.runAllowed();
      let blacklistedDenied = false;
      try { await mod.runBlacklisted(); } catch { blacklistedDenied = true; }
      let directOnlyDenied = false;
      try { await mod.runDirectOnly(); } catch { directOnlyDenied = true; }
      let stack = '';
      try { mod.failHere(); } catch (error) { stack = String(error && error.stack || error); }
      return JSON.stringify({ allowed, blacklistedDenied, directOnlyDenied, stack });
    `);
    const out = scriptJson<{ allowed: string; blacklistedDenied: boolean; directOnlyDenied: boolean; stack: string }>(res);
    assert.equal(out.allowed, 'OK:allowed_tool');
    assert.equal(out.blacklistedDenied, true, 'imported module cannot bypass branch blacklist');
    assert.equal(out.directOnlyDenied, true, 'imported module cannot call direct-only tool');
    assert.match(out.stack, /harness-module:\.\/workflows\/main\.js:8/);
    assert.doesNotMatch(out.stack, /<input>:/);
    assert.equal(out.stack.includes(cwd), false, 'caught module stack must not leak the workspace path');

    const failed = await host.runCodemode('p6-8-uncaught', `
      const mod = importModule('./workflows/main.js');
      mod.failHere();
    `);
    assert.equal(failed.isError, true);
    const failedText = scriptText(failed);
    assert.match(failedText, /Script error: MODULE_BOOM/);
    assert.match(failedText, /harness-module:\.\/workflows\/main\.js:8/);
    assert.equal(failedText.includes(cwd), false, 'module error output must not leak the workspace path');

    // Subagent scope denial enforced inside imported workspace module.
    const child = createHostHarness({ cwd });
    setCapabilityParent(child.pi, host.pi, ['scoped_tool']);
    capabilityExtension(child.pi, { discovery: false, config: DEFAULT_HARNESS_CONFIG });
    for (const [name, exposure] of [
      ['allowed_tool', 'direct'],
      ['scoped_tool', 'codemode'],
    ] as const) {
      child.pi.registerTool({
        name,
        label: name,
        description: name,
        exposure,
        parameters: { type: 'object', properties: {} },
        execute: async () => ({ content: [{ type: 'text', text: `OK:${name}` }], details: {} }),
      } as unknown as ToolDefinition);
    }
    child.pi.setActiveTools(['codemode', 'allowed_tool', 'scoped_tool']);
    await child.emit('session_start', {});
    const childRes = await child.runCodemode('p8-child', `
      const mod = importModule('./workflows/main.js');
      const allowed = await mod.runAllowed();
      let scopedDenied = false;
      try { await mod.runScopedDenied(); } catch { scopedDenied = true; }
      return JSON.stringify({ allowed, scopedDenied });
    `);
    assert.deepEqual(scriptJson(childRes), { allowed: 'OK:allowed_tool', scopedDenied: true });
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test('Probe 6b: caught and uncaught module errors report nested virtual frames and preserve main lines', async () => {
  const cwd = await mkdtemp(path.join(tmpdir(), 'pi-probe6b-'));
  try {
    await mkdir(path.join(cwd, 'workflows'), { recursive: true });
    await writeFile(path.join(cwd, 'workflows', 'helper.js'), [
      'module.exports = {',
      '  syncFail() {',
      '    throw new Error("SYNC_HELPER");',
      '  },',
      '  async asyncFail() {',
      '    throw new Error("ASYNC_HELPER");',
      '  },',
      '};',
    ].join('\n'));
    await writeFile(path.join(cwd, 'workflows', 'main.js'), [
      "const helper = importModule('./helper.js');",
      'module.exports = {',
      '  runSync() { return helper.syncFail(); },',
      '  async runAsync() { return await helper.asyncFail(); },',
      '};',
    ].join('\n'));

    const host = createHostHarness({ cwd });
    capabilityExtension(host.pi, { discovery: false, config: DEFAULT_HARNESS_CONFIG });
    host.pi.setActiveTools(['codemode']);
    await host.emit('session_start', {});

    for (const [method, message, helperLine, mainLine] of [
      ['runSync', 'SYNC_HELPER', 3, 3],
      ['runAsync', 'ASYNC_HELPER', 6, 4],
    ] as const) {
      for (const caught of [false, true]) {
        const result = await host.runCodemode(`nested-${method}-${caught}`, `
          const mod = importModule('./workflows/main.js');
          try { await mod.${method}(); } catch (error) { ${caught ? 'return error.stack;' : 'throw error;'} }
        `);
        assert.equal(result.isError === true, !caught);
        const text = scriptText(result);
        if (!caught) assert.ok(text.includes(`Script error: ${message}`));
        assert.ok(text.includes(`harness-module:./workflows/helper.js:${helperLine}:`), text);
        assert.ok(text.includes(`harness-module:./workflows/main.js:${mainLine}:`), text);
        assert.match(text, /codemode\.js:3:/);
        assert.doesNotMatch(text, /<input>:/);
        assert.equal(text.includes(cwd), false, 'module error output must not leak the workspace path');
        for (const match of text.matchAll(/codemode\.js:(\d+)/g)) {
          assert.ok(Number(match[1]) <= 3, `runtime frame leaked into model output: ${match[0]}`);
        }
      }
    }

    const mainFailure = await host.runCodemode('p6b-main', `
      importModule('./workflows/main.js');
      throw new Error('MAIN_AFTER_MODULE');
    `);
    assert.equal(mainFailure.isError, true);
    const mainText = scriptText(mainFailure);
    assert.match(mainText, /Script error: MAIN_AFTER_MODULE/);
    assert.match(mainText, /codemode\.js:3/);
    assert.doesNotMatch(mainText, /harness-module:/);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test('Probe 9: sleep(ms) aborts immediately on generation invalidation (session_before_tree and session_shutdown)', async () => {
  for (const event of ['session_before_tree', 'session_shutdown'] as const) {
    const host = createHostHarness();
    capabilityExtension(host.pi, { discovery: false, config: DEFAULT_HARNESS_CONFIG });
    host.pi.setActiveTools(['codemode']);
    await host.emit('session_start', {});

    const startedAt = performance.now();
    const running = host.runCodemode(`p9-${event}`, 'await sleep(60000); return "late";');
    setTimeout(() => { void host.emit(event, event === 'session_shutdown' ? { reason: 'quit' } : {}); }, 15);
    const result = await running;
    const elapsed = performance.now() - startedAt;
    assert.ok(elapsed < 5000, `${event} must abort sleep immediately (took ${elapsed}ms)`);
    assert.equal(result.isError, true);
  }
});

test('Probe 10: store()/load() commits only on success and stays isolated across branches and subagents', async () => {
  const cwd = await mkdtemp(path.join(tmpdir(), 'pi-probe10-'));
  try {
    const host = createHostHarness({ cwd });
    capabilityExtension(host.pi, { discovery: false, config: DEFAULT_HARNESS_CONFIG });
    host.pi.setActiveTools(['codemode']);
    await host.emit('session_start', {});

    // 1. Success commits.
    const okRes = await host.runCodemode('p10-ok', 'store("k1", { ok: true }); return load("k1");');
    assert.deepEqual(scriptJson(okRes), { ok: true });
    const countAfterOk = host.entries.filter((e) => e.customType === 'codemode-store').length;
    assert.equal(countAfterOk, 1);

    // 2. Runtime error, timeout, cancellation, and module load error must NOT commit.
    const errRes = await host.runCodemode('p10-err', 'store("bad_err", 1); throw new Error("boom");');
    assert.equal(errRes.isError, true);

    const timeoutRes = await host.runCodemode('p10-to', '// @options: {"timeout_ms": 10}\nstore("bad_to", 1); await sleep(500); return 1;');
    assert.equal(timeoutRes.isError, true);

    const controller = new AbortController();
    const cancelPromise = host.runCodemode('p10-cancel', 'store("bad_cancel", 1); await sleep(5000); return 1;', controller.signal);
    setTimeout(() => controller.abort(), 15);
    await cancelPromise.catch(() => {});

    await assert.rejects(
      host.runCodemode('p10-mod', 'store("bad_mod", 1); importModule("./missing.js"); return 1;'),
      { code: 'module_not_found' },
    );

    assert.equal(host.entries.filter((e) => e.customType === 'codemode-store').length, 1,
      'failed/timed-out/aborted/module-error runs must not write codemode-store');

    const checkRes = await host.runCodemode('p10-check', `
      return JSON.stringify({
        k1: load("k1"),
        err: load("bad_err"),
        to: load("bad_to"),
        cancel: load("bad_cancel"),
        mod: load("bad_mod"),
      });
    `);
    assert.deepEqual(scriptJson(checkRes), { k1: { ok: true } });

    // 3. Branch and subagent isolation.
    const siblingBranch = createHostHarness({ cwd, branch: [] });
    capabilityExtension(siblingBranch.pi, { discovery: false, config: DEFAULT_HARNESS_CONFIG });
    siblingBranch.pi.setActiveTools(['codemode']);
    await siblingBranch.emit('session_start', {});
    assert.deepEqual(scriptJson(await siblingBranch.runCodemode('p10-sib', 'return JSON.stringify({ k1: load("k1") });')), {});

    const child = createHostHarness({ cwd, branch: [] });
    setCapabilityParent(child.pi, host.pi);
    capabilityExtension(child.pi, { discovery: false, config: DEFAULT_HARNESS_CONFIG });
    child.pi.setActiveTools(['codemode']);
    await child.emit('session_start', {});
    assert.deepEqual(scriptJson(await child.runCodemode('p10-child', 'return JSON.stringify({ k1: load("k1") });')), {});
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test('Probe 11: JSDoc module summary surfaces via api()/describe() while source stays out of prompt and describe()', async () => {
  const cwd = await mkdtemp(path.join(tmpdir(), 'pi-probe11-'));
  const agentDir = path.join(cwd, 'agent');
  const prevAgentDir = process.env['PI_CODING_AGENT_DIR'];
  process.env['PI_CODING_AGENT_DIR'] = agentDir;
  try {
    await mkdir(path.join(agentDir, 'codemode-modules'), { recursive: true });
    await writeFile(path.join(agentDir, 'codemode-modules', 'cua_helper.js'), [
      '/** Capture and normalize desktop screenshots. */',
      'const INTERNAL_SECRET_BODY_MARKER = "never-expose-module-source";',
      'module.exports = { marker() { return INTERNAL_SECRET_BODY_MARKER; } };',
    ].join('\n'));

    const host = createHostHarness({ cwd });
    capabilityExtension(host.pi, { discovery: false, config: DEFAULT_HARNESS_CONFIG });
    host.pi.setActiveTools(['codemode']);
    await host.emit('session_start', {});

    const turn = await host.startTurn();
    const section = turn.systemPromptOptions.sections['codemode'] ?? '';
    assert.doesNotMatch(section, /INTERNAL_SECRET_BODY_MARKER|never-expose-module-source/);

    const res = await host.runCodemode('probe11', `
      return JSON.stringify({
        desc: await describe('cua_helper'),
        apiText: await api('cua_helper'),
      });
    `);
    const out = scriptJson<{
      desc: { kind: string; name: string; sourceKind: string; description?: string };
      apiText: string;
    }>(res);
    assert.deepEqual(out.desc, {
      kind: 'module',
      name: 'cua_helper',
      sourceKind: 'agent',
      description: 'Capture and normalize desktop screenshots.',
    });
    assert.match(out.apiText, /Capture and normalize desktop screenshots\./);
    assert.match(out.apiText, /importModule\("cua_helper"\)/);
    assert.doesNotMatch(JSON.stringify(out), /INTERNAL_SECRET_BODY_MARKER|never-expose-module-source/);
  } finally {
    if (prevAgentDir === undefined) delete process.env['PI_CODING_AGENT_DIR'];
    else process.env['PI_CODING_AGENT_DIR'] = prevAgentDir;
    await rm(cwd, { recursive: true, force: true });
  }
});

test('Probe 12: codemodeRenderers handle invalid args, folding, call statuses, headers, output paths, duration, and container reuse', () => {
  initTheme('dark');
  const theme = {
    fg: (_color: string, text: string) => text,
    bold: (text: string) => text,
  } as unknown as Theme;
  const renderPlain = (component: Container, width = 40): string => {
    const lines = component.render(width);
    for (const line of lines) {
      assert.ok(visibleWidth(line) <= width, `line exceeded width ${width}: ${stripVTControlCharacters(line)}`);
    }
    return lines.map(stripVTControlCharacters).join('\n');
  };

  // 1. Invalid argument rendering + Container reuse
  const container = new Container();
  const invalidFromType = codemodeRenderers.renderCall!(
    { code: 123 as unknown as string },
    theme,
    { lastComponent: container, expanded: false, argsComplete: true, isPartial: false } as never,
  ) as Container;
  assert.equal(invalidFromType, container, 'renderCall reuses existing Container');
  assert.match(renderPlain(invalidFromType, 40), /codemode \[invalid arg\]/);

  const invalidMissing = codemodeRenderers.renderCall!(
    {} as { code: string },
    theme,
    { lastComponent: undefined, expanded: false, argsComplete: true, isPartial: false } as never,
  ) as Container;
  assert.match(renderPlain(invalidMissing, 40), /codemode \[invalid arg\]/);

  // 2. Code folding: collapsed vs expanded
  const lines15 = Array.from({ length: 15 }, (_, i) => `const line${i + 1} = ${i + 1};`).join('\n');
  const collapsedCall = codemodeRenderers.renderCall!(
    { code: lines15 },
    theme,
    { lastComponent: undefined, expanded: false, argsComplete: true, isPartial: false } as never,
  ) as Container;
  const collapsedCallText = renderPlain(collapsedCall, 40);
  assert.match(collapsedCallText, /line1/);
  assert.doesNotMatch(collapsedCallText, /line15/);
  assert.match(collapsedCallText, /more lines/);

  const expandedCall = codemodeRenderers.renderCall!(
    { code: lines15 },
    theme,
    { lastComponent: collapsedCall, expanded: true, argsComplete: true, isPartial: false } as never,
  ) as Container;
  assert.equal(expandedCall, collapsedCall, 'expanded renderCall reuses Container');
  const expandedCallText = renderPlain(expandedCall, 40);
  assert.match(expandedCallText, /line15/);
  assert.doesNotMatch(expandedCallText, /more lines/);

  // 3. renderResult: 10 calls with all 4 statuses, header stripping, output folding + fullOutputPath, Took duration, Container reuse
  const calls = [
    { id: 'c1', name: 'early_one', args: '{}', status: 'ok' as const, durationMs: 5 },
    { id: 'c2', name: 'early_two', args: '{}', status: 'ok' as const, durationMs: 6 },
    { id: 'c3', name: 'running_call', args: '{"q":"a"}', status: 'running' as const },
    { id: 'c4', name: 'ok_call', args: '{"q":"b"}', status: 'ok' as const, durationMs: 42 },
    { id: 'c5', name: 'err_call', args: '{"q":"c"}', status: 'error' as const, durationMs: 120, error: 'NESTED_FAILURE_DETAIL' },
    { id: 'c6', name: 'cancel_call', args: '{"q":"d"}', status: 'cancelled' as const, durationMs: 30 },
    { id: 'c7', name: 'seventh', args: '{}', status: 'ok' as const, durationMs: 1 },
    { id: 'c8', name: 'eighth', args: '{}', status: 'ok' as const, durationMs: 1 },
    { id: 'c9', name: 'ninth', args: '{}', status: 'ok' as const, durationMs: 1 },
    { id: 'c10', name: 'tenth', args: '{}', status: 'ok' as const, durationMs: 1 },
  ];
  const outputLines = Array.from({ length: 8 }, (_, i) => `out_row_${i + 1}`).join('\n');
  const resultPayload = {
    content: [{ type: 'text' as const, text: `Script completed\nWall time 0.123 seconds\nOutput:\n${outputLines}` }],
    details: {
      calls,
      ok: true,
      durationMs: 1250,
      truncated: true,
      fullOutputPath: '/tmp/full-output.txt',
    },
  };

  // Partial result hides output and Took duration.
  const resultContainer = new Container();
  const partialRendered = codemodeRenderers.renderResult!(
    resultPayload,
    { expanded: false, isPartial: true },
    theme,
    { lastComponent: resultContainer, isError: false } as never,
  ) as Container;
  assert.equal(partialRendered, resultContainer, 'renderResult reuses Container');
  const partialText = renderPlain(partialRendered, 40);
  assert.match(partialText, /2 more earlier calls/);
  assert.doesNotMatch(partialText, /out_row_1|Took/);

  // Collapsed final result
  const collapsedResult = codemodeRenderers.renderResult!(
    resultPayload,
    { expanded: false, isPartial: false },
    theme,
    { lastComponent: resultContainer, isError: false } as never,
  ) as Container;
  assert.equal(collapsedResult, resultContainer);
  const collapsedResultText = renderPlain(collapsedResult, 40);
  assert.match(collapsedResultText, /2 more earlier calls/);
  assert.doesNotMatch(collapsedResultText, /early_one|early_two/);
  assert.match(collapsedResultText, /… running_call/);
  assert.match(collapsedResultText, /✓ ok_call/);
  assert.match(collapsedResultText, /✗ err_call/);
  assert.match(collapsedResultText, /⊘ cancel_call/);
  assert.doesNotMatch(collapsedResultText, /NESTED_FAILURE_DETAIL/, 'nested error text only shows when expanded');
  assert.doesNotMatch(collapsedResultText, /Script completed|Wall time/, 'output header is stripped');
  assert.match(collapsedResultText, /out_row_1/);
  assert.doesNotMatch(collapsedResultText, /out_row_8/);
  assert.match(collapsedResultText, /more lines/);
  assert.match(collapsedResultText, /Full output: \/tmp\/full-output\.txt/);
  assert.match(collapsedResultText, /Took 1\.3s/);

  // Expanded final result
  const expandedResult = codemodeRenderers.renderResult!(
    resultPayload,
    { expanded: true, isPartial: false },
    theme,
    { lastComponent: resultContainer, isError: true } as never,
  ) as Container;
  const expandedResultText = renderPlain(expandedResult, 40);
  assert.match(expandedResultText, /early_one/);
  assert.match(expandedResultText, /NESTED_FAILURE_DETAIL/);
  assert.match(expandedResultText, /out_row_8/);
  assert.doesNotMatch(expandedResultText, /earlier calls|more lines|Full output:/);
  assert.match(expandedResultText, /Took 1\.3s/);
});

test('Probe 5b: pending namespace settles cleanly, supports dot-syntax describe, and enforces admitsPendingTool', async () => {
  const definitions = new Map<string, ToolDefinition>();
  const handlers = new Map<string, unknown[]>();
  const registeredTools: ToolDefinition[] = [];
  let active = ['codemode'];
  let resolveReady!: () => void;
  const ready = new Promise<void>((resolve) => { resolveReady = resolve; });
  const pending: PendingNamespace[] = [{
    namespace: { name: 'mcp__docs', aliases: ['docs'], description: 'Docs server' },
    ready,
  }];
  const pi = {
    registerTool: (tool: ToolDefinition) => {
      definitions.set(tool.name, tool);
      const idx = registeredTools.findIndex((entry) => entry.name === tool.name);
      if (idx >= 0) registeredTools[idx] = tool;
      else registeredTools.push(tool);
    },
    registerCommand: () => {},
    on: (event: string, handler: unknown) => { handlers.set(event, [...handlers.get(event) ?? [], handler]); },
    getSettings: () => ({ codemode: { mode: 'on' } }),
    getActiveTools: () => [...active],
    setActiveTools: (names: string[]) => { active = names; },
    getAllTools: () => [...registeredTools],
    getPendingNamespaces: () => pending,
    appendEntry: () => {},
  } as unknown as ExtensionAPI;

  const branch = [
    { type: 'custom', customType: TOOL_BASE_RECORD, data: { version: 1, baseline: ['codemode'], load: ['mcp://docs'] } },
    { type: 'custom', customType: TOOL_BLACKLIST_RECORD, data: { version: 1, add: ['mcp__docs__secret'] } },
  ];
  const ctxTools: AgentTool[] = [];
  const registerDocsTools = () => {
    const docsSearch: AgentTool = {
      name: 'mcp__docs__search', label: 'Search docs', description: 'Search docs',
      parameters: { type: 'object', properties: { q: { type: 'string' } } },
      execute: async () => ({ content: [{ type: 'text', text: 'SEARCH_OK' }], details: {} }),
    };
    const docsSecret: AgentTool = {
      name: 'mcp__docs__secret', label: 'Secret docs', description: 'Secret docs',
      parameters: { type: 'object', properties: {} },
      execute: async () => ({ content: [{ type: 'text', text: 'SECRET_OK' }], details: {} }),
    };
    for (const entry of [docsSearch, docsSecret]) {
      pi.registerTool({
        ...entry,
        exposure: 'deferred',
        namespace: { name: 'mcp__docs', aliases: ['docs'], description: 'Docs server' },
      } as unknown as ToolDefinition);
      ctxTools.push(entry);
    }
    resolveReady();
  };

  installNativeDiscoveryBoundary(pi);
  const ctx = {
    tools: ctxTools,
    sessionManager: { getBranch: () => branch },
    modelRegistry: {},
    executeTool: async (name: string, args: unknown) => {
      const target = ctxTools.find((entry) => entry.name === name);
      assert.ok(target);
      for (const handler of handlers.get('tool_call') ?? []) {
        const verdict = (handler as (event: unknown, context: unknown) => { block?: boolean; reason?: string } | undefined)(
          { toolName: name, input: args, parentToolCallId: 'pending-call' },
          ctx,
        );
        if (verdict?.block) throw new Error(verdict.reason ?? 'blocked');
      }
      return {
        toolCall: { id: `nested-${name}` },
        isError: false,
        result: await target.execute('nested', args as never),
      };
    },
  } as unknown as ExtensionToolContext;
  for (const handler of handlers.get('session_start') ?? []) {
    (handler as (event: unknown, context: unknown) => void)({}, ctx);
  }

  setTimeout(registerDocsTools, 10);
  const result = await definitions.get('codemode')!.execute('pending-call', {
    code: `
      const dottedWait = await describe('docs.search');
      const ns = await describe('docs');
      const searchApi = await api('mcp__docs__search');
      const secretApi = await api('mcp__docs__secret');
      const secretDescribe = await describe('mcp__docs__secret');
      const searchOut = await tools.mcp__docs__search({ q: 'hi' });
      let secretBlocked = false;
      try {
        await tools.mcp__docs__secret({});
      } catch {
        secretBlocked = true;
      }
      return JSON.stringify({ dottedWait, ns, searchApi, secretApi, secretDescribe, searchOut, secretBlocked });
    `,
  }, undefined, undefined, ctx);

  assert.notEqual(result.isError, true, JSON.stringify(result));
  const text = result.content[0]?.type === 'text' ? result.content[0].text : '';
  const output = JSON.parse(text.slice(text.lastIndexOf('\nOutput:\n') + '\nOutput:\n'.length)) as {
    dottedWait: unknown;
    ns: { kind: string; name: string; namespace: { pending?: boolean }; tools: string[] };
    searchApi: string;
    secretApi: string;
    secretDescribe: unknown;
    searchOut: string;
    secretBlocked: boolean;
  };

  assert.equal(output.dottedWait, undefined);
  assert.equal(output.ns.kind, 'namespace');
  assert.equal(output.ns.namespace.pending, undefined, 'settled pending namespace must not stay pending: true');
  assert.deepEqual(output.ns.tools, ['mcp__docs__search'], 'only admitted tools populate the settled namespace');
  assert.match(output.searchApi, /mcp__docs__search/);
  assert.match(output.secretApi, /no namespace or tool named "mcp__docs__secret"/);
  assert.doesNotMatch(output.secretApi, /tools\.mcp__docs__secret/);
  assert.equal(output.secretDescribe, undefined, 'blacklisted pending tool never leaks into describe()');
  assert.equal(output.searchOut, 'SEARCH_OK');
  assert.equal(output.secretBlocked, true, 'blacklisted pending tool is rejected by executePending');

  const dotHost = capabilityHost([], ['codemode']);
  let dotResolved = false;
  let resolveDot!: () => void;
  const dotPending: PendingNamespace[] = [{
    namespace: { name: 'mcp__docs', aliases: ['docs'], description: 'Docs' },
    ready: new Promise<void>((resolve) => { resolveDot = () => { dotResolved = true; resolve(); }; }),
  }];
  let dotExecute: ((
    toolCallId: string,
    params: { code: string },
    signal: AbortSignal | undefined,
    onUpdate: unknown,
    ctx: ExtensionToolContext,
  ) => Promise<{ isError?: boolean }>) | undefined;
  Object.assign(dotHost.api, {
    on: () => {},
    getPendingNamespaces: () => dotPending,
    registerTool: (def: ToolDefinition) => {
      if (def.name === 'codemode') dotExecute = def.execute as unknown as typeof dotExecute;
      dotHost.register(def as unknown as Parameters<typeof dotHost.register>[0]);
    },
  });
  installCapabilityCodemode(dotHost.api, () => () => true, () => () => true);
  setTimeout(() => {
    dotHost.register({
      name: 'mcp__docs__search', description: 'Search',
      namespace: { name: 'mcp__docs', aliases: ['docs'] },
    } as unknown as Parameters<typeof dotHost.register>[0]);
    resolveDot();
  }, 10);
  const dotRes = await dotExecute!('dot-call', {
    code: `
      await describe('docs.search');
      return JSON.stringify({ dotResolved: true, ns: await describe('docs') });
    `,
  }, undefined, undefined, { tools: [], sessionManager: { getBranch: () => [] }, modelRegistry: {} } as unknown as ExtensionToolContext);
  assert.equal(dotResolved, true, 'describe("docs.search") waited for pending docs namespace');
  assert.notEqual(dotRes.isError, true);
});
