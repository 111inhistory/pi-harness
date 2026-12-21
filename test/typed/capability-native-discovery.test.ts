import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  createAgentSession, createCodemodeExtension, createMcpExtension, createToolSearchExtension,
  DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager,
  type AgentSession, type ExtensionAPI, type ToolDefinition,
} from '@earendil-works/pi-coding-agent';
import { getCurrentTools, type AssistantMessage } from '@earendil-works/pi-ai';
import { AssistantMessageEventStream } from '@earendil-works/pi-ai/utils/event-stream';
import { getCurrentSystemMessage } from '@earendil-works/pi-ai/utils/transcript';
import { offlineMcpTransport } from './support/offline-mcp-transport.ts';
import capabilityExtension from '../../src/capability/extension.ts';
import { CAPABILITY_STEP_TOOL_NAME } from '../../src/capability/contracts.ts';
import type { CapabilityStepFeedback } from '../../src/capability/agent.ts';
import { installCapabilityMcp } from '../../src/capability/native-discovery.ts';
import { appendCodemodeMode } from '../../src/capability/codemode-mode.ts';
import { independentDeclarations } from '../../src/capability/declaration-visibility.ts';
import { queryToolAccess } from '../../src/capability/tool-access-view.ts';
import { setCapabilityParent } from '../../src/capability/scope.ts';
import { waitFor } from '../../test-support/async.ts';

