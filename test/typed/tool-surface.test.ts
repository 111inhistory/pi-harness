import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  createAgentSession,
  DefaultResourceLoader,
  initTheme,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  type AgentSession,
  type ExtensionAPI,
} from '@earendil-works/pi-coding-agent';
import { offlineMcpTransport } from './support/offline-mcp-transport.ts';
import { capabilityHost } from './support/capability-host.ts';
import { waitFor } from '../../test-support/async.ts';

import {
  createMcpSurfaceLedger,
  isCodemodeOnlySurface,
  loadMcpSurfaceConfigFromDisk,
  mcpServerOrder,
  mcpSurfaceLedger,
  publishMcpSurfaceLedger,
  rawMcpToolExposure,
  recordMcpConfigServers,
  recordMcpToolRegistration,
  resolveBaseToolSurface,
  resolveEffectiveToolSurface,
} from '../../src/capability/tool-surface.ts';
import { installCapabilityMcp } from '../../src/capability/native-discovery.ts';
import { createToolAdmission } from '../../src/capability/admission.ts';
import { activateToolNames, surfaceReachability } from '../../src/capability/activation.ts';
import { setCapabilityParent, setCapabilityStartupBlacklist } from '../../src/capability/scope.ts';
import { TOOL_BASE_RECORD, TOOL_BLACKLIST_RECORD } from '../../src/capability/tool-access.ts';
import { queryToolAccess } from '../../src/capability/tool-access-view.ts';

function offlineTransport(server: string, tools: readonly string[]) {
  return offlineMcpTransport((message) => {
    if (message.method === 'initialize') {
      return {
        protocolVersion: '2025-11-25',
        capabilities: { tools: {} },
        serverInfo: { name: server, version: '1' },
      };
    }
    if (message.method === 'tools/list') {
      return {
        tools: tools.map((name) => ({
          name,
          description: `${server}/${name}`,
          inputSchema: { type: 'object', properties: {} },
        })),
      };
    }
    return { resources: [], resourceTemplates: [] };
  });
}

function sharedBus() {
  const listeners = new Map<string, Set<(data: unknown) => void>>();
  return {
    emit(event: string, data?: unknown): unknown {
      for (const listener of listeners.get(event) ?? []) listener(data);
      return undefined;
    },
    on(event: string, handler: (data: unknown) => void): unknown {
      const set = listeners.get(event) ?? new Set();
      set.add(handler);
      listeners.set(event, set);
      return undefined;
    },
  };
}

