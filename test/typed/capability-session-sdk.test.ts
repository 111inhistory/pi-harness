/**
 * Real Capability tool-call acceptance for the shared provider policy.
 *
 * The parent session calls the real `capability` tool. That call creates the
 * internal SDK retrieval session, whose requests are captured through the
 * shared offline runtime. Responses and Anthropic are exercised with explicit
 * compat; no provider is contacted and no wire format is reimplemented here.
 */
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { AssistantMessageEventStream } from '@earendil-works/pi-ai/utils/event-stream';
import { clampOpenAIPromptCacheKey } from '@earendil-works/pi-ai/api/openai-prompt-cache';
import {
  fauxProvider, getCurrentTools, InMemoryCredentialStore,
  type Api, type AssistantMessage, type JsonObject, type Message, type Model,
} from '@earendil-works/pi-ai';
import type { AgentMessage } from '@earendil-works/pi-agent-core';
import {
  createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager,
  type AgentSession, type ExtensionAPI,
} from '@earendil-works/pi-coding-agent';

import capabilityExtension, { type CapabilityHookPort } from '../../src/capability/extension.ts';
import { installPresetInstruction } from '../../src/preset/instruction.ts';
import { CAPABILITY_STEP_TOOL_NAME } from '../../src/capability/contracts.ts';
import { activateToolTargets } from '../../src/capability/tool-access.ts';
import { providerSessionPolicy } from '../../src/provider-session.ts';
import { appendPresetState, buildPresetSnapshot, PRESET_STATE_VERSION } from '../../src/preset/state.ts';
import { CAPABILITY_DISCOVERY_RECORD } from '../../src/capability/discovery-record.ts';
import { installHookSurface } from '../../src/hooks/extension.ts';
import { waitFor } from '../../test-support/async.ts';

type ToolResult = Extract<Message, { role: 'toolResult' }>;

interface ObservedRequest {
  readonly messages: AgentMessage[];
  readonly reasoning: string | undefined;
}

type CacheOnPayload = (payload: unknown, model: unknown) => unknown | Promise<unknown>;

interface RetrievalCacheHook {
  readonly onPayload: CacheOnPayload | undefined;
  readonly sessionId: string | undefined;
  readonly model: Model<Api>;
}

interface Scenario {
  readonly parentRequests: ObservedRequest[];
  readonly retrievalRequests: ObservedRequest[];
  readonly retrievalHooks: RetrievalCacheHook[];
  readonly parentSessionId: string;
  readonly parentExecutions: number;
  readonly manualExecutions: number;
  readonly capabilityResult: ToolResult;
  readonly discoveryRecordCount: number;
  readonly traceText: string;
  readonly capabilityEntryId: string;

  readonly usageEntries: Array<{ readonly kind: string; readonly provider: string; readonly model: string; readonly totalTokens: number }>;
  readonly errors: unknown[];
}

function assistant(
  model: Model<Api>,
  content: AssistantMessage['content'],
  stopReason: AssistantMessage['stopReason'],
): AssistantMessage {
  return {
    role: 'assistant',
    api: model.api,
    provider: model.provider,
    model: model.id,
    content,
    stopReason,
    timestamp: Date.now(),
    usage: {
      input: 1, output: 1, totalTokens: 2, cacheRead: 0, cacheWrite: 0,
      cost: { input: 0, output: 0, total: 0, cacheRead: 0, cacheWrite: 0 },
    },
  };
}

function call(model: Model<Api>, id: string, name: string, arguments_: JsonObject): AssistantMessage {
  return assistant(model, [{ type: 'toolCall', id, name, arguments: arguments_ }], 'toolUse');
}

/** Usage the Capability retrieval attributed to this session's totals. */
function capabilityUsage(session: AgentSession): Array<{ totalTokens: number }> {
  return session.sessionManager.getEntries().flatMap(entry =>
    entry.type === 'usage' && entry.kind === 'capability' ? [{ totalTokens: entry.usage.totalTokens }] : []);
}

function latestResult(messages: readonly AgentMessage[], name: string): ToolResult {
  const result = messages.findLast((message): message is ToolResult =>
    message.role === 'toolResult' && message.toolName === name);
  assert.ok(result, `missing ${name} result`);
  return result;
}

function textOf(result: Pick<ToolResult, 'content'>): string {
  return result.content.flatMap((part) => part.type === 'text' ? [part.text] : []).join('\n');
}

function toolNames(messages: readonly AgentMessage[]): string[] {
  return getCurrentTools(messages).map((tool) => tool.name);
}

