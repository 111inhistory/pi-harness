import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  createAgentSession, createCodemodeExtension, createMcpExtension, createToolSearchExtension,
  DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager,
  type AgentSession, type ExtensionAPI,
} from '@earendil-works/pi-coding-agent';
import { getCurrentTools, type AssistantMessage } from '@earendil-works/pi-ai';
import { getCurrentSystemMessage } from '@earendil-works/pi-ai/utils/transcript';
import { AssistantMessageEventStream } from '@earendil-works/pi-ai/utils/event-stream';
import { offlineMcpTransport } from './support/offline-mcp-transport.ts';
import capabilityExtension from '../../src/capability/extension.ts';
import { installCapabilityMcp } from '../../src/capability/native-discovery.ts';
import { createToolAccessView, queryToolAccess } from '../../src/capability/tool-access-view.ts';
import { TOOL_DYNAMIC_RECORD } from '../../src/capability/tool-access.ts';
import { waitFor } from '../../test-support/async.ts';

const MCP_ORIGINAL_TOOL = 'collect-open-documentation-references/for-weekly-review-report';
const MCP_REF = 'mcp://docs/collect-open-documentation-references%2Ffor-weekly-review-report';

type ToolResultMessage = Extract<AgentSession['messages'][number], { role: 'toolResult' }>;
type RootRequest = { tools: ReturnType<typeof getCurrentTools>; directory: string };