test('resolveBaseToolSurface covers native, extension, and raw MCP exposure matrix', () => {
  const ledger = createMcpSurfaceLedger();
  recordMcpConfigServers(ledger, [
    { name: 'srv-cm', config: { exposure: 'codemode', toolExposure: { 'read-item': 'direct', 'secret-*': 'hidden' } } },
    { name: 'srv-def', config: { exposure: 'deferred' } },
    { name: 'srv-dir', config: { exposure: 'direct' } },
    { name: 'srv-hid', config: { exposure: 'hidden' } },
  ]);
  recordMcpToolRegistration(ledger, { name: 'mcp__srv_cm__list', label: 'srv-cm/list' });
  recordMcpToolRegistration(ledger, { name: 'mcp__srv_cm__read_item', label: 'srv-cm/read-item' });
  recordMcpToolRegistration(ledger, { name: 'mcp__srv_cm__secret_dump', label: 'srv-cm/secret-dump' });

  assert.equal(mcpServerOrder(ledger, { name: 'mcp__srv_cm__list', namespace: { name: 'mcp__srv_cm', aliases: ['srv-cm'] } }), 0);
  assert.equal(mcpServerOrder(ledger, { name: 'mcp__srv_cm', namespace: { name: 'mcp__srv_cm' } }), 0);
  assert.equal(mcpServerOrder(ledger, { name: 'mcp__srv_def__list' }), 1);
  assert.equal(mcpServerOrder(ledger, { name: 'unknown' }), Infinity);

  // Built-in / explicit extension surfaces
  assert.deepEqual(resolveBaseToolSurface({ name: 'read', exposure: 'direct' }, ledger), {
    direct: true, codemode: true, discovery: 'native', schema: 'inline',
  });
  assert.deepEqual(resolveBaseToolSurface({ name: 'codemode', exposure: 'model-only' }, ledger), {
    direct: true, codemode: false, discovery: 'native', schema: 'inline',
  });
  assert.deepEqual(resolveBaseToolSurface({ name: 'ext_script', exposure: 'codemode' }, ledger), {
    direct: false, codemode: true, discovery: 'namespace', schema: 'inline',
  });
  assert.deepEqual(resolveBaseToolSurface({ name: 'ext_hidden', exposure: 'hidden' }, ledger), {
    direct: false, codemode: false, discovery: 'hidden', schema: 'inline',
  });

  // Third-party extensions without Harness metadata never guess codemode-only from deferred
  assert.deepEqual(resolveBaseToolSurface({ name: 'third_party_direct', exposure: 'direct' }, ledger), {
    direct: true, codemode: true, discovery: 'native', schema: 'inline',
  });
  assert.deepEqual(resolveBaseToolSurface({ name: 'third_party_default' }, ledger), {
    direct: true, codemode: true, discovery: 'native', schema: 'inline',
  });
  assert.deepEqual(resolveBaseToolSurface({ name: 'third_party_deferred', exposure: 'deferred' }, ledger), {
    direct: true, codemode: true, discovery: 'search', schema: 'inline',
  });

  // Raw MCP exposures preserved even though Pi maps MCP codemode -> deferred
  const mcpCodemode = {
    name: 'mcp__srv_cm__list',
    exposure: 'deferred',
    namespace: { name: 'mcp__srv_cm', aliases: ['srv-cm'] },
  };
  const mcpCodemodeSurface = resolveBaseToolSurface(mcpCodemode, ledger);
  assert.deepEqual(mcpCodemodeSurface, {
    direct: false, codemode: true, discovery: 'namespace', schema: 'inline',
  });
  assert.equal(isCodemodeOnlySurface(mcpCodemodeSurface), true);

  // toolExposure overrides on a codemode server
  assert.deepEqual(resolveBaseToolSurface({
    name: 'mcp__srv_cm__read_item',
    exposure: 'deferred',
    namespace: { name: 'mcp__srv_cm', aliases: ['srv-cm'] },
  }, ledger), {
    direct: true, codemode: true, discovery: 'native', schema: 'inline',
  });
  assert.deepEqual(resolveBaseToolSurface({
    name: 'mcp__srv_cm__secret_dump',
    exposure: 'deferred',
    namespace: { name: 'mcp__srv_cm', aliases: ['srv-cm'] },
  }, ledger), {
    direct: false, codemode: false, discovery: 'hidden', schema: 'inline',
  });

  // Tool exposure with sanitized chars and >64 char hashed names uses the captured raw name
  const longToolName = 'very_long_operation_name_that_exceeds_sixty_four_characters_total';
  const ledgerHash = createMcpSurfaceLedger();
  recordMcpConfigServers(ledgerHash, [
    { name: 'srv-cm', config: { exposure: 'codemode', toolExposure: { [longToolName]: 'direct', 'get-user': 'direct' } } },
  ]);
  const plainLong = `mcp__srv_cm__${longToolName}`;
  const hash = createHash('sha256').update(`srv-cm\0${longToolName}`).digest('hex').slice(0, 8);
  const truncatedName = `${plainLong.slice(0, 55)}_${hash}`;
  recordMcpToolRegistration(ledgerHash, { name: truncatedName, label: `srv-cm/${longToolName}` });
  recordMcpToolRegistration(ledgerHash, { name: 'mcp__srv_cm__get_user', label: 'srv-cm/get-user' });
  assert.equal(rawMcpToolExposure(ledgerHash, {
    name: truncatedName,
    exposure: 'deferred',
    namespace: { name: 'mcp__srv_cm', aliases: ['srv-cm'] },
  }), 'direct');
  assert.equal(rawMcpToolExposure(ledgerHash, {
    name: 'mcp__srv_cm__get_user',
    exposure: 'deferred',
    namespace: { name: 'mcp__srv_cm', aliases: ['srv-cm'] },
  }), 'direct');

  // Explicit hidden wins regardless of ledger
  assert.deepEqual(resolveBaseToolSurface({
    name: 'mcp__srv_dir__op',
    exposure: 'hidden',
    namespace: { name: 'mcp__srv_dir', aliases: ['srv-dir'] },
  }, ledger), {
    direct: false, codemode: false, discovery: 'hidden', schema: 'inline',
  });

  // MCP deferred stays both + search; MCP direct stays both + native
  const mcpDeferred = resolveBaseToolSurface({
    name: 'mcp__srv_def__search',
    exposure: 'deferred',
    namespace: { name: 'mcp__srv_def', aliases: ['srv-def'] },
  }, ledger);
  assert.deepEqual(mcpDeferred, {
    direct: true, codemode: true, discovery: 'search', schema: 'inline',
  });
  assert.equal(isCodemodeOnlySurface(mcpDeferred), false);

  assert.deepEqual(resolveBaseToolSurface({
    name: 'mcp__srv_dir__get',
    exposure: 'direct',
    namespace: { name: 'mcp__srv_dir', aliases: ['srv-dir'] },
  }, ledger), {
    direct: true, codemode: true, discovery: 'native', schema: 'inline',
  });
});