async function runScenario(api: 'openai-responses' | 'anthropic-messages', activateDuringDiscovery = false): Promise<Scenario> {
  const cwd = await mkdtemp(path.join(tmpdir(), `pi-capability-session-${api}-`));
  const agentDir = path.join(cwd, 'agent');
  await mkdir(agentDir, { recursive: true });
  const previousAgentDir = process.env['PI_CODING_AGENT_DIR'];
  const previousSocketDir = process.env['PI_SUBAGENT_SOCKET_DIR'];
  process.env['PI_CODING_AGENT_DIR'] = agentDir;
  process.env['PI_SUBAGENT_SOCKET_DIR'] = path.join(cwd, 'uds');
  let session: AgentSession | undefined;
  try {
    const faux = fauxProvider({ models: [{ id: 'capability-session-fixture', reasoning: true }] });
    const runtime = await ModelRuntime.create({
      credentials: new InMemoryCredentialStore(), modelsPath: null, refreshOnCreate: false,
    });
    runtime.registerNativeProvider(faux.provider);
    runtime.getAuth = async () => ({ auth: { apiKey: 'offline-fixture' }, env: {} });
    runtime.hasConfiguredAuth = () => true;
    const model = {
      ...faux.models[0]!,
      api,
      compat: api === 'openai-responses'
        ? { supportsMidConvoSystemMessages: true, supportsAdditionalTools: true }
        : { supportsMidConvoSystemMessages: true, supportsMidConvoToolChanges: true },
    } as Model<Api>;

    const parentRequests: ObservedRequest[] = [];
    const retrievalRequests: ObservedRequest[] = [];
    const retrievalHooks: RetrievalCacheHook[] = [];
    let extensionApi: ExtensionAPI | undefined;
    let parentExecutions = 0;
    let manualExecutions = 0;

    runtime.streamSimple = (_requestModel, context, options) => {
      const internal = toolNames(context.messages).includes(CAPABILITY_STEP_TOOL_NAME);
      const observed: ObservedRequest = {
        messages: structuredClone(context.messages) as AgentMessage[],
        reasoning: options?.reasoning,
      };
      const stream = new AssistantMessageEventStream();
      let reply: AssistantMessage;
      if (internal) {
        retrievalRequests.push(observed);
        retrievalHooks.push({
          onPayload: options?.onPayload as CacheOnPayload | undefined,
          sessionId: options?.sessionId,
          model: _requestModel as Model<Api>,
        });
        const step = retrievalRequests.length;
        if (step === 1) {
          reply = call(model, 'retrieval-parent-attempt', 'parent_probe', {});
        } else if (step === 2) {
          reply = call(model, 'retrieval-manual-attempt', 'manual_parent', {});
        } else if (step === 3) {
          reply = call(model, 'retrieval-search', CAPABILITY_STEP_TOOL_NAME, { queries: ['fixture_slides'] });
        } else if (step === 4) {
          if (activateDuringDiscovery) {
            assert.ok(extensionApi);
            extensionApi.setActiveTools([...extensionApi.getActiveTools(), 'fixture_slides']);
            assert.ok(extensionApi.getActiveTools().includes('fixture_slides'));
          }
          reply = call(model, 'retrieval-finish', CAPABILITY_STEP_TOOL_NAME, {
            refs: ['tool://fixture_slides'], finish: true,
          });
        } else {
          reply = assistant(model, [{ type: 'text', text: 'retrieval done' }], 'stop');
        }
      } else {
        parentRequests.push(observed);
        reply = parentRequests.length === 1
          ? call(model, 'parent-capability', 'capability', {})
          : assistant(model, [{ type: 'text', text: 'parent done' }], 'stop');
      }
      stream.push({ type: 'done', reason: reply.stopReason as 'stop' | 'toolUse', message: reply });
      stream.end();
      return stream;
    };

    const settingsManager = SettingsManager.inMemory({
      compaction: { enabled: false }, retry: { enabled: false }, cacheWarming: 'off',
    });
    const resourceLoader = new DefaultResourceLoader({
      cwd, agentDir, settingsManager,
      noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
      extensionFactories: [{
        name: 'capability-session-fixture',
        factory(pi: ExtensionAPI) {
          extensionApi = pi;
          installPresetInstruction(pi);
          capabilityExtension(pi);
          pi.registerTool({
            name: 'parent_probe',
            label: 'Parent probe',
            description: 'A parent-only tool that retrieval must never execute.',
            parameters: { type: 'object', properties: {} },
            defaultActive: true,
            async execute() {
              parentExecutions += 1;
              return { content: [{ type: 'text' as const, text: 'PARENT_EXECUTED' }], details: {} };
            },
          });
          pi.registerTool({
            name: 'manual_parent',
            label: 'Manual parent',
            description: 'A user-authorized manual tool whose interface must not move into retrieval.',
            parameters: { type: 'object', properties: {} },
            defaultActive: false,
            async execute() {
              manualExecutions += 1;
              return { content: [{ type: 'text' as const, text: 'MANUAL_EXECUTED' }], details: {} };
            },
          });
          pi.registerTool({
            name: 'fixture_slides',
            label: 'Fixture slides',
            description: 'A selectable local fixture capability.',
            parameters: { type: 'object', properties: {} },
            defaultActive: false,
            async execute() {
              return { content: [{ type: 'text' as const, text: 'FIXTURE_EXECUTED' }], details: {} };
            },
          });
        },
      }],
    });
    await resourceLoader.reload();
    assert.deepEqual(resourceLoader.getExtensions().errors, []);

    const sessionManager = SessionManager.create(cwd, path.join(cwd, 'sessions'));
    appendPresetState({
      appendEntry: (customType, data) => sessionManager.appendCustomEntry(customType, data),
    }, {
      version: PRESET_STATE_VERSION,
      snapshot: buildPresetSnapshot({ name: 'parent-preset', instructions: 'CURRENT_PARENT_PRESET' }),
    });
    session = (await createAgentSession({
      cwd, agentDir, modelRuntime: runtime, model, settingsManager, resourceLoader, sessionManager,
      thinkingLevel: 'medium',
    })).session;
    const errors: unknown[] = [];
    await session.bindExtensions({ onError: (error) => errors.push(error) });
    // The user activates the manual tool: discovery/membership is a dynamic
    // collection entry, not a permission grant.
    assert.ok(extensionApi);
    const activation = activateToolTargets(extensionApi, extensionApi, session.sessionManager.getBranch(), ['manual_parent']);
    assert.deepEqual(activation.activated, ['manual_parent']);
    await session.prompt('Find reusable capabilities for this task.');

    const capabilityEntry = session.sessionManager.getBranch().find((entry) =>
      entry.type === 'message' && entry.message.role === 'assistant'
      && entry.message.content.some((block) => block.type === 'toolCall' && block.id === 'parent-capability'));
    assert.ok(capabilityEntry, 'the parent capability tool call is persisted in its assistant entry');
    const sessionFile = session.sessionManager.getSessionFile();
    assert.ok(sessionFile, 'the SDK session persists to disk, so diagnostics have a destination');
    const traceText = await readFile(path.join(agentDir, 'stats', `${session.sessionManager.getSessionId()}.jsonl`), 'utf8');

    return {
      parentRequests,
      retrievalRequests,
      retrievalHooks,
      parentSessionId: session.sessionManager.getSessionId(),
      parentExecutions,
      manualExecutions,
      capabilityResult: latestResult(session.messages, 'capability'),
      discoveryRecordCount: session.sessionManager.getBranch().filter(
        entry => entry.type === 'custom' && entry.customType === CAPABILITY_DISCOVERY_RECORD,
      ).length,
      traceText,
      capabilityEntryId: capabilityEntry.id,

      usageEntries: session.sessionManager.getEntries().flatMap(entry => entry.type === 'usage'
        ? [{ kind: entry.kind, provider: entry.provider, model: entry.model, totalTokens: entry.usage.totalTokens }]
        : []),
      errors,
    };
  } finally {
    try {
      await session?.dispose();
    } finally {
      if (previousAgentDir === undefined) delete process.env['PI_CODING_AGENT_DIR'];
      else process.env['PI_CODING_AGENT_DIR'] = previousAgentDir;
      if (previousSocketDir === undefined) delete process.env['PI_SUBAGENT_SOCKET_DIR'];
      else process.env['PI_SUBAGENT_SOCKET_DIR'] = previousSocketDir;
      await rm(cwd, { recursive: true, force: true });
    }
  }
}