test('Codemode module @requires activates transitive agent dependencies through dynamic membership', { timeout: 30_000 }, async () => {
  const cwd = await mkdtemp(path.join(tmpdir(), 'pi-module-deps-sdk-'));
  const oldAgentDir = process.env['PI_CODING_AGENT_DIR'];
  const agentDir = path.join(cwd, 'agent');
  const modulesDir = path.join(agentDir, 'codemode-modules');
  process.env['PI_CODING_AGENT_DIR'] = agentDir;
  await mkdir(modulesDir, { recursive: true });
  await writeFile(path.join(agentDir, 'harness.json'), JSON.stringify({
    version: 1,
    capability: { lazySchemas: ['tool://dep-explicit', 'tool://dep-good'] },
  }));
  let session: AgentSession | undefined;
  let pi: ExtensionAPI | undefined;
  const reports: unknown[] = [];
  const explicits: unknown[] = [];
  const probes: unknown[] = [];
  const mcpCalls: unknown[] = [];
  const errors: unknown[] = [];
  let latestRequest: RootRequest | undefined;
  let callId = 0;
  const responses: (() => AssistantMessage)[] = [];
  try {
    const runtime = await ModelRuntime.create({ authPath: path.join(cwd, 'auth.json'), modelsPath: null, refreshOnCreate: false });
    const model = runtime.getModel('openai-codex', 'gpt-6.1-sol');
    assert.ok(model);
    runtime.getAuth = async () => ({ auth: { apiKey: 'offline-only' }, env: {} });
    runtime.hasConfiguredAuth = () => true;
    runtime.classify = async (classifier) => ({
      api: classifier.api, provider: classifier.provider, model: classifier.id,
      answers: { ready: { type: 'bool', probability: 1 } }, stopReason: 'stop', timestamp: Date.now(),
      usage: { input: 2, output: 1, totalTokens: 3, cacheRead: 0, cacheWrite: 0,
        cost: { input: 0, output: 0, total: 0, cacheRead: 0, cacheWrite: 0 } },
    });
    const response = (content: AssistantMessage['content'], stopReason: 'stop' | 'toolUse'): AssistantMessage => ({
      role: 'assistant', api: model.api, provider: model.provider, model: model.id,
      content, stopReason, timestamp: Date.now(),
      usage: { input: 1, output: 1, totalTokens: 2, cacheRead: 0, cacheWrite: 0,
        cost: { input: 0, output: 0, total: 0, cacheRead: 0, cacheWrite: 0 } },
    });
    const toolCall = (code: string): AssistantMessage => response([
      { type: 'toolCall', id: `call-${++callId}`, name: 'codemode', arguments: { code } },
    ], 'toolUse');
    const stop = (): AssistantMessage => response([{ type: 'text', text: 'Done' }], 'stop');
    runtime.streamSimple = (_model, context) => {
      const respond = responses.shift();
      if (respond === undefined) throw new Error('Unexpected model request without a scripted response.');
      latestRequest = {
        tools: getCurrentTools(context.messages),
        directory: getCurrentSystemMessage(context.messages)?.sections?.['codemode'] ?? '',
      };
      const stream = new AssistantMessageEventStream();
      const message = respond();
      stream.push({ type: 'done', reason: message.stopReason as 'stop' | 'toolUse', message });
      stream.end();
      return stream;
    };

    const transport = (server: string) => offlineMcpTransport(message => {
      let result: unknown;
      if (message.method === 'initialize') result = {
        protocolVersion: '2025-11-25', capabilities: { tools: {} },
        serverInfo: { name: server, version: '1' },
      };
      else if (message.method === 'tools/list') result = { tools: [
        {
          name: MCP_ORIGINAL_TOOL, description: 'Read one documentation file',
          inputSchema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
        },
        {
          name: 'list-all', description: 'List every documentation file',
          inputSchema: { type: 'object', properties: {}, additionalProperties: false },
        },
      ] };
      else if (message.method === 'tools/call') {
        const params = message.params as { name?: string; arguments?: { path?: string } };
        mcpCalls.push({ server, tool: params.name, arguments: params.arguments });
        result = { content: [{ type: 'text', text: `DOC:${params.arguments?.path ?? ''}` }] };
      } else result = { resources: [], resourceTemplates: [] };
      return result;
    });
    const settingsManager = SettingsManager.inMemory({
      retry: { enabled: false }, compaction: { enabled: false, keepRecentTokens: 1 }, cacheWarming: 'off',
      codemode: { mode: 'on' }, defaultTools: ['+codemode'],
    });
    const controlled = {
      name: 'module-dependency-harness',
      factory(api: ExtensionAPI) {
        pi = api;
        capabilityExtension(api);
        api.on('session_before_compact', ({ preparation }) => ({
          compaction: { summary: 'Offline summary', firstKeptEntryId: preparation.firstKeptEntryId, tokensBefore: preparation.tokensBefore },
        }));
        api.registerTool({
          name: 'probe', label: 'Probe', description: 'Record script execution.',
          defaultActive: true,
          parameters: { type: 'object', properties: {} },
          async execute(_id, input) {
            probes.push(input);
            return { content: [{ type: 'text', text: 'PROBED' }], details: {} };
          },
        });
        api.registerTool({
          name: 'dep-report', label: 'Dependency report', description: 'Build the dependency report.',
          defaultActive: false,
          parameters: { type: 'object', properties: { title: { type: 'string' } }, required: ['title'] },
          async execute(_id, input) {
            reports.push(input);
            return { content: [{ type: 'text', text: `Report: ${String(input['title'])}` }], details: {} };
          },
        });
        api.registerTool({
          name: 'dep-explicit', label: 'Explicit dependency', description: 'Explicit full-schema dependency.',
          defaultActive: false, exposure: 'codemode',
          parameters: { type: 'object', properties: { value: { type: 'string' } }, required: ['value'] },
          async execute(_id, input) {
            explicits.push(input);
            return { content: [{ type: 'text', text: `Explicit: ${String(input['value'])}` }], details: {} };
          },
        });
        api.registerTool({
          name: 'dep-good', label: 'Good dependency', description: 'Valid batch dependency.',
          defaultActive: false,
          parameters: { type: 'object', properties: {} },
          async execute() {
            return { content: [{ type: 'text', text: 'GOOD' }], details: {} };
          },
        });
        api.registerTool({
          name: 'dep-blocked', label: 'Blocked dependency', description: 'Blacklisted batch dependency.',
          defaultActive: false,
          parameters: { type: 'object', properties: {} },
          async execute() {
            return { content: [{ type: 'text', text: 'BLOCKED' }], details: {} };
          },
        });
        installCapabilityMcp(api, {
          loadConfig: () => ({ errors: [], autoEnableCodemode: true, servers: [
            { name: 'docs', source: 'test', config: { command: 'unused', exposure: 'codemode' } },
          ] }),
          createTransport: (entry) => transport(entry.name),
          logPath: path.join(cwd, 'mcp.log'),
        });
      },
    };
    const natives = [
      { name: 'codemode', factory: createCodemodeExtension(), replaceable: true },
      { name: 'tool-search', factory: createToolSearchExtension(), replaceable: true },
      { name: 'mcp', factory: createMcpExtension(), replaceable: true },
    ];
    const resourceLoader = new DefaultResourceLoader({
      cwd, agentDir, settingsManager,
      noExtensions: true, noSkills: true, noContextFiles: true, noPromptTemplates: true, noThemes: true,
      extensionFactories: [controlled, ...natives],
    });
    await resourceLoader.reload();
    assert.deepEqual(resourceLoader.getExtensions().errors, []);
    ({ session } = await createAgentSession({ cwd, agentDir, modelRuntime: runtime,
      model, settingsManager, resourceLoader, sessionManager: SessionManager.inMemory(cwd) }));
    await session.bindExtensions({ onError: (error) => errors.push(error) });
    assert.ok(pi);
    await waitFor(() => pi!.getAllTools().filter((tool) => tool.namespace?.name === 'mcp__docs').length === 2);
    const mcpListName = 'mcp__docs__list_all';
    const mcpReadTool = pi.getAllTools().find((tool) =>
      tool.namespace?.name === 'mcp__docs' && tool.name !== mcpListName);
    assert.ok(mcpReadTool, 'offline MCP server registered its long-named tool');
    const mcpReadName = mcpReadTool.name;
    assert.notEqual(mcpReadName, `mcp__docs__${MCP_ORIGINAL_TOOL.replace(/[^A-Za-z0-9_]/g, '_')}`,
      'Pi truncated the long MCP tool name, so matching must use the original member name');

    await writeFile(path.join(modulesDir, 'workflow.js'), [
      '/**',
      ' * Entry module for the transitive workflow.',
      ' */',
      "const helper = importModule('./helper.js');",
      'module.exports = { run: () => helper.run() };',
    ].join('\n'));
    await writeFile(path.join(modulesDir, 'helper.js'), [
      '/**',
      ' * Shared workflow helper with transitive tool dependencies.',
      ' * @requires tool://probe',
      ' * @requires tool://dep-report',
      ' * @requires tool://dep-explicit',
      ` * @requires ${MCP_REF}`,
      ' */',
      'module.exports = {',
      '  async run() {',
      "    const report = await tools.dep_report({ title: 'Module title' });",
      "    const explicit = await tools.dep_explicit({ value: 'explicit-value' });",
      `    const doc = await tools.${mcpReadName}({ path: 'docs/guide.md' });`,
      '    return { report, explicit, doc: doc.content[0].text };',
      '  },',
      '};',
    ].join('\n'));
    await writeFile(path.join(modulesDir, 'blocked-workflow.js'), [
      '/**',
      ' * Entry module with a blocked dependency.',
      ' */',
      "const helper = importModule('./blocked-helper.js');",
      "module.exports = { helper, kind: 'blocked-workflow' };",
    ].join('\n'));
    await writeFile(path.join(modulesDir, 'blocked-helper.js'), [
      '/**',
      ' * Dependency batch with one valid and one blacklisted member.',
      ' * @requires tool://dep-good',
      ' * @requires tool://dep-blocked',
      ' */',
      "module.exports = { kind: 'blocked-helper' };",
    ].join('\n'));

    const prompt = async (text: string): Promise<void> => {
      assert.ok(session);
      await session.prompt(text);
      assert.equal(responses.length, 0, `unconsumed model responses after: ${text}`);
    };
    const runCodemode = async (text: string, code: string): Promise<ToolResultMessage> => {
      responses.push(() => toolCall(code));
      responses.push(stop);
      await prompt(text);
      assert.ok(session);
      const result = session.messages.findLast((message) => message.role === 'toolResult' && message.toolName === 'codemode');
      assert.ok(result?.role === 'toolResult', 'Codemode returned a tool result');
      return result;
    };
    const resultText = (result: ToolResultMessage): string => {
      const body = result.content.find((part) => part.type === 'text');
      assert.ok(body?.type === 'text');
      return body.text;
    };
    const scriptJson = <T>(result: ToolResultMessage): T => {
      const text = resultText(result);
      assert.doesNotMatch(text, /Script error/, text);
      const marker = '\nOutput:\n';
      const index = text.lastIndexOf(marker);
      assert.notEqual(index, -1, text);
      return JSON.parse(text.slice(index + marker.length)) as T;
    };
    const inspect = async (text: string): Promise<RootRequest> => {
      responses.push(stop);
      await prompt(text);
      assert.ok(latestRequest, 'inspection turn issued a request');
      return latestRequest;
    };
    const branch = () => session!.sessionManager.getBranch();
    const toolRecords = (): string => JSON.stringify(branch().filter((entry) =>
      entry.type === 'custom' && typeof entry.customType === 'string' && entry.customType.startsWith('capability-tool')));
    const dynamicRecordCount = (): number => branch().filter((entry) =>
      entry.type === 'custom' && entry.customType === TOOL_DYNAMIC_RECORD).length;
    const access = () => createToolAccessView(pi!, branch());

    // Record an explicit full-schema preference for dep-explicit, then remove
    // its dynamic membership. Module activation must preserve that preference.
    await prompt('/capability activate dep-explicit[no-lazy]');
    await prompt('/capability deactivate dep-explicit');
    assert.ok(!pi.getActiveTools().includes('dep-explicit'));
    assert.equal(access().dynamic('dep-explicit'), false);
    assert.equal(access().schemaMode('dep-explicit'), 'schema');

    const workflowScript = `
      const workflow = importModule('workflow');
      const report = await describe('dep-report');
      const explicit = await describe('dep-explicit');
      const mcp = await describe(${JSON.stringify(mcpReadName)});
      const apiReport = await api('dep-report');
      const apiMcp = await api(${JSON.stringify(mcpReadName)});
      const result = await workflow.run();
      const unrequired = await describe(${JSON.stringify(mcpListName)});
      return {
        report, explicit, mcp, apiReport, apiMcp, result, unrequired,
        unrequiredInTools: ${JSON.stringify(mcpListName)} in tools,
      };
    `;
    const first = await runCodemode('Run the workflow module', workflowScript);
    const firstOutput = scriptJson<{
      report: { kind: string; name: string; declaration: string };
      explicit: { kind: string; name: string; declaration: string };
      mcp: { kind: string; name: string; declaration: string };
      apiReport: string;
      apiMcp: string;
      result: { report: string; explicit: string; doc: string };
      unrequired: unknown;
      unrequiredInTools: boolean;
    }>(first);
    assert.equal(firstOutput.report.kind, 'tool');
    assert.equal(firstOutput.report.name, 'dep-report');
    assert.match(firstOutput.report.declaration, /Build the dependency report\./);
    assert.match(firstOutput.report.declaration, /dep_report\(args: \{ title: string; \}\)/);
    assert.equal(firstOutput.explicit.name, 'dep-explicit');
    assert.match(firstOutput.explicit.declaration, /Explicit full-schema dependency\./);
    assert.match(firstOutput.explicit.declaration, /dep_explicit\(args: \{ value: string; \}\)/);
    assert.equal(firstOutput.mcp.kind, 'tool');
    assert.equal(firstOutput.mcp.name, mcpReadName);
    assert.match(firstOutput.mcp.declaration, /Read one documentation file/);
    assert.match(firstOutput.mcp.declaration, /\(args: \{ path: string; \}\)/);
    assert.match(firstOutput.apiReport, /dep_report/);
    assert.match(firstOutput.apiReport, /Build the dependency report\./);
    assert.match(firstOutput.apiMcp, new RegExp(mcpReadName));
    assert.match(firstOutput.apiMcp, /Read one documentation file/);
    assert.deepEqual(firstOutput.result, {
      report: 'Report: Module title',
      explicit: 'Explicit: explicit-value',
      doc: 'DOC:docs/guide.md',
    });
    assert.equal(firstOutput.unrequired, undefined, 'only the required MCP member is visible');
    assert.equal(firstOutput.unrequiredInTools, false);
    assert.deepEqual(reports, [{ title: 'Module title' }]);
    assert.deepEqual(explicits, [{ value: 'explicit-value' }]);
    assert.deepEqual(mcpCalls, [{
      server: 'docs', tool: MCP_ORIGINAL_TOOL, arguments: { path: 'docs/guide.md' },
    }]);
    assert.ok(pi.getActiveTools().includes('dep-report'));
    assert.ok(pi.getActiveTools().includes('dep-explicit'));
    assert.ok(pi.getActiveTools().includes(mcpReadName));
    assert.ok(!pi.getActiveTools().includes(mcpListName));
    const dynamicAfterFirst = dynamicRecordCount();
    assert.ok(dynamicAfterFirst > 2, 'module activation persisted ordinary dynamic membership');
    assert.equal(access().dynamic('probe'), false, 'an active base dependency does not acquire dynamic membership');
    assert.equal(access().schemaMode('probe'), null);

    const firstAccess = queryToolAccess(pi, branch(), pi.getActiveTools(), {
      schemaRefs: ['tool://dep-explicit'],
    }).entries;
    const entry = (name: string) => firstAccess.find((item) => item.name === name);
    assert.equal(entry('dep-report')?.dynamic, true, 'module dependencies persist as ordinary dynamic membership');
    assert.equal(entry('dep-report')?.schemaWithheld, true, 'a new dependency defaults to a lazy schema in on mode');
    assert.equal(entry('dep-explicit')?.dynamic, true);
    assert.equal(entry('dep-explicit')?.schemaMode, 'schema', 'the explicit no-lazy preference is preserved');
    assert.equal(entry('dep-explicit')?.schemaWithheld, false);
    assert.equal(entry(mcpReadName)?.dynamic, true);
    assert.equal(entry(mcpReadName)?.schemaWithheld, true);

    const afterFirst = await inspect('Inspect declarations after the workflow module');
    const declaredAfter = afterFirst.tools;
    const description = declaredAfter.find(({ name }) => name === 'codemode')?.description ?? '';
    assert.match(description, /@requires tool:\/\//);
    assert.match(description, /@requires mcp:\/\/server\/member/);
    assert.ok(!declaredAfter.some((tool) => tool.name === 'dep-report'),
      'the lazy dependency is not declared as a native tool');
    const firstDirectory = afterFirst.directory;
    assert.match(firstDirectory, /dep[_-]report/);
    assert.match(firstDirectory, /Build the dependency report\./);
    assert.doesNotMatch(firstDirectory, /dep_report\(args:/);
    assert.match(firstDirectory, /Explicit full-schema dependency\./);
    assert.match(firstDirectory, /dep_explicit\(args: \{ value: string; \}\)/,
      'an explicit no-lazy dependency keeps its inline schema in on mode');
    assert.match(firstDirectory, new RegExp(mcpReadName));
    assert.match(firstDirectory, /Read one documentation file/);
    assert.doesNotMatch(firstDirectory, new RegExp(`${mcpReadName}\\(args:`));

    // A second import finds every dependency already active and writes no new
    // membership or schema records.
    const recordsBeforeRepeat = toolRecords();
    const second = await runCodemode('Run the workflow module again',
      'const result = await importModule("workflow").run(); return result;');
    assert.deepEqual(scriptJson(second), firstOutput.result);
    assert.equal(toolRecords(), recordsBeforeRepeat, 'already active dependencies cause no repeat writes');
    assert.equal(dynamicRecordCount(), dynamicAfterFirst, 'already active dependencies add no dynamic record');

    // Manual deactivation is not a permanent ban: importing the module again
    // reactivates the dependency it requires.
    await prompt('/capability deactivate dep-report');
    assert.ok(!pi.getActiveTools().includes('dep-report'));
    assert.equal(access().dynamic('dep-report'), false);
    const dynamicBeforeReactivate = dynamicRecordCount();
    const third = await runCodemode('Run the workflow module after deactivating a dependency',
      'const result = await importModule("workflow").run(); return result;');
    assert.deepEqual(scriptJson(third), firstOutput.result);
    assert.ok(pi.getActiveTools().includes('dep-report'));
    assert.equal(access().dynamic('dep-report'), true);
    assert.equal(dynamicRecordCount(), dynamicBeforeReactivate + 1);
    const afterReactivate = await inspect('Inspect the reactivated dependency');
    const directoryAfterReactivate = afterReactivate.directory;
    assert.match(directoryAfterReactivate, /Build the dependency report\./);
    assert.doesNotMatch(directoryAfterReactivate, /dep_report\(args:/);
    assert.ok(!afterReactivate.tools
      .some((tool) => tool.name === 'dep-report'));

    // A blacklisted member rejects the whole module dependency batch before
    // the script or module executes, without activating valid siblings.
    await prompt('/capability blacklist add dep-blocked');
    const recordsBeforeBlockedRun = toolRecords();
    const probesBeforeBlocked = probes.length;
    const blocked = await runCodemode('Run a module with a blacklisted dependency', `
      await tools.probe({});
      const workflow = importModule('blocked-workflow');
      return { kind: workflow.helper.kind };
    `);
    assert.equal(blocked.isError, true);
    const blockedText = resultText(blocked);
    assert.match(blockedText, /harness-module:blocked-helper:4:4 @requires tool:\/\/dep-blocked/);
    assert.match(blockedText, /blacklist|blocked|prohibited|forbidden|denied/i);
    assert.equal(probes.length, probesBeforeBlocked, 'the script body did not execute');
    assert.ok(!pi.getActiveTools().includes('dep-good'), 'the valid sibling was not partially activated');
    assert.ok(!pi.getActiveTools().includes('dep-blocked'));
    assert.equal(access().dynamic('dep-good'), false);
    assert.equal(access().dynamic('dep-blocked'), false);
    assert.equal(toolRecords(), recordsBeforeBlockedRun, 'rejection writes no membership records');
    await writeFile(path.join(modulesDir, 'missing.js'), [
      'module.exports = async () => {',
      '  await tools.probe({});',
      '  return tools.dep_good({});',
      '};',
    ].join('\n'));
    const missing = await runCodemode('Call an undeclared inactive dependency', 'return importModule("missing")();');
    assert.equal(missing.isError, true);
    assert.match(resultText(missing), /harness-module:missing:3:/);
    assert.match(resultText(missing), /Capability.*@requires tool:\/\/dep-good/);
    assert.equal(probes.length, probesBeforeBlocked + 1, 'no automatic replay after a side effect');
    assert.equal(toolRecords(), recordsBeforeBlockedRun);
    await writeFile(path.join(modulesDir, 'forbidden.js'), 'module.exports = () => tools.dep_blocked({});');
    const forbidden = await runCodemode('Call an undeclared blocked dependency', 'return importModule("forbidden")();');
    assert.equal(forbidden.isError, true);
    assert.doesNotMatch(resultText(forbidden), /@requires|Load it through Capability/);

    await writeFile(path.join(cwd, 'local.js'), 'module.exports = importModule("batch");');
    await writeFile(path.join(modulesDir, 'batch.js'),
      '\uFEFF#!/usr/bin/env node\n/** @requires tool://dep-good */\nmodule.exports = 42;');
    const shadow = path.join(modulesDir, 'dep-good.js');
    await writeFile(shadow, 'module.exports = 1;');
    const shadowed = await runCodemode('Require shadowed tool', 'return importModule("batch");');
    assert.equal(shadowed.isError, true);
    assert.match(resultText(shadowed), /dep-good.*shadowed/);
    assert.equal(toolRecords(), recordsBeforeBlockedRun);
    await rm(shadow);
    settingsManager.setProjectTrusted(false);
    const untrusted = await runCodemode('Require through local module', 'return importModule("./local.js");');
    assert.equal(untrusted.isError, true);
    assert.match(resultText(untrusted), /trusted project/);
    assert.equal(toolRecords(), recordsBeforeBlockedRun);
    settingsManager.setProjectTrusted(true);
    const failed = await runCodemode('Fail after preparing a conditional dependency',
      'if (false) importModule("./local.js"); throw new Error("workflow failed");');
    assert.match(resultText(failed), /workflow failed/);
    assert.equal(access().dynamic('dep-good'), true);
    assert.ok(pi.getActiveTools().includes('dep-good'));
    assert.equal(access().schemaMode('dep-good'), null, 'a configured default is not pinned as an explicit choice');
    settingsManager.setProjectTrusted(false);
    const beforeReuse = toolRecords();
    const reused = await runCodemode('Reuse an active dependency without project trust', 'return importModule("./local.js");');
    assert.equal(scriptJson(reused), 42);
    assert.equal(toolRecords(), beforeReuse);
    settingsManager.setProjectTrusted(true);
    await session.compact();
    assert.equal(access().dynamic('dep-good'), false, 'unused automatic selection pruned');
    assert.ok(!pi.getActiveTools().includes('dep-good'));
    assert.ok(pi.getActiveTools().includes('dep-report'), 'nested calls keep used selections active');
    const restored = await runCodemode('Reactivate after pruning', 'return importModule("./local.js");');
    assert.equal(scriptJson(restored), 42);
    assert.equal(access().dynamic('dep-good'), true);
    assert.ok(pi.getActiveTools().includes('dep-good'));
    // Module activation with an unconfigured tool defaults to a lazy schema
    // without recording a schema mode: that is a policy default, not a user choice.
    const schemaRefs = ['tool://dep-explicit', 'tool://dep-good'];
    const listing = (name: string) => queryToolAccess(pi!, branch(), pi!.getActiveTools(), { schemaRefs })
      .entries.find((item) => item.name === name);
    assert.ok(pi.getActiveTools().includes('dep-report'));
    assert.equal(access().dynamic('dep-report'), true);
    assert.equal(access().schemaMode('dep-report'), null,
      'a module lazy default is not recorded as an explicit user preference');
    assert.equal(listing('dep-report')?.schemaMode, null);
    assert.equal(listing('dep-report')?.schemaWithheld, true);
    const moduleDefaultInspect = await inspect('Inspect a module-default lazy dependency');
    assert.match(moduleDefaultInspect.directory, /dep[_-]report/);
    assert.doesNotMatch(moduleDefaultInspect.directory, /dep_report\(args:/);

    // Ordinary manual reactivation after deactivation restores the full native
    // schema without any configured lazy default or recorded explicit mode.
    await prompt('/capability deactivate dep-report');
    assert.ok(!pi.getActiveTools().includes('dep-report'));
    assert.equal(access().dynamic('dep-report'), false);
    await prompt('/capability activate dep-report');
    assert.ok(pi.getActiveTools().includes('dep-report'));
    assert.equal(access().dynamic('dep-report'), true);
    assert.equal(access().schemaMode('dep-report'), null);
    assert.equal(listing('dep-report')?.schemaWithheld, false);
    const afterDeactivationInspect = await inspect('Inspect reactivation after deactivation');
    const afterDeactivation = afterDeactivationInspect.tools
      .find((tool) => tool.name === 'dep-report');
    assert.match(JSON.stringify(afterDeactivation?.parameters), /"title"/);

    // A plain manual activation while a module dependency is active promotes
    // membership to the branch layer. The promoted tool keeps no schema mode and
    // survives an unused compaction with its full native schema.
    await prompt('/capability deactivate dep-report');
    assert.equal(access().dynamic('dep-report'), false);
    await session.compact();
    assert.ok(!pi.getActiveTools().includes('dep-report'));
    const moduleForPromotion = await runCodemode('Activate dep-report through its module without calling it',
      'return { kind: typeof importModule("workflow").run };');
    assert.equal(scriptJson<{ kind: string }>(moduleForPromotion).kind, 'function');
    assert.ok(pi.getActiveTools().includes('dep-report'));
    assert.equal(access().dynamic('dep-report'), true);
    assert.equal(access().schemaMode('dep-report'), null);
    assert.equal(listing('dep-report')?.schemaWithheld, true);
    await prompt('/capability activate dep-report');
    assert.equal(access().dynamic('dep-report'), true);
    assert.equal(access().schemaMode('dep-report'), null);
    assert.equal(listing('dep-report')?.schemaWithheld, false);
    const plainPromotionInspect = await inspect('Inspect the plainly promoted dependency');
    const plainlyPromoted = plainPromotionInspect.tools
      .find((tool) => tool.name === 'dep-report');
    assert.match(JSON.stringify(plainlyPromoted?.parameters), /"title"/);
    await session.compact();
    assert.ok(pi.getActiveTools().includes('dep-report'),
      'a plain manual promotion survives unused compaction');
    assert.equal(access().dynamic('dep-report'), true);
    assert.equal(access().schemaMode('dep-report'), null);
    assert.equal(listing('dep-report')?.schemaWithheld, false);

    // A modified [no-lazy] promotion after module activation records the user
    // preference and manual membership, surviving unused compaction as well.
    if (pi.getActiveTools().includes('dep-good') || access().dynamic('dep-good')) {
      await prompt('/capability deactivate dep-good');
    }
    assert.ok(!pi.getActiveTools().includes('dep-good'));
    const automaticGood = await runCodemode('Activate dep-good through its module without calling it',
      'return importModule("./local.js");');
    assert.equal(scriptJson<number>(automaticGood), 42);
    assert.equal(access().dynamic('dep-good'), true);
    assert.equal(access().schemaMode('dep-good'), null);
    assert.equal(listing('dep-good')?.schemaWithheld, true);
    await prompt('/capability activate dep-good[no-lazy]');
    assert.equal(access().dynamic('dep-good'), true);
    assert.equal(access().schemaMode('dep-good'), 'schema');
    assert.equal(listing('dep-good')?.schemaWithheld, false);
    await session.compact();
    assert.ok(pi.getActiveTools().includes('dep-good'),
      'a [no-lazy] manual promotion survives unused compaction');
    assert.equal(access().dynamic('dep-good'), true);
    assert.equal(access().schemaMode('dep-good'), 'schema');
    assert.equal(listing('dep-good')?.schemaWithheld, false);

    // Ordinary manual reactivation after an unused module activation is pruned
    // restores the full native schema without any configured lazy default.
    await prompt('/capability deactivate dep-report');
    assert.equal(access().dynamic('dep-report'), false);
    await inspect('Inspect after deactivating the promoted dependency');
    await session.compact();
    assert.ok(!pi.getActiveTools().includes('dep-report'));
    const automaticAgain = await runCodemode('Activate dep-report through its module without calling it',
      'return { kind: typeof importModule("workflow").run };');
    assert.equal(scriptJson<{ kind: string }>(automaticAgain).kind, 'function');
    assert.equal(access().dynamic('dep-report'), true);
    assert.equal(access().schemaMode('dep-report'), null);
    assert.equal(listing('dep-report')?.schemaWithheld, true);
    await session.compact();
    assert.ok(!pi.getActiveTools().includes('dep-report'), 'an unused automatic module selection is pruned');
    assert.equal(access().dynamic('dep-report'), false);
    await prompt('/capability activate dep-report');
    assert.ok(pi.getActiveTools().includes('dep-report'));
    assert.equal(access().dynamic('dep-report'), true);
    assert.equal(access().schemaMode('dep-report'), null);
    assert.equal(listing('dep-report')?.schemaWithheld, false);
    const afterPruneInspect = await inspect('Inspect reactivation after pruning');
    const afterPrune = afterPruneInspect.tools
      .find((tool) => tool.name === 'dep-report');
    assert.match(JSON.stringify(afterPrune?.parameters), /"title"/);

    // An inactive hashed MCP tool must be suggested by its original server and
    // member names, never by Pi's normalized tool name.
    if (pi.getActiveTools().includes(mcpReadName) || access().dynamic(mcpReadName)) {
      await prompt(`/capability deactivate ${mcpReadName}`);
    }
    assert.ok(!pi.getActiveTools().includes(mcpReadName));
    await writeFile(path.join(modulesDir, 'inactive-mcp.js'), [
      'module.exports = async () => {',
      `  return tools.${mcpReadName}({ path: 'docs/guide.md' });`,
      '};',
    ].join('\n'));
    const inactiveMcp = await runCodemode('Call an inactive hashed MCP tool from an undeclared module',
      'return importModule("inactive-mcp")();');
    assert.equal(inactiveMcp.isError, true);
    const inactiveMcpHint = resultText(inactiveMcp);
    assert.match(inactiveMcpHint, /inactive/i);
    assert.ok(inactiveMcpHint.includes(`@requires ${MCP_REF}`),
      `the hint must reference the original MCP server/member, got: ${inactiveMcpHint}`);
    assert.ok(!inactiveMcpHint.includes(`@requires tool://${mcpReadName}`),
      'the hint must not suggest the Pi-normalized MCP tool name as a tool ref');
    assert.ok(!inactiveMcpHint.includes(`@requires mcp://docs/${mcpReadName}`),
      'the hint must not use the Pi-normalized MCP tool name as a member');
    assert.deepEqual(errors, []);
  } finally {
    session?.dispose();
    if (oldAgentDir === undefined) delete process.env['PI_CODING_AGENT_DIR'];
    else process.env['PI_CODING_AGENT_DIR'] = oldAgentDir;
    await rm(cwd, { recursive: true, force: true });
  }
});