test('rawMcpToolExposure resolves original names in exact, ordered wildcard, then default order', () => {
  const ledger = createMcpSurfaceLedger();
  recordMcpConfigServers(ledger, [
    { name: 'docs', config: { exposure: 'deferred', toolExposure: { 'read-item': 'codemode', '*': 'deferred' } } },
    { name: 'order', config: { exposure: 'hidden', toolExposure: { 'read-item': 'deferred', 'read-*': 'codemode', '*': 'direct' } } },
  ]);
  const tool = (name: string, server: string) => ({
    name,
    exposure: 'deferred',
    namespace: { name: `mcp__${server}`, aliases: [server] },
  });

  // Raw exact override beats the `*` wildcard even though the registered name is sanitized.
  recordMcpToolRegistration(ledger, { name: 'mcp__docs__read_item', label: 'docs/read-item' });
  recordMcpToolRegistration(ledger, { name: 'mcp__docs__other_item', label: 'docs/other-item' });
  recordMcpToolRegistration(ledger, { name: 'mcp__docs__plain', label: 'docs/plain' });
  assert.equal(rawMcpToolExposure(ledger, tool('mcp__docs__read_item', 'docs')), 'codemode');
  assert.equal(rawMcpToolExposure(ledger, tool('mcp__docs__other_item', 'docs')), 'deferred');
  assert.equal(rawMcpToolExposure(ledger, tool('mcp__docs__plain', 'docs')), 'deferred');
  assert.deepEqual(resolveBaseToolSurface(tool('mcp__docs__read_item', 'docs'), ledger), {
    direct: false, codemode: true, discovery: 'namespace', schema: 'inline',
  });
  assert.equal(surfaceReachability(resolveBaseToolSurface(tool('mcp__docs__read_item', 'docs'), ledger), {
    codemodeAvailable: false,
  }), 'unreachable');
  assert.equal(surfaceReachability(resolveBaseToolSurface(tool('mcp__docs__read_item', 'docs'), ledger), {
    codemodeAvailable: true,
  }), null);

  // Exact override wins over matching wildcards; wildcard order beats later patterns; server default is last.
  recordMcpToolRegistration(ledger, { name: 'mcp__order__read_item', label: 'order/read-item' });
  recordMcpToolRegistration(ledger, { name: 'mcp__order__read_other', label: 'order/read-other' });
  recordMcpToolRegistration(ledger, { name: 'mcp__order__write', label: 'order/write' });
  assert.equal(rawMcpToolExposure(ledger, tool('mcp__order__read_item', 'order')), 'deferred');
  assert.equal(rawMcpToolExposure(ledger, tool('mcp__order__read_other', 'order')), 'codemode');
  assert.equal(rawMcpToolExposure(ledger, tool('mcp__order__write', 'order')), 'direct');
  assert.equal(surfaceReachability(resolveBaseToolSurface(tool('mcp__order__read_item', 'order'), ledger), {
    codemodeAvailable: false,
  }), null);

  // Inherited Object.prototype names only honor own exact overrides.
  const inherited = createMcpSurfaceLedger();
  recordMcpConfigServers(inherited, [
    { name: 'proto', config: { exposure: 'codemode', toolExposure: { '*': 'codemode' } } },
    { name: 'own', config: { exposure: 'deferred', toolExposure: { constructor: 'hidden', toString: 'direct', '*': 'deferred' } } },
  ]);
  recordMcpToolRegistration(inherited, { name: 'mcp__proto__constructor', label: 'proto/constructor' });
  recordMcpToolRegistration(inherited, { name: 'mcp__proto__toString', label: 'proto/toString' });
  recordMcpToolRegistration(inherited, { name: 'mcp__own__constructor', label: 'own/constructor' });
  recordMcpToolRegistration(inherited, { name: 'mcp__own__toString', label: 'own/toString' });
  assert.equal(rawMcpToolExposure(inherited, tool('mcp__proto__constructor', 'proto')), 'codemode');
  assert.equal(rawMcpToolExposure(inherited, tool('mcp__proto__toString', 'proto')), 'codemode');
  assert.equal(rawMcpToolExposure(inherited, tool('mcp__own__constructor', 'own')), 'hidden');
  assert.equal(rawMcpToolExposure(inherited, tool('mcp__own__toString', 'own')), 'direct');

  // Without a registration fact, a normalized suffix is not used to guess a raw override.
  assert.equal(rawMcpToolExposure(ledger, tool('mcp__docs__missing_item', 'docs')), 'deferred');
});