for (const api of ['openai-responses', 'anthropic-messages'] as const) {
  test(`real capability retrieval keeps ${api} parent context and blocks parent execution`, { timeout: 30_000 }, async () => {
    const scenario = await runScenario(api);
    assert.deepEqual(scenario.errors, []);
    assert.ok(scenario.parentRequests.length >= 2);
    assert.ok(scenario.retrievalRequests.length >= 4);

    const parentTools = toolNames(scenario.parentRequests[0]!.messages);
    assert.ok(parentTools.includes('parent_probe'), 'the parent declaration is present before retrieval');
    assert.ok(parentTools.includes('manual_parent'), 'the dynamically activated manual tool is present in the parent request');

    const retrievalTools = toolNames(scenario.retrievalRequests[0]!.messages);
    const retrievalSystemMessages = scenario.retrievalRequests[0]!.messages
      .filter((message) => message.role === 'system');
    const retrievalPreamble = String(retrievalSystemMessages.at(-1)?.sections?.['preamble'] ?? '');
    const retrievalAddendum = String(retrievalSystemMessages.at(-1)?.sections?.['addendum'] ?? '');
    assert.match(retrievalPreamble, /CURRENT_PARENT_PRESET/,
      'real internal retrieval inherits the current parent preset in its system prompt');
    assert.doesNotMatch(retrievalAddendum, /CURRENT_PARENT_PRESET/,
      'retrieval addendum does not duplicate the inherited parent preset');
    const parentNonManual = parentTools.filter((name) => name !== 'manual_parent');
    assert.deepEqual(
      retrievalTools.slice(0, parentNonManual.length),
      parentNonManual,
      'the inherited declaration prefix is preserved in order',
    );
    assert.equal(retrievalTools.at(-1), CAPABILITY_STEP_TOOL_NAME, 'capability_step is appended at the tail');

    for (const request of scenario.retrievalRequests) {
      assert.equal(request.reasoning, 'medium', 'the parent medium thinking level is inherited');
    }

    const parentAttempt = latestResult(scenario.retrievalRequests[1]!.messages, 'parent_probe');
    assert.equal(parentAttempt.isError, true);
    assert.match(textOf(parentAttempt), /unavailable in capability discovery|Only retrieval tools may execute/);
    const manualAttempt = latestResult(scenario.retrievalRequests[2]!.messages, 'manual_parent');
    assert.equal(manualAttempt.isError, true, 'an inherited dynamic declaration is not callable in retrieval');
    assert.match(textOf(manualAttempt), /unavailable in capability discovery|Only retrieval tools may execute/);
    assert.equal(scenario.parentExecutions, 0, 'the parent execute handle was never invoked');
    assert.equal(scenario.manualExecutions, 0, 'the manual execute handle was never invoked');

    assert.equal(scenario.capabilityResult.isError, false);
    const details = scenario.capabilityResult.details as { status?: string; endReason?: string } | undefined;
    assert.equal(details?.status, 'ok');
    assert.equal(details?.endReason, 'finished');

    // On-disk trace: one `capability.discovery` line keyed by the entry that
    // owns the outer tool call, with the raw steps and the settled result.
    const traceLines = scenario.traceText.trimEnd().split('\n');
    assert.equal(traceLines.length, 1, 'one diagnostic line per settled discovery');
    const trace = JSON.parse(traceLines[0]!) as { id: string; type: string; data: Record<string, unknown> };
    assert.equal(trace.id, scenario.capabilityEntryId, 'the trace is keyed by the entry owning the outer capability tool call');
    assert.equal(trace.type, 'capability.discovery');
    assert.equal(typeof trace.data['triggeredAt'], 'string');
    assert.ok(!Number.isNaN(Date.parse(String(trace.data['triggeredAt']))), 'triggeredAt is an ISO timestamp');
    assert.deepEqual(trace.data['trigger'], { kind: 'tool_call' });
    assert.equal(trace.data['toolCallId'], 'parent-capability');
    interface TracedStep {
      queries: string[]; refs: string[]; finish: boolean; feedback: ToolResult['content'];
      result: { selection: { accepted: string[] }; searches: Array<{ query: string }> };
    }
    const tracedSteps = trace.data['steps'] as TracedStep[];
    assert.equal(tracedSteps.length, 2, 'every capability_step submission is traced in call order');
    assert.deepEqual([tracedSteps[0]!.queries, tracedSteps[0]!.refs, tracedSteps[0]!.finish], [['fixture_slides'], [], false]);
    assert.deepEqual(tracedSteps[0]!.result.searches.map((search) => search.query), ['fixture_slides']);
    assert.deepEqual([tracedSteps[1]!.queries, tracedSteps[1]!.refs, tracedSteps[1]!.finish], [[], ['tool://fixture_slides'], true]);
    assert.deepEqual(tracedSteps[1]!.result.selection.accepted, ['tool://fixture_slides']);
    // The diagnostic keeps the exact result blocks the internal agent returned,
    // read back from the request the real retrieval model actually received;
    // the typed details above stay diagnostic-only and are not model input.
    const modelFeedback = (toolCallId: string): ToolResult['content'] | undefined => {
      const message = scenario.retrievalRequests
        .flatMap((request) => request.messages)
        .find((candidate): candidate is ToolResult => candidate.role === 'toolResult' && candidate.toolCallId === toolCallId);
      return message?.content;
    };
    assert.deepEqual(tracedSteps[0]!.feedback, modelFeedback('retrieval-search'),
      'the traced search feedback is exactly the capability_step content the retrieval model received');
    // The accepted finish terminates the internal run, so its result is never
    // sent back; the diagnostic still retains the blocks that would have been.
    assert.equal(modelFeedback('retrieval-finish'), undefined,
      'a terminating capability_step result never reaches a later retrieval request');
    assert.match(textOf({ content: tracedSteps[1]!.feedback }), /"endReason":"finished"/);
    const tracedResult = trace.data['result'] as { status?: string; endReason?: string; published?: boolean };
    assert.equal(tracedResult.status, 'ok');
    assert.equal(tracedResult.endReason, 'finished');
    assert.equal(tracedResult.published, true);

    // The retrieval session is the only record of its own model calls; they are
    // attributed to this branch once, and the inherited parent turns (already
    // reported here) are not counted a second time.
    assert.deepEqual(scenario.usageEntries, [{
      kind: 'capability',
      provider: 'faux',
      model: 'capability-session-fixture',
      // Every retrieval reply reports 1 input + 1 output token.
      totalTokens: 2 * scenario.retrievalRequests.length,
    }]);

    assert.deepEqual(providerSessionPolicy({
      api,
      compat: api === 'openai-responses'
        ? { supportsMidConvoSystemMessages: true, supportsAdditionalTools: true }
        : { supportsMidConvoSystemMessages: true, supportsMidConvoToolChanges: true },
    }), {
      transport: api === 'openai-responses' ? 'responses' : 'anthropic',
      midConversationSystemMessages: true,
      toolAdditions: true,
      toolSameNameUpdates: true,
      midConversationEffort: 'none',
    });

    const cacheHook = scenario.retrievalHooks[0];
    assert.ok(cacheHook);
    const onPayload = cacheHook.onPayload;
    assert.ok(onPayload, 'the retrieval cache installer must compose an onPayload hook');
    assert.notEqual(cacheHook.sessionId, scenario.parentSessionId, 'retrieval keeps its own local manager id');
    if (api === 'openai-responses') {
      const nativeKey = clampOpenAIPromptCacheKey(cacheHook.sessionId);
      assert.ok(nativeKey);
      const adapted = await onPayload(
        { prompt_cache_key: nativeKey },
        cacheHook.model,
      ) as Record<string, unknown>;
      assert.equal(adapted['prompt_cache_key'], scenario.parentSessionId, 'capability root defaults to the parent key');
    } else {
      const payload = { messages: [] };
      const adapted = await onPayload(payload, cacheHook.model);
      assert.deepEqual(adapted, payload, 'Anthropic payloads are never given OpenAI cache fields');
    }

    // The inherited declaration is kept (only lazy and blacklisted names are
    // filtered), while execution stays isolated by the retrieval admission hook.
    assert.ok(
      retrievalTools.includes('manual_parent'),
      `a dynamically activated declaration is inherited into retrieval: ${JSON.stringify({ parentTools, retrievalTools })}`,
    );
  });
}