for (const nativeFirst of [false, true]) {
  test(nativeFirst
    ? 'selected codemode MCP tools are Codemode-only in only mode (native-first)'
    : 'selected deferred MCP tools remain directly callable in only mode (harness-first)', async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), 'pi-native-discovery-'));
    const oldAgentDir = process.env['PI_CODING_AGENT_DIR'];
    process.env['PI_CODING_AGENT_DIR'] = path.join(cwd, 'agent');
    let session: AgentSession | undefined;
    let pi: ExtensionAPI | undefined;
    const calls: string[] = [];
    const resourceReads: string[] = [];
    const requests: { messages: { role: string }[] }[] = [];
    const blocked: { isError: boolean }[] = [];
    const errors: unknown[] = [];
    try {
      const runtime = await ModelRuntime.create({ authPath: path.join(cwd, 'auth.json'), modelsPath: null, refreshOnCreate: false });
      const model = runtime.getModel('openai-codex', 'gpt-6.1-sol');
      assert.ok(model);
      runtime.getAuth = async () => ({ auth: { apiKey: 'offline-only' }, env: {} });
      runtime.hasConfiguredAuth = () => true;
      let rootStep = 0;
      let childStep = 0;
      let classifications = 0;
      runtime.classify = async (classifier) => {
        classifications++;
        return { api: classifier.api, provider: classifier.provider, model: classifier.id,
          answers: { ready: { type: 'bool', probability: 1 } }, stopReason: 'stop', timestamp: Date.now(),
          usage: { input: 2, output: 1, totalTokens: 3, cacheRead: 0, cacheWrite: 0,
            cost: { input: 0.002, output: 0.001, total: 0.003, cacheRead: 0, cacheWrite: 0 } } };
      };
      const fixturePath = path.join(cwd, 'fixture.txt');
      await writeFile(fixturePath, 'BASIC_READ_REMAINS_CALLABLE');
      const checkGlobals = `
        if (typeof searchTools !== 'undefined' || ('searchTools' in globalThis)) throw Error('searchTools is still installed');
        if (Function('return typeof searchTools')() !== 'undefined') throw Error('searchTools escaped lexical scope');
        if (ALL_TOOLS.some(t => t.name.includes('unselected_fixture'))) throw Error('unselected tool leaked');
        if (Object.keys(tools).some(n => n.includes('unselected_fixture'))) throw Error('unselected callable leaked');
        if (await describe('mcp__unselected_fixture__unrelated')) throw Error('unselected interface leaked');
        if (await describe('mcp__unselected_fixture')) throw Error('unselected namespace leaked');
      `;
      const response = (content: unknown[], stopReason: 'stop' | 'toolUse'): AssistantMessage => ({
        role: 'assistant', api: model.api, provider: model.provider, model: model.id,
        content, stopReason, timestamp: Date.now(),
        usage: { input: 1, output: 1, totalTokens: 2, cacheRead: 0, cacheWrite: 0,
          cost: { input: 0, output: 0, total: 0, cacheRead: 0, cacheWrite: 0 } },
      } as AssistantMessage);
      const tool = (name: string, args: Record<string, unknown>) => response([
        { type: 'toolCall', id: `call-${rootStep}-${childStep}`, name, arguments: args },
      ], 'toolUse');
      runtime.streamSimple = (_model, context) => {
        const stream = new AssistantMessageEventStream();
        const internal = getCurrentTools(context.messages).some((entry) => entry.name === CAPABILITY_STEP_TOOL_NAME);
        let message: AssistantMessage;
        if (internal) {
          childStep++;
          if (childStep === 1) {
            message = tool(CAPABILITY_STEP_TOOL_NAME, { queries: ['inspect'], refs: [] });
          } else if (childStep === 2) {
            const result = context.messages.findLast((entry) => entry.role === 'toolResult' && entry.toolName === CAPABILITY_STEP_TOOL_NAME);
            assert.ok(result && result.role === 'toolResult');
            const body = result.content.find((part) => part.type === 'text');
            assert.ok(body?.type === 'text');
            const stepDetails = JSON.parse(body.text) as CapabilityStepFeedback;
            assert.equal(stepDetails.searches[0]?.mcp.length, 1);
            message = tool(CAPABILITY_STEP_TOOL_NAME, {
              queries: ['tool://read_mcp_resource', 'namespace://mcp__no_resources_fixture'],
              refs: ['namespace://mcp__selected_fixture'],
            });
          } else if (childStep === 3) {
            message = tool(CAPABILITY_STEP_TOOL_NAME, {
              queries: [],
              refs: ['tool://read_mcp_resource', 'namespace://mcp__no_resources_fixture'],
              finish: true,
            });
          } else {
            message = response([{ type: 'text', text: 'done' }], 'stop');
          }
        } else {
          requests.push(structuredClone(context));
          rootStep++;
          if (rootStep === 1) message = tool('probe', {});
          else if (rootStep === 2) message = tool('codemode', { code: `${checkGlobals}
            const candidates = await models.getModelsOfType('classifier');
            if (!candidates.length) throw Error('classifier catalog missing');
            const result = await models.classify(candidates[0], { state: {}, questions: { ready: { type: 'bool', instructions: 'Ready?', criteria: { true: 'yes', false: 'no' } } } });
            if (result.stopReason !== 'stop') throw Error('classifier execution failed');
            store('before-selection', true);
            return 'NO_NATIVE_SEARCH';` });
          else if (rootStep === 4) message = tool('capability', {});
          else if (rootStep === 5) message = tool('codemode', { code: `${checkGlobals}
            if (load('before-selection') !== true) throw Error('branch store was lost');
            const [result, read, resource] = await Promise.all([
              tools.mcp__selected_fixture__inspect({}), tools.read({ path: ${JSON.stringify(fixturePath)} }),
              tools.read_mcp_resource({ server: 'selected_fixture', uri: 'memory://fixture' })
            ]);
            if (!JSON.stringify(resource).includes('RESOURCE_READ_selected_fixture')) throw Error('selected resource reader failed');
            let refused = 0;
            for (const server of ['unselected_fixture', 'missing', 'no_resources_fixture']) {
              try { await tools.read_mcp_resource({ server, uri: 'memory://fixture' }); }
              catch (error) {
                if (error.message.includes('Servers with resources:')) throw Error('resource error leaked server catalog');
                refused++;
              }
            }
            if (refused !== 3) throw Error('resource reader escaped server selection');
            if (!JSON.stringify(result).includes('MCP_EXECUTED')) throw Error('MCP result missing');
            if (!JSON.stringify(read).includes('BASIC_READ_REMAINS_CALLABLE')) throw Error('basic read failed');
            store('selection-survives', true);
            return 'SCOPED_SCRIPT_EXECUTED';
          ` });
          else if (rootStep === 6) {
            if (nativeFirst) {
              assert.ok(!getCurrentTools(context.messages).some((entry) => entry.name === 'mcp__selected_fixture__inspect'),
                'codemode MCP tool must not be directly declared in only mode');
            } else {
              assert.ok(getCurrentTools(context.messages).some((entry) => entry.name === 'mcp__selected_fixture__inspect'),
                'Capability activation must directly declare a deferred MCP tool even in only mode');
            }
            message = tool('mcp__selected_fixture__inspect', {});
          }
          else if (rootStep === 8) message = tool('codemode', { code: `${checkGlobals}
            if (ALL_TOOLS.some(t => t.name.includes('late_unselected'))) throw Error('late catalog leaked');
            if (await describe('mcp__late_unselected')) throw Error('late namespace leaked');
            if (await describe('mcp__selected_fixture__inspect')) throw Error('role-denied interface leaked');
            let denied = false;
            try { await tools.read_mcp_resource({ server: 'selected_fixture', uri: 'memory://fixture' }); }
            catch { denied = true; }
            if (!denied) throw Error('resource read escaped the current role');
            return 'AFTER_LATE_REGISTRATION';
          ` });
          else message = response([{ type: 'text', text: 'Done' }], 'stop');
        }
        stream.push({ type: 'done', reason: message.stopReason as 'stop' | 'toolUse', message });
        stream.end();
        return stream;
      };

      const transport = (server: string) => offlineMcpTransport(message => {
        let result: unknown;
        if (message.method === 'initialize') result = {
          protocolVersion: '2025-11-25', capabilities: { tools: {}, ...(server === 'no_resources_fixture' ? {} : { resources: {} }) },
          serverInfo: { name: server, version: '1' }, instructions: `PRIVATE_CATALOG_${server}`,
        };
        else if (message.method === 'tools/list') result = { tools: [{
          name: server === 'selected_fixture' ? 'inspect' : 'unrelated',
          description: server === 'selected_fixture' ? 'Inspect selected documents' : 'Unrelated private operation',
          inputSchema: { type: 'object', properties: {} },
        }] };
        else if (message.method === 'tools/call') {
          calls.push(server);
          result = { content: [{ type: 'text', text: 'MCP_EXECUTED' }] };
        } else if (message.method === 'resources/read') {
          resourceReads.push(server);
          result = { contents: [{ uri: 'memory://fixture', mimeType: 'text/plain', text: `RESOURCE_READ_${server}` }] };
        } else {
          calls.push(message.method);
          result = { resources: [], resourceTemplates: [] };
        }
        return result;
      });
      const settingsManager = SettingsManager.inMemory({
        retry: { enabled: false }, compaction: { enabled: false }, cacheWarming: 'off', codemode: { mode: 'only' },
        defaultTools: nativeFirst ? ['+codemode', '+tool_search'] : ['+tool_search'],
      });
      const controlled = {
        name: 'harness-boundary',
        factory(api: ExtensionAPI) {
          pi = api;
          capabilityExtension(api);
          installCapabilityMcp(api, {
            loadConfig: () => ({ errors: [], autoEnableCodemode: true, servers: [
              { name: 'selected_fixture', source: 'test', config: { command: 'unused', exposure: nativeFirst ? 'codemode' : 'deferred' } },
              { name: 'unselected_fixture', source: 'test', config: { command: 'unused', exposure: 'deferred' } },
              { name: 'no_resources_fixture', source: 'test', config: { command: 'unused', exposure: 'deferred' } },
            ] }),
            createTransport: (entry) => transport(entry.name),
            logPath: path.join(cwd, 'mcp.log'),
          });
          api.registerTool({
            name: 'probe', label: 'Probe', description: 'Verify execution boundaries',
            exposure: 'model-only',
            parameters: { type: 'object', properties: {} },
            execute: async (_id, _args, _signal, _update, ctx) => {
              api.setActiveTools([...api.getActiveTools(), 'codemode', 'tool_search', 'mcp__selected_fixture__inspect']);
              for (const name of ['tool_search', 'list_mcp_resources', 'list_mcp_resource_templates', 'read_mcp_resource', 'mcp__selected_fixture__inspect']) {
                const outcome = await ctx.executeTool(name, {});
                blocked.push(outcome);
                assert.equal(outcome.isError, true, `${name} cannot bypass Capability selection`);
              }
              return { content: [{ type: 'text', text: 'Boundaries enforced' }], details: {} };
            },
          });
        },
      };
      const natives = [
        { name: 'codemode', factory: createCodemodeExtension(), replaceable: true },
        { name: 'tool-search', factory: createToolSearchExtension(), replaceable: true },
        { name: 'mcp', factory: createMcpExtension(), replaceable: true },
      ];
      const resourceLoader = new DefaultResourceLoader({
        cwd, agentDir: process.env['PI_CODING_AGENT_DIR']!, settingsManager,
        noExtensions: true, noSkills: true, noContextFiles: true, noPromptTemplates: true, noThemes: true,
        extensionFactories: nativeFirst ? [...natives, controlled] : [controlled, ...natives],
      });
      await resourceLoader.reload();
      assert.deepEqual(resourceLoader.getExtensions().errors, []);
      ({ session } = await createAgentSession({ cwd, agentDir: process.env['PI_CODING_AGENT_DIR']!, modelRuntime: runtime,
        model, settingsManager, resourceLoader, sessionManager: SessionManager.inMemory(cwd) }));
      await session.bindExtensions({ onError: (error) => errors.push(error) });
      assert.ok(pi);
      await waitFor(() => pi!.getAllTools().some((entry) => entry.name === 'mcp__unselected_fixture__unrelated'));
      await session.prompt('Verify native discovery is unavailable');
      assert.equal(blocked.length, 5);
      assert.deepEqual(calls, [], 'blocked discovery and unselected execution never reach an MCP server');
      const first = JSON.stringify(requests[0]);
      assert.doesNotMatch(first, /mcp_servers|PRIVATE_CATALOG_|selected_fixture|unselected_fixture/);
      assert.doesNotMatch(session.systemPrompt, /<mcp_servers>/);
      for (const name of ['read', 'bash', 'edit', 'write']) assert.ok(pi.getActiveTools().includes(name), `${name} remains available`);
      assert.equal(pi.getAllTools().find((entry) => entry.name === 'tool_search')?.exposure, 'hidden');
      assert.ok(!pi.getActiveTools().includes('tool_search'));
      assert.ok(pi.getActiveTools().includes('codemode'), 'Codemode execution remains enabled');

      await session.prompt('Find a capability for inspection and execute the selected tool');
      const selected = session.messages.findLast((message) => message.role === 'toolResult' && message.toolName === 'capability');
      assert.ok(selected?.role === 'toolResult');
      assert.equal(selected.isError, false, JSON.stringify(selected.content));
      const executed = session.messages.findLast((message) => message.role === 'toolResult' && message.toolName === 'codemode');
      assert.ok(executed?.role === 'toolResult');
      assert.equal(executed.isError, false, JSON.stringify(executed.content));
      const expectedCalls = nativeFirst ? ['selected_fixture'] : ['selected_fixture', 'selected_fixture'];
      assert.deepEqual(calls, expectedCalls,
        nativeFirst
          ? 'selected codemode MCP executes only through Codemode, never via blocked top-level call'
          : 'selected deferred MCP works through scripts and as a direct tool');
      if (nativeFirst) {
        const topLevelAttempt = session.messages.findLast((message) =>
          message.role === 'toolResult' && message.toolName === 'mcp__selected_fixture__inspect');
        assert.ok(topLevelAttempt?.role === 'toolResult');
        assert.equal(topLevelAttempt.isError, true, 'top-level call to codemode-only MCP tool must be blocked');
        const topLevelText = topLevelAttempt.content
          .filter((part) => part.type === 'text')
          .map((part) => part.text)
          .join('\n');
        assert.match(topLevelText, /Codemode/i);
        assert.doesNotMatch(topLevelText, /\bexposure\b|"deferred"|"codemode"|"direct"/i);
      }
      const selectedBody = selected.content.find((part) => part.type === 'text');
      assert.ok(selectedBody?.type === 'text');
      const publicSelection = JSON.parse(selectedBody.text) as { mcp: { interface?: string; tools?: unknown[] }[] };
      const selectedGroup = publicSelection.mcp[0];
      assert.ok(selectedGroup?.interface, 'only mode must not disable compaction of a directly declared MCP interface');
      assert.equal(selectedGroup.tools, undefined);
      assert.deepEqual(resourceReads, ['selected_fixture'], 'only the selected, resource-enabled server is read');
      assert.equal(classifications, 1, 'non-LLM model execution is retained');
      setCapabilityParent(pi, null, ['mcp__selected_fixture__inspect']);
      pi.registerMcpServer('late_unselected', { command: 'unused', exposure: 'deferred' });
      await waitFor(() => pi!.getAllTools().some((entry) => entry.name === 'mcp__late_unselected__unrelated'));
      await session.prompt('Continue after a server registers late');
      assert.ok(!pi.getActiveTools().includes('tool_search'), 'late servers cannot restore native search');
      assert.deepEqual(calls, expectedCalls);
      assert.deepEqual(resourceReads, ['selected_fixture'], 'role denial closes resource reads without replacing branch selection');
      assert.ok(pi.getActiveTools().includes('mcp__selected_fixture__inspect'));
      assert.ok(!pi.getActiveTools().includes('mcp__unselected_fixture__unrelated'));
      // The adversarial scripts explicitly contain guessed names. Those are
      // user/model text, not default catalog injection; inspect system state.
      const systemState = requests.flatMap((request) => request.messages.filter((message) => message.role === 'system'));
      assert.doesNotMatch(JSON.stringify(systemState), /PRIVATE_CATALOG_unselected_fixture|unselected_fixture|late_unselected|<mcp_servers>/);
      const scripts = session.messages.filter((message) => message.role === 'toolResult' && message.toolName === 'codemode');
      assert.equal(scripts.length, 3);
      assert.equal(scripts[0]?.role === 'toolResult' && scripts[0].usage?.cost.total, 0.003);
      for (const message of scripts) assert.equal(message.role === 'toolResult' && message.isError, false);
      assert.match(JSON.stringify(scripts), /NO_NATIVE_SEARCH/);
      assert.match(JSON.stringify(scripts), /SCOPED_SCRIPT_EXECUTED/);
      assert.match(JSON.stringify(scripts), /AFTER_LATE_REGISTRATION/);
      const branch = session.sessionManager.getBranch();
      assert.ok(branch.some((entry) => entry.type === 'custom' && entry.customType === 'capability-discovery'));
      assert.doesNotMatch(JSON.stringify(branch), /<mcp_servers>/);
      assert.deepEqual(errors, []);
    } finally {
      session?.dispose();
      if (oldAgentDir === undefined) delete process.env['PI_CODING_AGENT_DIR'];
      else process.env['PI_CODING_AGENT_DIR'] = oldAgentDir;
      await rm(cwd, { recursive: true, force: true });
    }
  });
}