test('resolveEffectiveToolSurface applies codemode.mode=only and lazySchemas cleanly', () => {
  const ledger = createMcpSurfaceLedger();
  recordMcpConfigServers(ledger, [
    { name: 'cm', config: { exposure: 'codemode' } },
    { name: 'def', config: { exposure: 'deferred' } },
  ]);

  // direct/both tool becomes direct=false, codemode=true when codemode.mode='only' & active
  assert.deepEqual(resolveEffectiveToolSurface({ name: 'read', exposure: 'direct' }, {
    ledger, codemodeActive: true, codemodeMode: 'only', schemaWithheld: false,
  }), {
    direct: false, codemode: true, discovery: 'native', schema: 'inline',
  });

  // Inactive codemode leaves direct=true even if mode='only'
  assert.deepEqual(resolveEffectiveToolSurface({ name: 'read', exposure: 'direct' }, {
    ledger, codemodeActive: false, codemodeMode: 'only', schemaWithheld: true,
  }), {
    direct: true, codemode: true, discovery: 'native', schema: 'on-demand',
  });

  // model-only stays direct=true, codemode=false and inline schema even with schemaWithheld
  assert.deepEqual(resolveEffectiveToolSurface({ name: 'codemode', exposure: 'model-only' }, {
    ledger, codemodeActive: true, codemodeMode: 'only', schemaWithheld: true,
  }), {
    direct: true, codemode: false, discovery: 'native', schema: 'inline',
  });

  // deferred (search) tools keep direct=true, codemode=true under only mode
  assert.deepEqual(resolveEffectiveToolSurface({
    name: 'mcp__def__find',
    exposure: 'deferred',
    namespace: { name: 'mcp__def', aliases: ['def'] },
  }, {
    ledger, codemodeActive: true, codemodeMode: 'only', schemaWithheld: true,
  }), {
    direct: true, codemode: true, discovery: 'search', schema: 'on-demand',
  });

  // hidden stays hidden and inline
  assert.deepEqual(resolveEffectiveToolSurface({ name: 'hidden_tool', exposure: 'hidden' }, {
    ledger, codemodeActive: true, codemodeMode: 'only', schemaWithheld: true,
  }), {
    direct: false, codemode: false, discovery: 'hidden', schema: 'inline',
  });

  // raw MCP codemode stays codemode-only + on-demand when withheld
  assert.deepEqual(resolveEffectiveToolSurface({
    name: 'mcp__cm__run',
    exposure: 'deferred',
    namespace: { name: 'mcp__cm', aliases: ['cm'] },
  }, {
    ledger, codemodeActive: true, codemodeMode: 'only', schemaWithheld: true,
  }), {
    direct: false, codemode: true, discovery: 'namespace', schema: 'on-demand',
  });
});