async function runCapabilityLifecycleCase(
  mode: 'navigate' | 'shutdown' | 'cancel' | 'abort' | 'background' | 'background-navigate' | 'background-revoke',
): Promise<void> {
  const cwd = await mkdtemp(path.join(tmpdir(), 'pi-capability-lifecycle-'));
  const agentDir = path.join(cwd, 'agent');
  await mkdir(agentDir, { recursive: true });
  const previousAgentDir = process.env['PI_CODING_AGENT_DIR'];
  const previousSocketDir = process.env['PI_SUBAGENT_SOCKET_DIR'];
  process.env['PI_CODING_AGENT_DIR'] = agentDir;
  process.env['PI_SUBAGENT_SOCKET_DIR'] = path.join(cwd, 'uds');
  const originalInMemory = SessionManager.inMemory;
  const childManagers: SessionManager[] = [];
  let session: AgentSession | undefined;
  try {
    const faux = fauxProvider({ models: [{ id: 'capability-lifecycle-fixture', reasoning: true }] });
    const runtime = await ModelRuntime.create({
      credentials: new InMemoryCredentialStore(), modelsPath: null, refreshOnCreate: false,
    });
    runtime.registerNativeProvider(faux.provider);
    runtime.getAuth = async () => ({ auth: { apiKey: 'offline-fixture' }, env: {} });
    runtime.hasConfiguredAuth = () => true;
    const model = {
      ...faux.models[0]!, api: 'openai-responses',
      compat: { supportsMidConvoSystemMessages: true, supportsAdditionalTools: true },
    } as Model<Api>;

    let retrievalCalls = 0;
    let parentCalls = 0;
    let hookPort: CapabilityHookPort | undefined;
    const backgroundMode = mode.startsWith('background');
    let gateRetrieval = true;
    let releaseHeldRetrieval: (() => void) | undefined;
    runtime.streamSimple = (_requestModel, context, options) => {
      const stream = new AssistantMessageEventStream();
      if (!toolNames(context.messages).includes(CAPABILITY_STEP_TOOL_NAME)) {
        parentCalls += 1;
        const reply = assistant(model, [{ type: 'text', text: 'parent done' }], 'stop');
        stream.push({ type: 'done', reason: 'stop', message: reply });
        stream.end();
        return stream;
      }
      retrievalCalls += 1;
      const finish = (aborted: boolean): void => {
        const reply = aborted
          ? assistant(model, [], 'error')
          : retrievalCalls === 1
            ? call(model, 'lifecycle-search', CAPABILITY_STEP_TOOL_NAME, { queries: ['fixture_slides'] })
            : call(model, 'lifecycle-finish', CAPABILITY_STEP_TOOL_NAME, {
              refs: ['tool://fixture_slides'], finish: true,
            });
        if (aborted) stream.push({ type: 'error', reason: 'error', error: reply });
        else stream.push({ type: 'done', reason: reply.stopReason as 'toolUse' | 'stop', message: reply });
        stream.end();
      };
      if (retrievalCalls === 2 && gateRetrieval) {
        let settled = false;
        releaseHeldRetrieval = () => { if (!settled) { settled = true; finish(false); } };
        options?.signal?.addEventListener('abort', () => { if (!settled) { settled = true; finish(true); } }, { once: true });
        return stream;
      }
      finish(false);
      return stream;
    };

    const settingsManager = SettingsManager.inMemory({
      packages: [], extensions: [], retry: { enabled: false }, compaction: { enabled: false }, cacheWarming: 'off',
    });
    const entryPath = fileURLToPath(new URL('../../extensions/capability.ts', import.meta.url));
    const loader = new DefaultResourceLoader({
      cwd, agentDir, settingsManager,
      noExtensions: true, noSkills: true, noThemes: true, noPromptTemplates: true, noContextFiles: true,
      additionalExtensionPaths: backgroundMode ? [] : [entryPath],
      extensionFactories: [{
        name: 'capability-lifecycle-tools',
        factory(pi) {
          if (backgroundMode) hookPort = capabilityExtension(pi);
          pi.registerTool({
            name: 'fixture_slides', label: 'Fixture slides', description: 'A selectable local fixture capability.',
            parameters: { type: 'object', properties: {} }, defaultActive: false,
            async execute() { return { content: [{ type: 'text' as const, text: 'FIXTURE_EXECUTED' }], details: {} }; },
          });
        },
      }, {
        name: 'capability-lifecycle-cancel',
        factory(pi) {
          pi.on('session_before_tree', () => mode === 'cancel' ? { cancel: true } : undefined);
        },
      }],
    });
    await loader.reload();
    assert.deepEqual(loader.getExtensions().errors, []);
    session = (await createAgentSession({
      cwd, agentDir, modelRuntime: runtime, model, settingsManager, resourceLoader: loader,
      sessionManager: SessionManager.inMemory(cwd),
    })).session;
    const errors: unknown[] = [];
    await session.bindExtensions({ onError: (error) => errors.push(error) });
    assert.deepEqual(errors, []);

    const anchor = session.sessionManager.appendMessage({ role: 'user', content: 'lifecycle anchor', timestamp: Date.now() });
    const later = session.sessionManager.appendMessage({ role: 'user', content: 'lifecycle later', timestamp: Date.now() + 1 });
    assert.equal(session.sessionManager.getLeafId(), later);
    const tool = session.getToolDefinition('capability');
    assert.ok(tool);
    const context = session.extensionRunner.createToolContext('lifecycle-capability', undefined);
    if (backgroundMode) {
      assert.ok(hookPort);
      const { branchEpoch } = hookPort.snapshot(context);
      let publish = true;
      const request = { branchEpoch, seed: 'background seed', canPublish: () => publish };
      assert.deepEqual(hookPort.discover(context, { ...request, deadline: performance.now() - 1 }), { accepted: false, reason: 'cancelled' });
      const pending = hookPort.discover(context, request);
      assert.equal(pending.accepted, true);
      await waitFor(() => retrievalCalls >= 2, { label: 'held background retrieval model' });
      assert.deepEqual(hookPort.discover(context, request), { accepted: false, reason: 'suppressed' });
      if (mode === 'background-navigate') {
        await session.navigateTree(anchor);
        assert.equal(hookPort.activate(context, { branchEpoch, targets: ['fixture_slides'] }), undefined);
      } else if (mode === 'background-revoke') {
        publish = false;
        assert.deepEqual(hookPort.discover(context, request), { accepted: false, reason: 'suppressed' },
          'revocation does not release the slot while the underlying retrieval is still running');
      } else {
        await session.prompt('Complete the Main turn without tools.');
        assert.equal(hookPort.branchEpoch(), branchEpoch, 'settling a turn keeps the branch lease');
      }
      releaseHeldRetrieval?.();
      const expected = mode === 'background' ? 'published' : 'cancelled';
      assert.equal(await pending.done, expected);
      assert.equal(session.getActiveToolNames().includes('fixture_slides'), mode === 'background');
      assert.equal(session.sessionManager.getBranch().filter(entry =>
        entry.type === 'custom' && entry.customType === CAPABILITY_DISCOVERY_RECORD).length, mode === 'background' ? 1 : 0);
      assert.equal(parentCalls, mode === 'background' ? 1 : 0, 'publication does not wake Main');
      if (mode === 'background-navigate') {
        assert.deepEqual(capabilityUsage(session), [],
          'a background retrieval that lost its branch records no cost on the new one');
      } else {
        assert.deepEqual(capabilityUsage(session), [{ totalTokens: 2 * retrievalCalls }],
          'a background retrieval attributes its cost to the branch it served');
      }
      return;
    }
    SessionManager.inMemory = (...args: Parameters<typeof originalInMemory>): SessionManager => {
      const manager = originalInMemory(...args);
      childManagers.push(manager);
      return manager;
    };
    const caller = new AbortController();
    const pending = tool.execute('lifecycle-capability', {}, mode === 'abort' ? caller.signal : undefined, undefined, context);
    await waitFor(() => retrievalCalls >= 2, { label: 'held retrieval model' });
    assert.equal(childManagers.length, 1, 'the real retrieval created one independent SessionManager (actual constructor identity)');
    const child = childManagers[0]!;
    if (mode === 'abort') {
      caller.abort();
    } else if (mode === 'navigate') {
      await session.navigateTree(anchor);
    } else if (mode === 'cancel') {
      const navigation = await session.navigateTree(anchor);
      assert.equal(navigation.cancelled, true);
    } else {
      await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' });
    }
    releaseHeldRetrieval?.();
    const outcome = await pending;
    const details = outcome.details as { status?: string; endReason?: string } | undefined;
    assert.equal(details?.endReason, 'cancelled');
    assert.equal(outcome.isError, true);
    assert.equal(session.getActiveToolNames().includes('fixture_slides'), false,
      'the invalidated retrieval must not activate its old selection');
    assert.equal(session.sessionManager.getBranch().filter((entry) =>
      entry.type === 'custom' && entry.customType === CAPABILITY_DISCOVERY_RECORD).length, 0,
    'the invalidated retrieval must not publish a discovery record on the new branch');
    if (mode === 'abort') {
      // Cancelling a run does not move the branch, so the model calls it already
      // paid for still belong to this session's totals.
      assert.deepEqual(capabilityUsage(session), [{ totalTokens: 2 * retrievalCalls }],
        'a cancelled retrieval attributes the model calls it already spent');
      return;
    }
    assert.deepEqual(capabilityUsage(session), [],
      'a replaced or invalidated branch receives no cost from the abandoned retrieval');

    const parentBranch = session.sessionManager.getBranch().map((entry) => entry.id);
    child.appendMessage({ role: 'user', content: 'child-only append', timestamp: Date.now() + 2 });
    assert.deepEqual(session.sessionManager.getBranch().map((entry) => entry.id), parentBranch,
      'an independent retrieval SessionManager append must not mutate the parent branch');

    gateRetrieval = false;
    retrievalCalls = 0;
    const childManagersBeforeFresh = childManagers.length;
    const freshContext = session.extensionRunner.createToolContext('fresh-capability', undefined);
    const fresh = await tool.execute('fresh-capability', {}, undefined, undefined, freshContext);
    const freshDetails = fresh.details as { status?: string; endReason?: string } | undefined;
    if (mode === 'shutdown') {
      assert.equal(freshDetails?.endReason, 'cancelled');
      assert.equal(childManagers.length, childManagersBeforeFresh,
        'a disposed Capability manager must not open a fresh SDK retrieval session');
      assert.equal(retrievalCalls, 0, 'a disposed manager must not dispatch a retrieval model request');
      assert.equal(session.getActiveToolNames().includes('fixture_slides'), false);
      assert.equal(session.sessionManager.getBranch().filter((entry) =>
        entry.type === 'custom' && entry.customType === CAPABILITY_DISCOVERY_RECORD).length, 0,
      'a disposed manager must not publish or activate after shutdown');
    } else {
      assert.equal(freshDetails?.status, 'ok');
      assert.equal(freshDetails?.endReason, 'finished');
      assert.equal(childManagers.length, childManagersBeforeFresh + 1,
        'an invalidated manager must open a fresh retrieval session');
      assert.equal(retrievalCalls, 2, 'a fresh retrieval must dispatch its search and finish requests');
      assert.equal(session.getActiveToolNames().includes('fixture_slides'), true,
        'a successful or cancelled tree transition invalidates but does not dispose the Capability manager');
      assert.equal(session.sessionManager.getBranch().filter((entry) =>
        entry.type === 'custom' && entry.customType === CAPABILITY_DISCOVERY_RECORD).length, 1);
      assert.deepEqual(capabilityUsage(session), [{ totalTokens: 2 * retrievalCalls }],
        'the fresh retrieval attributes its own cost to the current branch');
    }
    if (mode !== 'shutdown') await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' });
  } finally {
    SessionManager.inMemory = originalInMemory;
    try { session?.dispose(); } finally {
      if (previousAgentDir === undefined) delete process.env['PI_CODING_AGENT_DIR'];
      else process.env['PI_CODING_AGENT_DIR'] = previousAgentDir;
      if (previousSocketDir === undefined) delete process.env['PI_SUBAGENT_SOCKET_DIR'];
      else process.env['PI_SUBAGENT_SOCKET_DIR'] = previousSocketDir;
      await rm(cwd, { recursive: true, force: true });
    }
  }
}