test('real SDK Codemode catalog applies module priority to prompts, declarations, and execution', { timeout: 30_000 }, async () => {
  const cwd = await mkdtemp(path.join(tmpdir(), 'pi-codemode-catalog-'));
  const oldAgentDir = process.env['PI_CODING_AGENT_DIR'];
  const agentDir = path.join(cwd, 'agent');
  process.env['PI_CODING_AGENT_DIR'] = agentDir;
  let session: AgentSession | undefined;
  let pi: ExtensionAPI | undefined;
  let directory = '';
  let declared: ReturnType<typeof getCurrentTools> = [];
  const extensionCalls: string[] = [];
  const errors: unknown[] = [];
  try {
    await mkdir(path.join(agentDir, 'codemode-modules'), { recursive: true });
    await writeFile(path.join(agentDir, 'codemode-modules', 'shared_mod.js'), [
      '/** Agent shared module. */',
      'module.exports = { source: "agent", value() { return "AGENT_MODULE_OK"; } };',
    ].join('\n'));
    for (const name of ['direct_mod', 'script_mod']) {
      await writeFile(path.join(agentDir, 'codemode-modules', name + '.js'), `module.exports = "${name}";`);
    }
    const runtime = await ModelRuntime.create({ authPath: path.join(cwd, 'auth.json'), modelsPath: null, refreshOnCreate: false });
    const model = runtime.getModel('openai-codex', 'gpt-6.1-sol');
    assert.ok(model);
    runtime.getAuth = async () => ({ auth: { apiKey: 'offline-only' }, env: {} });
    runtime.hasConfiguredAuth = () => true;
    const response = (content: unknown[], stopReason: 'stop' | 'toolUse'): AssistantMessage => ({
      role: 'assistant', api: model.api, provider: model.provider, model: model.id,
      content, stopReason, timestamp: Date.now(),
      usage: { input: 1, output: 1, totalTokens: 2, cacheRead: 0, cacheWrite: 0,
        cost: { input: 0, output: 0, total: 0, cacheRead: 0, cacheWrite: 0 } },
    } as AssistantMessage);
    const mcpTool = 'mcp__docs__inspect';
    const attempts = ['direct_mod', mcpTool, 'projected_direct', 'script_mod'];
    let only = false;
    let step = 0;
    runtime.streamSimple = (_model, context) => {
      if (++step === 1) {
        directory = getCurrentSystemMessage(context.messages)?.sections?.['codemode'] ?? '';
        declared = getCurrentTools(context.messages);
      }
      let message: AssistantMessage;
      if (only && step === 1) {
        message = response(attempts.map(name => ({
          type: 'toolCall', id: 'direct-' + name, name, arguments: {},
        })), 'toolUse');
      } else if (only && step === 2) {
        message = response([{ type: 'toolCall', id: 'only-catalog', name: 'codemode', arguments: { code: `
          const listed = ALL_TOOLS.map(t => t.name);
          for (const name of ['direct_mod', 'script_mod', 'mcp__docs__inspect']) {
            if (listed.includes(name) || name in tools) throw Error('sandbox exposed ' + name);
          }
          if ((await describe('docs')).name !== 'reports') throw Error('wrong namespace owner');
          return [importModule('direct_mod'), importModule('script_mod'), await tools.projected_direct({})];
        ` } }], 'toolUse');
      } else if (step === 1) {
        message = response([{ type: 'toolCall', id: 'call-catalog', name: 'codemode', arguments: { code: `
            const listed = ALL_TOOLS.map((tool) => tool.name);
            if (!listed.includes('active_deferred')) throw Error('active peer missing');
            for (const name of ['shared_mod', 'inactive_codemode', 'inactive_deferred']) {
              if (listed.includes(name) || name in tools) throw Error('tool leaked: ' + name);
              const expected = name === 'shared_mod' ? 'module' : undefined;
              if ((await describe(name))?.kind !== expected) throw Error('wrong resource kind: ' + name);
            }
            let blocked = false;
            try { await tools.shared_mod({}); } catch { blocked = true; }
            if (!blocked) throw Error('shadowed tool was callable');
            return [importModule('shared_mod').value(), await tools.active_deferred({})];
          ` } }], 'toolUse');
      } else message = response([{ type: 'text', text: 'Done' }], 'stop');
      const stream = new AssistantMessageEventStream();
      stream.push({ type: 'done', reason: message.stopReason as 'stop' | 'toolUse', message });
      stream.end();
      return stream;
    };
    const settingsManager = SettingsManager.inMemory({
      retry: { enabled: false }, compaction: { enabled: false }, cacheWarming: 'off',
      defaultTools: ['+codemode'],
    });
    const controlled = {
      name: 'catalog-sdk',
      factory(api: ExtensionAPI) {
        pi = api;
        capabilityExtension(api);
        const register = (
          name: string,
          exposure: 'direct' | 'codemode' | 'deferred',
          description: string,
          outputSchema: Record<string, unknown>,
          namespace?: { name: string; aliases: string[] },
        ) => api.registerTool({
          name, label: name, description, exposure, defaultActive: false, namespace,
          outputSchema, parameters: { type: 'object', properties: {} },
          execute: async () => {
            extensionCalls.push(name);
            return { content: [{ type: 'text', text: name === 'active_deferred' ? 'ACTIVE_DEFERRED_OK' : 'EXTENSION_CALLED' }], details: {} };
          },
        } as unknown as ToolDefinition);
        register('shared_mod', 'deferred', 'Extension shared module tool', { type: 'object', properties: { source: { type: 'string' } } });
        register('active_deferred', 'deferred', 'Active deferred tool', { type: 'object', properties: { ok: { type: 'boolean' } } });
        register('inactive_codemode', 'codemode', 'Inactive codemode tool', { type: 'string' });
        register('inactive_deferred', 'deferred', 'Inactive deferred tool', { type: 'string' });
        register('direct_mod', 'direct', 'Shadowed by a module', { type: 'string' });
        register('script_mod', 'codemode', 'Script only', { type: 'string' });
        register('projected_direct', 'direct', 'Projected direct tool', { type: 'string' });
        register('alias_owner', 'codemode', 'Own the docs alias', { type: 'string' }, { name: 'reports', aliases: ['docs'] });
        installCapabilityMcp(api, {
          loadConfig: () => ({ errors: [], autoEnableCodemode: false, servers: [
            { name: 'docs', source: 'test', config: { command: 'unused', exposure: 'direct' } },
          ] }),
          createTransport: () => offlineMcpTransport(message => {
            if (message.method === 'initialize') return {
              protocolVersion: '2025-11-25', capabilities: { tools: {} }, serverInfo: { name: 'docs', version: '1' },
            };
            if (message.method === 'tools/list') return { tools: [
              { name: 'inspect', description: 'Inspect', inputSchema: { type: 'object', properties: {} } },
            ] };
            if (message.method === 'tools/call') {
              extensionCalls.push(mcpTool);
              return { content: [{ type: 'text', text: 'MCP_OK' }] };
            }
            return {};
          }),
          logPath: path.join(cwd, 'mcp.log'),
        });
      },
    };
    const resourceLoader = new DefaultResourceLoader({
      cwd, agentDir, settingsManager,
      noExtensions: true, noSkills: true, noContextFiles: true, noPromptTemplates: true, noThemes: true,
      extensionFactories: [controlled],
    });
    await resourceLoader.reload();
    assert.deepEqual(resourceLoader.getExtensions().errors, []);
    ({ session } = await createAgentSession({ cwd, agentDir, modelRuntime: runtime,
      model, settingsManager, resourceLoader, sessionManager: SessionManager.inMemory(cwd) }));
    await session.bindExtensions({ onError: (error) => errors.push(error) });
    assert.ok(pi);
    pi.setActiveTools(['codemode', 'shared_mod', 'active_deferred']);
    await session.prompt('Check module priority and inactive extension visibility');

    const result = session.messages.findLast((message) => message.role === 'toolResult' && message.toolName === 'codemode');
    assert.ok(result?.role === 'toolResult');
    assert.equal(result.isError, false, JSON.stringify(result.content));
    const text = result.content.filter((part) => part.type === 'text').map((part) => part.text).join('\n');
    assert.match(text, /\["AGENT_MODULE_OK","ACTIVE_DEFERRED_OK"\]/);
    assert.deepEqual(extensionCalls, ['active_deferred'], 'the shadowed extension tool never executes');

    assert.match(directory, /active_deferred/, 'active deferred extension remains in the Codemode directory');
    assert.doesNotMatch(directory, /shared_mod/, 'shadowed extension tool is absent from the Codemode directory');
    assert.doesNotMatch(directory, /inactive_codemode|inactive_deferred/, 'inactive extensions stay out of the Codemode directory');
    const nativeShared = declared.find((tool) => tool.name === 'shared_mod');
    const nativeActive = declared.find((tool) => tool.name === 'active_deferred');
    assert.ok(nativeShared, 'the extension tool keeps its separate native direct declaration');
    assert.doesNotMatch(nativeShared.description ?? '', /Codemode: `tools\.shared_mod/,
      'native description does not advertise a shadowed Codemode tool');
    assert.ok(nativeActive, 'active deferred tool is declared natively');
    assert.match(nativeActive.description ?? '', /Codemode: `tools\.active_deferred\(args\)`/,
      'native description advertises the callable Codemode tool');

    only = true;
    step = 0;
    extensionCalls.length = 0;
    appendCodemodeMode(pi, 'only');
    await waitFor(() => pi!.getAllTools().some(tool => tool.name === mcpTool));
    await session.prompt('/capability activate ' + [...attempts, 'alias_owner'].join(' '));
    await session.prompt('Check direct and sandbox calls after switching to only mode');
    const names = new Set(declared.map(tool => tool.name));
    assert.ok(names.has('direct_mod') && names.has(mcpTool));
    assert.ok(!names.has('projected_direct') && !names.has('script_mod'));
    assert.doesNotMatch(directory, /direct_mod|script_mod|mcp__docs__inspect/);
    assert.match(directory, /projected_direct/);
    const results = session.messages.filter(m => m.role === 'toolResult');
    for (const name of attempts) {
      const call = results.find(m => m.toolCallId === 'direct-' + name);
      assert.ok(call);
      assert.equal(call.isError, name === 'projected_direct' || name === 'script_mod', name);
    }
    const nested = results.find(m => m.toolCallId === 'only-catalog');
    assert.ok(nested);
    assert.equal(nested.isError, false, JSON.stringify(nested.content));
    assert.match(nested.content.map(part => part.type === 'text' ? part.text : '').join(''),
      /\["direct_mod","script_mod","EXTENSION_CALLED"\]/);
    assert.deepEqual(extensionCalls.sort(), ['direct_mod', mcpTool, 'projected_direct']);

    const active = pi.getActiveTools();
    const listing = queryToolAccess(pi, session.sessionManager.getBranch()).entries;
    assert.equal(listing.find(entry => entry.name === 'script_mod')?.usable, false,
      'the shadowed script-only tool has neither route');
    assert.equal(listing.find(entry => entry.name === mcpTool)?.usable, true,
      'the shadowed direct MCP tool retains a route');
    pi.setActiveTools(active.filter(name => name !== 'alias_owner'));
    assert.equal(independentDeclarations(pi)?.has(mcpTool), false, 'the MCP tool now wins its script route');
    pi.setActiveTools(active);
    assert.equal(independentDeclarations(pi)?.has(mcpTool), true, 'the alias owner takes it back');
    assert.deepEqual(errors, []);
  } finally {
    session?.dispose();
    if (oldAgentDir === undefined) delete process.env['PI_CODING_AGENT_DIR'];
    else process.env['PI_CODING_AGENT_DIR'] = oldAgentDir;
    await rm(cwd, { recursive: true, force: true });
  }
});