test('loadMcpSurfaceConfigFromDisk merges project overrides, respects trust, and orders deterministically', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'pi-surface-disk-'));
  try {
    const agentDir = path.join(dir, 'agent');
    const cwd = path.join(dir, 'project');
    await mkdir(agentDir, { recursive: true });
    await mkdir(path.join(cwd, '.pi'), { recursive: true });
    await writeFile(path.join(agentDir, 'mcp.json'), JSON.stringify({
      mcpServers: {
        alpha: { command: 'node', args: ['a.js'], exposure: 'codemode', toolExposure: { ping: 'direct' } },
        beta: { url: 'https://example.com/mcp', exposure: 'direct' },
      },
    }));
    await writeFile(path.join(cwd, '.pi', 'mcp.json'), JSON.stringify({
      mcpServers: {
        alpha: { exposure: 'deferred', enabled: false },
        gamma: { command: 'node', args: ['g.js'], exposure: 'codemode' },
      },
    }));

    const untrusted = loadMcpSurfaceConfigFromDisk(agentDir, cwd, false, [
      { name: 'beta', config: { exposure: 'hidden' } }, // overridden by mcp.json
      { name: 'ext_only', config: { exposure: 'direct' } },
    ]);
    assert.deepEqual(untrusted, [
      { name: 'alpha', exposure: 'codemode', toolExposure: { ping: 'direct' }, order: 0 },
      { name: 'beta', exposure: 'direct', order: 1 },
      { name: 'ext_only', exposure: 'direct', order: 2 },
    ]);

    const trusted = loadMcpSurfaceConfigFromDisk(agentDir, cwd, true, [
      { name: 'gamma', config: { exposure: 'direct' } }, // overridden by trusted project mcp.json
      { name: 'ext_only', config: { exposure: 'direct' } },
    ]);
    assert.deepEqual(trusted, [
      { name: 'alpha', exposure: 'deferred', toolExposure: { ping: 'direct' }, enabled: false, order: 0 },
      { name: 'beta', exposure: 'direct', order: 1 },
      { name: 'gamma', exposure: 'codemode', order: 2 },
      { name: 'ext_only', exposure: 'direct', order: 3 },
    ]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('installCapabilityMcp preserves raw MCP exposure across ExtensionAPI objects and syncs updateConfig', async () => {
  const cwd = await mkdtemp(path.join(tmpdir(), 'pi-surface-mcp-'));
  const oldAgentDir = process.env['PI_CODING_AGENT_DIR'];
  process.env['PI_CODING_AGENT_DIR'] = path.join(cwd, 'agent');
  let session: AgentSession | undefined;
  let mcpApi: ExtensionAPI | undefined;
  let siblingApi: ExtensionAPI | undefined;
  let capturedUpdateConfig: ((entry: { name: string }, patch: { exposure?: 'direct' | 'codemode' | 'deferred' | 'hidden' }) => void) | undefined;

  try {
    const runtime = await ModelRuntime.create({ authPath: path.join(cwd, 'auth.json'), modelsPath: null, refreshOnCreate: false });
    const model = runtime.getModel('openai-codex', 'gpt-6.1-sol');
    assert.ok(model);
    runtime.getAuth = async () => ({ auth: { apiKey: 'offline-only' }, env: {} });
    runtime.hasConfiguredAuth = () => true;

    const settingsManager = SettingsManager.inMemory({
      retry: { enabled: false }, compaction: { enabled: false }, cacheWarming: 'off',
    });
    const mcpExt = {
      name: 'mcp-owner',
      factory(api: ExtensionAPI) {
        mcpApi = api;
        const updateConfig = (entry: { name: string }, patch: { exposure?: string }) => {
          void entry;
          void patch;
        };
        capturedUpdateConfig = updateConfig as typeof capturedUpdateConfig;
        installCapabilityMcp(api, {
          loadConfig: () => ({
            errors: [],
            autoEnableCodemode: false,
            servers: [
              { name: 'srv_cm', source: 'test', config: { command: 'unused', exposure: 'codemode' } },
              { name: 'srv_def', source: 'test', config: { command: 'unused', exposure: 'deferred' } },
              { name: 'srv_dir', source: 'test', config: { command: 'unused', exposure: 'direct' } },
              { name: 'srv_hid', source: 'test', config: { command: 'unused', exposure: 'hidden' } },
            ],
          }),
          updateConfig: (entry, patch) => {
            capturedUpdateConfig?.(entry, patch);
          },
          createTransport: (entry) => offlineTransport(entry.name, ['inspect']),
          logPath: path.join(cwd, 'mcp.log'),
        });
      },
    };
    const siblingExt = {
      name: 'sibling-reader',
      factory(api: ExtensionAPI) {
        siblingApi = api;
      },
    };

    const resourceLoader = new DefaultResourceLoader({
      cwd, agentDir: process.env['PI_CODING_AGENT_DIR']!, settingsManager,
      noExtensions: true, noSkills: true, noContextFiles: true, noPromptTemplates: true, noThemes: true,
      extensionFactories: [mcpExt, siblingExt],
    });
    await resourceLoader.reload();
    assert.deepEqual(resourceLoader.getExtensions().errors, []);
    ({ session } = await createAgentSession({
      cwd, agentDir: process.env['PI_CODING_AGENT_DIR']!, modelRuntime: runtime,
      model, settingsManager, resourceLoader, sessionManager: SessionManager.inMemory(cwd),
    }));
    await session.bindExtensions({ onError: (error) => { throw error; } });

    assert.ok(mcpApi && siblingApi);
    assert.notEqual(mcpApi, siblingApi);
    for (const srv of ['srv_cm', 'srv_def', 'srv_dir', 'srv_hid']) {
      await waitFor(() => mcpApi!.getAllTools().some((entry) => entry.name === `mcp__${srv}__inspect`));
    }

    const ledgerFromOwner = mcpSurfaceLedger(mcpApi);
    const ledgerFromSibling = mcpSurfaceLedger(siblingApi);
    assert.ok(ledgerFromOwner);
    assert.equal(ledgerFromSibling, ledgerFromOwner, 'sibling ExtensionAPI reads the same ledger via pi.events');

    const toolOf = (server: string) => mcpApi!.getAllTools().find((t) => t.name === `mcp__${server}__inspect`)!;
    assert.equal(toolOf('srv_cm').exposure, 'deferred', 'Pi maps MCP codemode to deferred');
    assert.equal(rawMcpToolExposure(ledgerFromSibling, toolOf('srv_cm')), 'codemode');
    assert.equal(rawMcpToolExposure(ledgerFromSibling, toolOf('srv_def')), 'deferred');
    assert.equal(rawMcpToolExposure(ledgerFromSibling, toolOf('srv_dir')), 'direct');
    assert.equal(rawMcpToolExposure(ledgerFromSibling, toolOf('srv_hid')), 'hidden');

    assert.deepEqual(resolveBaseToolSurface(toolOf('srv_cm'), ledgerFromSibling), {
      direct: false, codemode: true, discovery: 'namespace', schema: 'inline',
    });
    assert.deepEqual(resolveBaseToolSurface(toolOf('srv_def'), ledgerFromSibling), {
      direct: true, codemode: true, discovery: 'search', schema: 'inline',
    });

    // Drive /mcp TUI manager via ctx.ui.custom to change srv_cm exposure from codemode -> deferred via wrapped updateConfig
    initTheme();
    const mcpCommand = session.extensionRunner.getRegisteredCommands().find((cmd) => cmd.name === 'mcp');
    assert.ok(mcpCommand);
    const updateCalls: { name: string; patch: unknown }[] = [];
    capturedUpdateConfig = (entry, patch) => {
      updateCalls.push({ name: entry.name, patch });
    };
    const cmdCtx = session.extensionRunner.createCommandContext();
    const notifications: { text: string; level?: string }[] = [];
    Object.defineProperty(cmdCtx, 'mode', { value: 'tui' });
    Object.defineProperty(cmdCtx, 'ui', {
      value: {
        ...cmdCtx.ui,
        notify: (text: string, level?: string) => { notifications.push({ text, ...(level === undefined ? {} : { level }) }); },
        custom: (factory: (
          tui: { requestRender(): void },
          theme: { fg(color: string, text: string): string; bold(text: string): string },
          keybindings: { matches(data: string, key: string): boolean },
          done: () => void,
        ) => { handleInput(data: string): void }) => new Promise<void>((resolve) => {
          const fakeTheme = { fg: (_c: string, text: string) => text, bold: (text: string) => text };
          const component = factory(
            { requestRender: () => {} },
            fakeTheme,
            { matches: () => false },
            () => resolve(),
          );
          const keys = [
            '\r',                 // select srv_cm (first in list)
            '\x1b[B', '\x1b[B', '\r', // move to Exposure (tools, reconnect, exposure) -> select
            '\x1b[B', '\r',       // move from codemode -> deferred -> save
            '\x1b',               // back from serverMenu
            '\x1b',               // close serversMenu
          ];
          const pump = async () => {
            for (const key of keys) {
              await new Promise<void>((tick) => setImmediate(tick));
              component.handleInput(key);
            }
          };
          void pump();
        }),
      },
    });
    await mcpCommand.handler('', cmdCtx);
    assert.deepEqual(notifications, []);
    assert.deepEqual(updateCalls, [{ name: 'srv_cm', patch: { exposure: 'deferred' } }]);

    assert.equal(rawMcpToolExposure(ledgerFromSibling, toolOf('srv_cm')), 'deferred');
    assert.deepEqual(resolveBaseToolSurface(toolOf('srv_cm'), ledgerFromSibling), {
      direct: true, codemode: true, discovery: 'search', schema: 'inline',
    });
  } finally {
    session?.dispose();
    if (oldAgentDir === undefined) delete process.env['PI_CODING_AGENT_DIR'];
    else process.env['PI_CODING_AGENT_DIR'] = oldAgentDir;
    await rm(cwd, { recursive: true, force: true });
  }
});

test('installCapabilityMcp refreshes disk mcp.json on session_start and re-registration when updateConfig is omitted', async () => {
  const cwd = await mkdtemp(path.join(tmpdir(), 'pi-surface-disk-refresh-'));
  const agentDir = path.join(cwd, 'agent');
  const oldAgentDir = process.env['PI_CODING_AGENT_DIR'];
  process.env['PI_CODING_AGENT_DIR'] = agentDir;
  let session: AgentSession | undefined;
  let mcpApi: ExtensionAPI | undefined;
  try {
    await mkdir(agentDir, { recursive: true });
    await writeFile(path.join(agentDir, 'mcp.json'), JSON.stringify({
      mcpServers: {
        disk_srv: { command: 'unused', exposure: 'codemode' },
      },
    }));

    const runtime = await ModelRuntime.create({ authPath: path.join(cwd, 'auth.json'), modelsPath: null, refreshOnCreate: false });
    const model = runtime.getModel('openai-codex', 'gpt-6.1-sol');
    assert.ok(model);
    runtime.getAuth = async () => ({ auth: { apiKey: 'offline-only' }, env: {} });
    runtime.hasConfiguredAuth = () => true;

    const settingsManager = SettingsManager.inMemory({
      retry: { enabled: false }, compaction: { enabled: false }, cacheWarming: 'off',
    });
    const resourceLoader = new DefaultResourceLoader({
      cwd, agentDir, settingsManager,
      noExtensions: true, noSkills: true, noContextFiles: true, noPromptTemplates: true, noThemes: true,
      extensionFactories: [{
        name: 'disk-mcp',
        factory(api: ExtensionAPI) {
          mcpApi = api;
          installCapabilityMcp(api, {
            createTransport: (entry) => offlineTransport(entry.name, ['inspect']),
            logPath: path.join(cwd, 'mcp.log'),
          });
        },
      }],
    });
    await resourceLoader.reload();
    ({ session } = await createAgentSession({
      cwd, agentDir, modelRuntime: runtime, model, settingsManager, resourceLoader,
      sessionManager: SessionManager.inMemory(cwd),
    }));
    await session.bindExtensions({ onError: (error) => { throw error; } });
    assert.ok(mcpApi);
    await waitFor(() => mcpApi!.getAllTools().some((entry) => entry.name === 'mcp__disk_srv__inspect'));

    const tool = () => mcpApi!.getAllTools().find((entry) => entry.name === 'mcp__disk_srv__inspect')!;
    assert.equal(rawMcpToolExposure(mcpSurfaceLedger(mcpApi), tool()), 'codemode');

    // Simulate /mcp changing exposure on disk and reconnecting/re-registering
    await writeFile(path.join(agentDir, 'mcp.json'), JSON.stringify({
      mcpServers: {
        disk_srv: { command: 'unused', exposure: 'deferred', toolExposure: { inspect: 'codemode' } },
      },
    }));
    const reconnect = session.extensionRunner.getRegisteredCommands().find((cmd) => cmd.name === 'mcp');
    assert.ok(reconnect);
    await reconnect.handler('reconnect disk_srv', session.extensionRunner.createCommandContext());
    assert.equal(rawMcpToolExposure(mcpSurfaceLedger(mcpApi), tool()), 'codemode',
      'refreshed toolExposure applies to the captured original tool name');

    await writeFile(path.join(agentDir, 'mcp.json'), JSON.stringify({
      mcpServers: {
        disk_srv: { command: 'unused', exposure: 'deferred' },
      },
    }));
    await reconnect.handler('reconnect disk_srv', session.extensionRunner.createCommandContext());
    assert.equal(rawMcpToolExposure(mcpSurfaceLedger(mcpApi), tool()), 'deferred');
  } finally {
    session?.dispose();
    if (oldAgentDir === undefined) delete process.env['PI_CODING_AGENT_DIR'];
    else process.env['PI_CODING_AGENT_DIR'] = oldAgentDir;
    await rm(cwd, { recursive: true, force: true });
  }
});

test('admitsServer stays strict for read_mcp_resource while admitsPendingServer admits unblocked pending containers', () => {
  // Pending server: mcp://srv is recorded in branch load, no MCP tool registered/active yet
  const f = capabilityHost([{ name: 'read_mcp_resource', exposure: 'deferred' }], ['read_mcp_resource']);
  const branchWithPending = [
    { type: 'custom', customType: TOOL_BASE_RECORD, data: { version: 1, baseline: [], load: ['mcp://srv'] } },
  ];
  const pendingAdm = createToolAdmission(f.api, branchWithPending);
  assert.equal(pendingAdm.admitsServer('srv'), false, 'read_mcp_resource must not admit a server without an active MCP tool');
  assert.equal(pendingAdm.admitsPendingServer('srv'), true, 'pending namespace admission accepts unblocked loaded container');

  // Container blacklist blocks both admitsServer and admitsPendingServer
  const branchContainerBanned = [
    ...branchWithPending,
    { type: 'custom', customType: TOOL_BLACKLIST_RECORD, data: { version: 1, add: ['mcp://srv'] } },
  ];
  const containerBannedAdm = createToolAdmission(f.api, branchContainerBanned);
  assert.equal(containerBannedAdm.admitsServer('srv'), false);
  assert.equal(containerBannedAdm.admitsPendingServer('srv'), false);

  // Prefix blacklist (mcp__srv__*) also blocks admitsPendingServer
  const branchPrefixBanned = [
    ...branchWithPending,
    { type: 'custom', customType: TOOL_BLACKLIST_RECORD, data: { version: 1, add: ['mcp__srv__*'] } },
  ];
  assert.equal(createToolAdmission(f.api, branchPrefixBanned).admitsPendingServer('srv'), false);

  // Scope denial blocks admitsPendingServer
  const root = capabilityHost([{ name: 'read_mcp_resource', exposure: 'deferred' }], ['read_mcp_resource']);
  const child = capabilityHost([{ name: 'read_mcp_resource', exposure: 'deferred' }], ['read_mcp_resource']);
  setCapabilityParent(child.api, root.api, ['mcp__srv__']);
  assert.equal(createToolAdmission(child.api, branchWithPending).admitsPendingServer('srv'), false);

  // Active, requested, non-hidden MCP tool satisfies both admitsServer and admitsPendingServer
  const activeHost = capabilityHost([
    { name: 'read_mcp_resource', exposure: 'deferred' },
    { name: 'mcp__srv__inspect', exposure: 'deferred', namespace: { name: 'mcp__srv', aliases: ['srv'] } },
  ], ['read_mcp_resource', 'mcp__srv__inspect']);
  const branchActive = [
    { type: 'custom', customType: TOOL_BASE_RECORD, data: { version: 1, baseline: [], load: ['mcp://srv'], add: ['mcp__srv__inspect'] } },
  ];
  const activeAdm = createToolAdmission(activeHost.api, branchActive);
  assert.equal(activeAdm.admitsServer('srv'), true);
  assert.equal(activeAdm.admitsPendingServer('srv'), true);
});

test('activateToolNames and queryToolAccess enforce codemode-only reachability for raw MCP codemode tools', () => {
  const bus = sharedBus();
  const tools = [
    { name: 'codemode', description: 'Run scripts', exposure: 'model-only' },
    { name: 'mcp__cm__run', description: 'MCP codemode tool', exposure: 'deferred', namespace: { name: 'mcp__cm', aliases: ['cm'] } },
    { name: 'mcp__def__find', description: 'MCP deferred tool', exposure: 'deferred', namespace: { name: 'mcp__def', aliases: ['def'] } },
  ];
  const offHost = capabilityHost(tools, []);
  Object.assign(offHost.api, { events: bus });

  const ledger = createMcpSurfaceLedger();
  recordMcpConfigServers(ledger, [
    { name: 'cm', config: { exposure: 'codemode' } },
    { name: 'def', config: { exposure: 'deferred' } },
  ]);
  publishMcpSurfaceLedger({ events: bus }, ledger);

  // Query before activation: raw MCP codemode is not activatable without Codemode, while MCP deferred is
  const offQuery = queryToolAccess(offHost.api, [], undefined, { includeActivatable: true });
  assert.equal(offQuery.entries.some((entry) => entry.name === 'mcp__cm__run'), false);
  assert.equal(offQuery.entries.some((entry) => entry.name === 'mcp__def__find'), true);

  // Without Codemode active: raw MCP codemode is unreachable, while MCP deferred activates
  const offOutcome = activateToolNames(offHost.api, ['mcp__cm__run', 'mcp__def__find']);
  assert.deepEqual(offOutcome.activated, ['mcp__def__find']);
  assert.deepEqual(offOutcome.skipped, [{ name: 'mcp__cm__run', reason: 'unreachable' }]);

  // With Codemode active: raw MCP codemode activates cleanly
  const onHost = capabilityHost(tools, ['codemode']);
  Object.assign(onHost.api, { events: bus });
  const onOutcome = activateToolNames(onHost.api, ['mcp__cm__run']);
  assert.deepEqual(onOutcome.activated, ['mcp__cm__run']);
  assert.deepEqual(onOutcome.skipped, []);

  // Verify surfaceReachability directly for hidden / codemode-only / both
  assert.equal(surfaceReachability(resolveBaseToolSurface(tools[1]!, ledger), { codemodeAvailable: false }), 'unreachable');
  assert.equal(surfaceReachability(resolveBaseToolSurface(tools[1]!, ledger), { codemodeAvailable: true }), null);
  assert.equal(surfaceReachability(resolveBaseToolSurface(tools[2]!, ledger), { codemodeAvailable: false }), null);
  setCapabilityStartupBlacklist(onHost.api, []);
});

test('admitsPendingTool blocks per-tool blacklist and scope denial on pending MCP servers', () => {
  const f = capabilityHost([{ name: 'read_mcp_resource', exposure: 'deferred' }], ['read_mcp_resource']);
  const branchWithPerToolBan = [
    { type: 'custom', customType: TOOL_BASE_RECORD, data: { version: 1, baseline: [], load: ['mcp://srv'] } },
    { type: 'custom', customType: TOOL_BLACKLIST_RECORD, data: { version: 1, add: ['mcp__srv__secret'] } },
  ];
  const adm = createToolAdmission(f.api, branchWithPerToolBan);
  assert.equal(adm.admitsPendingServer('srv'), true, 'server remains pending-admitted when sibling tools exist');
  assert.equal(adm.admitsPendingTool('mcp__srv__secret', 'srv'), false, 'per-tool blacklist blocks pending tool');
  assert.equal(adm.admitsPendingTool('mcp__srv__search', 'srv'), true, 'unblocked sibling tool is admitted');

  const root = capabilityHost([{ name: 'read_mcp_resource', exposure: 'deferred' }], ['read_mcp_resource']);
  const child = capabilityHost([{ name: 'read_mcp_resource', exposure: 'deferred' }], ['read_mcp_resource']);
  setCapabilityParent(child.api, root.api, ['mcp__srv__secret']);
  const childAdm = createToolAdmission(child.api, [
    { type: 'custom', customType: TOOL_BASE_RECORD, data: { version: 1, baseline: [], load: ['mcp://srv'] } },
  ]);
  assert.equal(childAdm.admitsPendingTool('mcp__srv__secret', 'srv'), false, 'scope denial blocks pending tool');
  assert.equal(childAdm.admitsPendingTool('mcp__srv__search', 'srv'), true, 'unscoped sibling tool stays admitted');
});