test('SDK tree navigation vs shutdown: invalidate keeps retrieval usable; dispose blocks fresh publication', { timeout: 30_000 }, async () => {
  await runCapabilityLifecycleCase('navigate');
  await runCapabilityLifecycleCase('shutdown');
});

test('cancelled SDK tree navigation uses invalidation, not disposal, and allows a fresh retrieval', { timeout: 30_000 }, async () => {
  await runCapabilityLifecycleCase('cancel');
});

test('caller cancellation keeps the retrieval cost it already spent', { timeout: 30_000 }, async () => {
  await runCapabilityLifecycleCase('abort');
});
test('explicit Capability does not publish a tool activated after search', async () => {
  const scenario = await runScenario('openai-responses', true);
  assert.equal(scenario.capabilityResult.isError, false);
  assert.match(textOf(latestResult(scenario.retrievalRequests.at(-1)!.messages, CAPABILITY_STEP_TOOL_NAME)), /tool:\/\/fixture_slides/);
  assert.deepEqual((scenario.capabilityResult.details as { tools: unknown[] }).tools, []);
  assert.equal(scenario.discoveryRecordCount, 0);
});

test('background Capability can publish after Main settles without waking it', async () => {
  await runCapabilityLifecycleCase('background');
});

test('background Capability loses write authority when Main navigates to another branch', async () => {
  await runCapabilityLifecycleCase('background-navigate');
});

test('background Capability checks final publication authority after its held retrieval', async () => {
  await runCapabilityLifecycleCase('background-revoke');
});

/**
 * A Hook owns the diagnostic source and binds it to its trigger entry; the
 * background Capability run only receives that writer. The trace must land on
 * disk once, keyed by the Hook trigger, and name the Hook as its trigger.
 */
async function runBackgroundDiagnosticCase(): Promise<void> {
  const cwd = await mkdtemp(path.join(tmpdir(), 'pi-capability-diagnostic-'));
  const agentDir = path.join(cwd, 'agent');
  await mkdir(agentDir, { recursive: true });
  await writeFile(path.join(agentDir, 'hooks.toml'), `version = 1
[hooks.fixture-hook]
on = 'before_agent_start'
actions = [{ type = 'discoverCapability' }]
`);
  const previousAgentDir = process.env['PI_CODING_AGENT_DIR'];
  const previousSocketDir = process.env['PI_SUBAGENT_SOCKET_DIR'];
  process.env['PI_CODING_AGENT_DIR'] = agentDir;
  process.env['PI_SUBAGENT_SOCKET_DIR'] = path.join(cwd, 'uds');
  let session: AgentSession | undefined;
  try {
    const faux = fauxProvider({ models: [{ id: 'capability-diagnostic-fixture', reasoning: true }] });
    const runtime = await ModelRuntime.create({
      credentials: new InMemoryCredentialStore(), modelsPath: null, refreshOnCreate: false,
    });
    runtime.registerNativeProvider(faux.provider);
    runtime.getAuth = async () => ({ auth: { apiKey: 'offline-fixture' }, env: {} });
    runtime.hasConfiguredAuth = () => true;
    const model = {
      ...faux.models[0]!, api: 'openai-responses',
      compat: { supportsMidConvoSystemMessages: true, supportsAdditionalTools: true },
    } as Model<Api>;

    let retrievalCalls = 0;
    runtime.streamSimple = (_requestModel, context) => {
      const stream = new AssistantMessageEventStream();
      if (!toolNames(context.messages).includes(CAPABILITY_STEP_TOOL_NAME)) {
        const reply = assistant(model, [{ type: 'text', text: 'parent done' }], 'stop');
        stream.push({ type: 'done', reason: 'stop', message: reply });
        stream.end();
        return stream;
      }
      retrievalCalls += 1;
      const reply = retrievalCalls === 1
        ? call(model, 'diagnostic-search', CAPABILITY_STEP_TOOL_NAME, { queries: ['fixture_slides'] })
        : call(model, 'diagnostic-finish', CAPABILITY_STEP_TOOL_NAME, { refs: ['tool://fixture_slides'], finish: true });
      stream.push({ type: 'done', reason: reply.stopReason as 'toolUse' | 'stop', message: reply });
      stream.end();
      return stream;
    };

    const settingsManager = SettingsManager.inMemory({
      packages: [], extensions: [], retry: { enabled: false }, compaction: { enabled: false }, cacheWarming: 'off',
    });
    let done: Promise<unknown> | undefined;
    const loader = new DefaultResourceLoader({
      cwd, agentDir, settingsManager,
      noExtensions: true, noSkills: true, noThemes: true, noPromptTemplates: true, noContextFiles: true,
      extensionFactories: [{
        name: 'capability-diagnostic-tools',
        factory(pi) {
          const hookPort = capabilityExtension(pi);
          installHookSurface(pi, { ...hookPort, discover(ctx, request) {
            const discovery = hookPort.discover(ctx, request);
            if (discovery.accepted) done = discovery.done;
            return discovery;
          } });
          pi.registerTool({
            name: 'fixture_slides', label: 'Fixture slides', description: 'A selectable local fixture capability.',
            parameters: { type: 'object', properties: {} }, defaultActive: false,
            async execute() { return { content: [{ type: 'text' as const, text: 'FIXTURE_EXECUTED' }], details: {} }; },
          });
        },
      }],
    });
    await loader.reload();
    assert.deepEqual(loader.getExtensions().errors, []);
    session = (await createAgentSession({
      cwd, agentDir, modelRuntime: runtime, model, settingsManager, resourceLoader: loader,
      sessionManager: SessionManager.create(cwd, path.join(cwd, 'sessions')),
    })).session;
    const errors: unknown[] = [];
    await session.bindExtensions({ onError: (error) => errors.push(error) });
    assert.deepEqual(errors, []);

    await session.prompt('hook trigger');
    assert.ok(done, 'the Hook discovery request is accepted');
    assert.equal(await done, 'published');
    assert.deepEqual(errors, []);
    assert.equal(session.getActiveToolNames().includes('fixture_slides'), true);

    const traceLines = (await readFile(path.join(agentDir, 'stats', `${session.sessionManager.getSessionId()}.jsonl`), 'utf8'))
      .trimEnd().split('\n');
    assert.equal(traceLines.length, 2, 'the Hook decision and discovery each write one line');
    const traces = traceLines.map(line => JSON.parse(line) as { id: string; type: string; data: Record<string, unknown> });
    const hook = traces.find(record => /^hook\.fixture-hook\.[a-f0-9]{8}$/.test(record.type));
    const trace = traces.find(record => record.type === 'capability.discovery');
    const trigger = session.sessionManager.getBranch().find(entry => entry.type === 'message' && entry.message.role === 'user');
    assert.ok(hook && trace && trigger);
    assert.equal(hook.id, trigger.id);
    assert.equal(trace.id, trigger.id);
    assert.deepEqual(hook.data['decisions'], [{ action: 'discoverCapability', outcome: 'accepted' }]);
    assert.deepEqual(trace.data['trigger'], { kind: 'hook', name: 'fixture-hook' });
    assert.equal(trace.data['toolCallId'], undefined, 'a Hook run has no manual tool call id');
    const tracedSteps = trace.data['steps'] as Array<{ queries: string[]; refs: string[]; finish: boolean }>;
    assert.deepEqual(tracedSteps.map((step) => [step.queries, step.refs, step.finish]), [
      [['fixture_slides'], [], false],
      [[], ['tool://fixture_slides'], true],
    ]);
    const tracedResult = trace.data['result'] as { status?: string; endReason?: string; published?: boolean };
    assert.equal(tracedResult.status, 'ok');
    assert.equal(tracedResult.endReason, 'finished');
    assert.equal(tracedResult.published, true);
  } finally {
    try {
      await session?.dispose();
    } finally {
      if (previousAgentDir === undefined) delete process.env['PI_CODING_AGENT_DIR'];
      else process.env['PI_CODING_AGENT_DIR'] = previousAgentDir;
      if (previousSocketDir === undefined) delete process.env['PI_SUBAGENT_SOCKET_DIR'];
      else process.env['PI_SUBAGENT_SOCKET_DIR'] = previousSocketDir;
      await rm(cwd, { recursive: true, force: true });
    }
  }
}

test('a Hook and its background discovery write separate diagnostics for the same SDK entry', { timeout: 30_000 }, async () => {
  await runBackgroundDiagnosticCase();
});
