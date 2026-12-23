/**
 * Real-SDK / real-socket acceptance for the application RPC group.
 *
 * The fixture boots a real Pi `AgentSession`, the production Harness session
 * assembly, the production Shell approval extension and the production Harness
 * RPC endpoint. Business state is inspected on the same session and approval
 * controller that the endpoint serves; no fake port or command handler decides
 * the outcome for the test.
 */
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from 'node:url';
import test from "node:test";
import { stringify } from "smol-toml";

import { fauxProvider, InMemoryCredentialStore, type AssistantMessage, type JsonValue } from "@earendil-works/pi-ai";
import { AssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import {
  createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager,
  type AgentSession, type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";

import { ShellJobEventSchema, validateMethodResult } from "../../src/harness-rpc/contract.ts";
import { Value } from 'typebox/value';
import { configLifecycleFor } from "../../src/config-lifecycle.ts";
import capabilityExtension from "../../extensions/capability.ts";
import { harnessRpcTarget } from "../../src/harness-rpc/discovery.ts";
import { PRESET_STATE_RECORD } from "../../src/preset/state.ts";
import { installHarnessSession } from "../../src/session/application.ts";
import { RECOVERY_NOTICE } from '../../src/session/recovery-notice.ts';
import { ShellJobLedger, shellLedgerPath } from '../../src/async-shell/recovery.ts';
import shellPreflightExtension, { shellApprovalController } from "../../src/shell-approval/extension.ts";
import type { ShellApprovalController } from "../../src/shell-approval/types.ts";
import { installRootSubagentSurface } from "../../src/subagent/extension.ts";
import type { HarnessSessionApplication } from "../../src/session/application.ts";
import { registerSession, sessionSenderId, unregisterSession } from "../../src/subagent/session-directory.ts";
import type { RootService } from "../../src/subagent/root-service.ts";
import { deferred, waitFor } from "../../test-support/async.ts";

type JsonObject = Record<string, unknown>;

const asRecord = (value: unknown): JsonObject | null =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? value as JsonObject : null;

function asString(value: unknown): string {
  if (typeof value !== "string") assert.fail("expected a string");
  return value;
}

function asArray(value: unknown): unknown[] {
  assert.ok(Array.isArray(value));
  return value;
}

function installShellCli(t: test.TestContext, cwd: string): void {
  const cli = path.join(cwd, 'pi-job');
  const build = spawnSync(process.execPath, [fileURLToPath(new URL('../../scripts/build-async-shell.mjs', import.meta.url)), cli], { encoding: 'utf8' });
  assert.equal(build.status, 0, `the async-shell CLI must build: ${build.stderr}`);
  const previousCli = process.env['PI_ASYNC_SHELL_CLI'];
  process.env['PI_ASYNC_SHELL_CLI'] = cli;
  t.after(() => {
    if (previousCli === undefined) delete process.env['PI_ASYNC_SHELL_CLI'];
    else process.env['PI_ASYNC_SHELL_CLI'] = previousCli;
  });
}

function recoveryNotices(session: AgentSession) {
  return session.sessionManager.getBranch()
    .filter((entry): entry is Extract<typeof entry, { type: 'custom_message' }> =>
      entry.type === 'custom_message' && entry.customType === RECOVERY_NOTICE);
}

/** A persisted native assistant tool call; the Shell host records this entry as the launch anchor. */
function assistantShellCall(toolCallId: string, command: string): AssistantMessage {
  return {
    role: 'assistant', api: 'fixture', provider: 'fixture', model: 'fixture',
    content: [{ type: 'toolCall', id: toolCallId, name: 'bash', arguments: { command, background: true, timeout: 10 } }],
    stopReason: 'toolUse', timestamp: Date.now(),
    usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
  };
}

class RpcFailure extends Error {
  readonly code: string;
  readonly detail: unknown;

  constructor(code: string, message: string, detail?: unknown) {
    super(message);
    this.name = "RpcFailure";
    this.code = code;
    this.detail = detail;
  }
}

/** Minimal wire client: requests and subscription events on one real socket. */
class RpcClient {
  readonly events: unknown[] = [];
  readonly #socket: net.Socket;
  readonly #pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
  #buffer = "";
  #nextId = 1;
  #closed = false;

  private constructor(socket: net.Socket) {
    this.#socket = socket;
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => this.#onData(chunk));
    socket.on("error", (error) => this.#abort(error));
    socket.on("close", () => this.#abort(new Error("Harness RPC client closed.")));
  }

  static async connect(address: string): Promise<RpcClient> {
    const socket = net.connect(address);
    await new Promise<void>((resolve, reject) => {
      const connected = () => { cleanup(); resolve(); };
      const failed = (error: Error) => { cleanup(); reject(error); };
      const cleanup = () => {
        socket.off("connect", connected);
        socket.off("error", failed);
      };
      socket.once("connect", connected);
      socket.once("error", failed);
    });
    return new RpcClient(socket);
  }

  request(method: string, params?: unknown): Promise<unknown> {
    if (this.#closed) return Promise.reject(new Error("Harness RPC client is closed."));
    const id = this.#nextId++;
    return new Promise((resolve, reject) => {
      this.#pending.set(id, { resolve, reject });
      this.#socket.write(`${JSON.stringify({ id, method, ...(params === undefined ? {} : { params }) })}\n`);
    });
  }

  close(): void {
    if (this.#closed) return;
    this.#abort(new Error("Harness RPC client closed."));
    this.#socket.destroy();
  }

  #onData(chunk: string): void {
    this.#buffer += chunk;
    const lines = this.#buffer.split("\n");
    this.#buffer = lines.pop() ?? "";
    for (const line of lines) {
      if (line.trim() === "") continue;
      const frame = asRecord(JSON.parse(line));
      assert.ok(frame, "the endpoint writes JSON objects");
      const eventValue = frame["event"];
      if (eventValue !== undefined) {
        const event = asRecord(eventValue);
        assert.ok(event, "subscription frames carry an object event");
        this.events.push(event["payload"]);
        continue;
      }
      const id = frame["id"];
      if (typeof id !== "number") continue;
      const pending = this.#pending.get(id);
      if (pending === undefined) continue;
      this.#pending.delete(id);
      if (frame["ok"] === true) pending.resolve(frame["result"]);
      else {
        const error = asRecord(frame["error"]) ?? {};
        pending.reject(new RpcFailure(
          asString(error["code"] ?? "internal"),
          asString(error["message"] ?? "Harness RPC request failed."),
          error["detail"],
        ));
      }
    }
  }

  #abort(error: Error): void {
    if (this.#closed) return;
    this.#closed = true;
    for (const pending of this.#pending.values()) pending.reject(error);
    this.#pending.clear();
  }
}

interface ApplicationFixture {
  readonly cwd: string;
  readonly session: AgentSession;
  readonly root: RootService;
  readonly api: ExtensionAPI;
  readonly client: RpcClient;
  readonly controller: ShellApprovalController;
  readonly runtime: ModelRuntime;
  readonly permissionStatuses: readonly (string | undefined)[];
  reopen(): Promise<AgentSession>;
}

async function startApplication(t: test.TestContext, hooks = false, approvalModeEnabled?: boolean, durable = false): Promise<ApplicationFixture> {
  const cwd = await mkdtemp(path.join(os.tmpdir(), "harness-rpc-application-"));
  const agentDir = path.join(cwd, "agent");
  const socketDir = path.join(cwd, "uds");
  await mkdir(agentDir, { recursive: true });
  await mkdir(socketDir, { recursive: true, mode: 0o700 });
  if (approvalModeEnabled !== undefined) await writeFile(path.join(agentDir, 'harness.json'), JSON.stringify({
    version: 1, shell: { approval: { enabled: approvalModeEnabled, mode: 'auto', reviewer: { enabled: false } } },
  }));

  const previousAgentDir = process.env["PI_CODING_AGENT_DIR"];
  const previousSocketDir = process.env["PI_SUBAGENT_SOCKET_DIR"];
  const previousShellRoot = process.env['PI_ASYNC_SHELL_ROOT'];
  process.env["PI_CODING_AGENT_DIR"] = agentDir;
  process.env["PI_SUBAGENT_SOCKET_DIR"] = socketDir;
  process.env['PI_ASYNC_SHELL_ROOT'] = path.join(cwd, 'shell');

  const runtime = await ModelRuntime.create({
    credentials: new InMemoryCredentialStore(), modelsPath: null, refreshOnCreate: false,
  });
  const faux = fauxProvider({ models: [{ id: "app-rpc-fixture", reasoning: true }] });
  runtime.registerNativeProvider(faux.provider);
  const model = faux.models[0];
  assert.ok(model);
  runtime.getAuth = async () => ({ auth: { apiKey: "offline-fixture" }, env: {} });
  runtime.hasConfiguredAuth = () => true;
  await writeFile(path.join(agentDir, "presets.toml"), stringify({
    version: 1,
    presets: {
      "rpc-apply": {
        tools: ["+read", "-write"],
        codemode: { mode: "only" },
        instructions: "RPC_PRESET_INSTRUCTION",
      },
      "rpc-gated": {
        model: { provider: model.provider, id: model.id },
        thinkingLevel: "low",
        tools: ["+read", "-write"],
        instructions: "RPC_GATED_INSTRUCTION",
      },
    },
  }));

  let api!: ExtensionAPI;
  let access!: HarnessSessionApplication;
  const extensionErrors: unknown[] = [];
  const settingsManager = SettingsManager.inMemory({
    retry: { enabled: false }, compaction: { enabled: false }, cacheWarming: "off",
  }, { projectTrusted: true });
  const resourceLoader = new DefaultResourceLoader({
    cwd, agentDir, settingsManager,
    noExtensions: true, noSkills: true, noThemes: true, noPromptTemplates: true, noContextFiles: true,
    extensionFactories: [
      { name: "shell-preflight", factory: shellPreflightExtension },
      ...(hooks ? [{ name: "capability", factory: capabilityExtension }] : []),
      { name: "harness-session", factory(pi) {
        api = pi;
        access = installHarnessSession(pi);
        installRootSubagentSurface(pi, access);
      } },
    ],
  });
  await resourceLoader.reload();
  assert.deepEqual(resourceLoader.getExtensions().errors, []);

  let session: AgentSession | undefined;
  let client: RpcClient | undefined;
  let cleaned = false;
  const cleanup = async (): Promise<void> => {
    if (cleaned) return;
    cleaned = true;
    client?.close();
    try { await session?.extensionRunner.emit({ type: "session_shutdown", reason: "quit" }); }
    catch { /* retirement is best effort */ }
    session?.dispose();
    if (previousAgentDir === undefined) delete process.env["PI_CODING_AGENT_DIR"];
    else process.env["PI_CODING_AGENT_DIR"] = previousAgentDir;
    if (previousSocketDir === undefined) delete process.env["PI_SUBAGENT_SOCKET_DIR"];
    else process.env["PI_SUBAGENT_SOCKET_DIR"] = previousSocketDir;
    if (previousShellRoot === undefined) delete process.env['PI_ASYNC_SHELL_ROOT'];
    else process.env['PI_ASYNC_SHELL_ROOT'] = previousShellRoot;
    await rm(cwd, { recursive: true, force: true });
  };
  t.after(cleanup);

  try {
    const created = await createAgentSession({
      cwd, agentDir, modelRuntime: runtime, model, settingsManager, resourceLoader,
      sessionManager: durable ? SessionManager.create(cwd, path.join(cwd, 'sessions')) : SessionManager.inMemory(cwd),
    });
    session = created.session;
    // Bind the SDK extension runner in RPC mode before session_start so the
    // production assembly opens the Harness endpoint for this real session.
    const permissionStatuses: (string | undefined)[] = [];
    await session.bindExtensions({ mode: "rpc", onError: (error) => extensionErrors.push(error),
      uiContext: { ...session.extensionRunner.createContext().ui, setStatus(key, value) {
        if (key === 'shell-permission') permissionStatuses.push(value);
      } },
    });
    assert.equal(extensionErrors.length, 0);

    const context = session.extensionRunner.createCommandContext();
    const root = await access.current(context);
    const target = harnessRpcTarget(root.socketRoot, root.sessionId);
    await waitFor(() => existsSync(target.recordPath), { label: "application RPC discovery record" });
    client = await RpcClient.connect(target.address);
    const controller = shellApprovalController(api);
    assert.ok(controller, "the real Shell approval extension provides its controller");
    return { cwd, session, root, api, client, controller, permissionStatuses, runtime, async reopen() {
      assert.ok(session);
      const file = session.sessionManager.getSessionFile();
      assert.ok(file);
      client?.close();
      await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' });
      session.dispose();
      await resourceLoader.reload();
      session = (await createAgentSession({ cwd, agentDir, modelRuntime: runtime, model, settingsManager, resourceLoader,
        sessionManager: SessionManager.open(file),
      })).session;
      await session.bindExtensions({ mode: 'rpc', onError: error => extensionErrors.push(error) });
      assert.deepEqual(extensionErrors, []);
      return session;
    } };
  } catch (error) {
    await cleanup();
    throw error;
  }
}

test("Hook inspection is cold, redacted and bound to the current branch on the real socket", async t => {
  const { cwd, client, session, api } = await startApplication(t, true);
  const global = path.join(cwd, "agent", "hooks.toml");
  const project = path.join(cwd, ".pi", "hooks.toml");
  await mkdir(path.dirname(project));
  await writeFile(global, `version = 1
[hooks.main]
on = 'before_agent_start'
actions = [{ type = 'injectHint', text = 'REDACT_FIXTURE_HINT' }]
[hooks.hidden]
on = 'before_agent_start'
actions = [{ type = 'injectHint', text = 'ANOTHER_FIXTURE_HINT' }]
[hooks.classified]
on = 'tool_result'
when = "tool == 'read'"
classify = { kind = 'choice', question = 'REDACT_FIXTURE_QUESTION', choices = ['first', 'second'] }
[hooks.classified.onChoice]
first = [{ type = 'injectHint', text = 'FIRST_FIXTURE_HINT' }]
second = [{ type = 'injectHint', text = 'SECOND_FIXTURE_HINT' }]
`);
  await writeFile(project, 'version = "REDACT_FIXTURE_VERSION"\n');
  const leaf = session.sessionManager.getLeafId();
  assert.deepEqual(await client.request("hooks.current"), {
    valid: false, preset: null, classifierConfigured: false, rules: [], disabled: [], muted: [],
    warnings: [{ scope: "project", code: "version_invalid" }],
  });

  await writeFile(project, "version = 1\n[hooks.hidden]\nenabled = false\n");
  await configLifecycleFor(api).refreshLeaves(session.extensionRunner.createContext());
  const current = await client.request("hooks.current");
  assert.equal(validateMethodResult("hooks.current", current).ok, true);
  assert.deepEqual(current, {
    valid: true, preset: null, classifierConfigured: false, disabled: ["hidden"], muted: [],
    rules: [
      { id: "classified", source: "global", on: "tool_result", hasWhen: true, classifyKind: "choice",
        actionTypes: ["injectHint"], hasRepeat: false, observeOnly: false, muted: false, active: false },
      { id: "main", source: "global", on: "before_agent_start", hasWhen: false, classifyKind: null,
        actionTypes: ["injectHint"], hasRepeat: false, observeOnly: false, muted: false, active: true },
    ], warnings: [{ scope: "global", id: "classified", code: "classifier_unconfigured" }],
  });
  await assert.rejects(client.request("hooks.stats"), (error: unknown) => error instanceof RpcFailure && error.code === "method_not_found");
  assert.equal(session.sessionManager.getLeafId(), leaf, "cold inspection appends nothing and does not wake the model");

  await writeFile(project, "version = 2\n");
  await configLifecycleFor(api).refreshLeaves(session.extensionRunner.createContext());
  assert.deepEqual(await client.request("hooks.current"), current, "a failed refresh retains the visible snapshot");
  const anchor = session.sessionManager.appendMessage({ role: "user", content: "Branch anchor", timestamp: Date.now() });
  await session.prompt("/hooks mute main");
  assert.deepEqual(await client.request('hooks.mute', { id: 'missing', future: true }), { changed: true, muted: ['main', 'missing'] });
  const mutedLeaf = session.sessionManager.getLeafId();
  assert.deepEqual(await client.request('hooks.mute', { id: 'missing' }), { changed: false, muted: ['main', 'missing'] });
  assert.equal(session.sessionManager.getLeafId(), mutedLeaf);
  const muted = asRecord(await client.request("hooks.current"));
  assert.deepEqual(muted?.["muted"], ["main", "missing"]);
  assert.equal(asRecord(asArray(muted?.["rules"])[1])?.["active"], false);
  assert.deepEqual(await client.request('hooks.mute', { id: 'hidden' }), { changed: true, muted: ['hidden', 'main', 'missing'] });
  assert.deepEqual(await client.request('hooks.unmute', { id: 'hidden' }), { changed: true, muted: ['main', 'missing'] });
  assert.deepEqual(asRecord(await client.request('hooks.current'))?.['disabled'], ['hidden']);
  assert.deepEqual(await client.request('hooks.reset'), { changed: true, muted: [] });
  assert.deepEqual(await client.request('hooks.reset'), { changed: false, muted: [] });
  await session.navigateTree(anchor);
  assert.deepEqual(await client.request("hooks.current"), current, "the same socket reflects the rebound branch");
});

test('Hook writes refuse a busy Main on the real socket', async t => {
  const { client, session, runtime } = await startApplication(t, true);
  const release = deferred();
  let streaming = false;
  runtime.streamSimple = model => {
    const stream = new AssistantMessageEventStream();
    streaming = true;
    void release.promise.then(() => {
      stream.push({ type: 'done', reason: 'stop', message: {
        role: 'assistant', api: model.api, provider: model.provider, model: model.id,
        content: [{ type: 'text', text: 'Done' }], stopReason: 'stop', timestamp: Date.now(),
        usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      } });
      stream.end();
    });
    return stream;
  };
  const turn = session.prompt('Hold this fixture turn.');
  try {
    await Promise.race([
      waitFor(() => streaming, { label: 'held Main request' }),
      turn.then(() => { throw new Error('Main settled before the model request.'); }),
    ]);
    assert.equal(session.isIdle, false);
    const leaf = session.sessionManager.getLeafId();
    for (const method of ['hooks.mute', 'hooks.unmute', 'hooks.reset']) {
      await assert.rejects(client.request(method, method === 'hooks.reset' ? undefined : { id: 'fixture' }),
        (error: unknown) => error instanceof RpcFailure && error.code === 'not_ready');
    }
    assert.equal(session.sessionManager.getLeafId(), leaf);
  } finally {
    release.resolve();
    await turn;
  }
});

test('Shell Job subscription snapshots live jobs and receives background and terminal metadata on the real socket', {
  skip: process.platform === 'win32', timeout: 20000,
}, async t => {
  const { cwd, root, session, client, reopen } = await startApplication(t, false, undefined, true);
  installShellCli(t, cwd);
  const leaf = session.sessionManager.appendMessage({ role: 'user', content: 'Shell fixture anchor', timestamp: Date.now() });
  const first = asRecord(await client.request('shell.jobs.subscribe', { agentId: 'main', future: true }));
  assert.equal(validateMethodResult('shell.jobs.subscribe', first).ok, true);
  assert.deepEqual(first?.['jobs'], []);
  const filtered = asRecord(await client.request('shell.jobs.subscribe', { agentId: 'sub_99' }));
  assert.deepEqual(filtered?.['jobs'], []);
  const bash = session.getToolDefinition('bash');
  assert.ok(bash);
  const run = (id: string, command: string, background = false) => bash.execute(id, { command, background, timeout: 10 },
    undefined, undefined, session.extensionRunner.createToolContext(id, undefined));

  await run('foreground', 'printf foreground');
  assert.deepEqual(client.events, []);
  const command = 'while [ ! -f finish-shell-fixture ]; do sleep 0.02; done; printf background';
  try {
    await run('background', command, true);
    const start = asRecord(await waitFor(() => client.events[0], { label: 'Shell backgrounded event' }));
    assert.equal(Value.Check(ShellJobEventSchema, start), true);
    assert.equal(start?.['phase'], 'backgrounded');
    assert.equal(start?.['rootSessionId'], root.sessionId);
    assert.equal(start?.['agentId'], 'main');
    assert.equal(start?.['command'], command);
    assert.equal(start?.['pty'], false);
    const live = asRecord(await client.request('shell.jobs.subscribe'));
    const [job] = asArray(live?.['jobs']);
    assert.equal(asRecord(job)?.['jobId'], start?.['jobId']);
    assert.equal(asRecord(job)?.['logPath'], start?.['logPath']);
    await client.request('stream.unsubscribe', { subscription: live?.['subscription'] });
    await writeFile(path.join(cwd, 'finish-shell-fixture'), 'finish');
    const terminal = asRecord(await waitFor(() => client.events[1], { label: 'Shell finished event' }));
    assert.equal(Value.Check(ShellJobEventSchema, terminal), true);
    assert.equal(terminal?.['phase'], 'finished');
    assert.equal(terminal?.['jobId'], start?.['jobId']);
    assert.equal(terminal?.['status'], 'completed');
    assert.equal(terminal?.['exitCode'], 0);
    assert.equal(client.events.length, 2);
    await session.navigateTree(leaf);
    assert.deepEqual(asRecord(await client.request('shell.jobs.subscribe'))?.['jobs'], []);
    const leaving = asRecord((await run('left-running', 'while true; do sleep 0.02; done', true)).structuredContent);
    const leavingId = asString(leaving?.['job_id']);
    const reopened = await reopen();
    const notice = reopened.sessionManager.getBranch().find(entry => entry.type === 'custom_message' && entry.customType === RECOVERY_NOTICE);
    assert.ok(notice?.type === 'custom_message');
    assert.equal(String(notice.content).split('\n').filter(line => line.startsWith('- ')).join('\n'), `- ${leavingId}: cancelled`);
    assert.equal(reopened.isIdle, true);
    assert.deepEqual(new ShellJobLedger({ file: shellLedgerPath(path.join(cwd, 'agent'), root.sessionId) }).pending(), []);
  } finally {
    await writeFile(path.join(cwd, 'finish-shell-fixture'), 'finish');
  }
});

test('Main retains a running Shell notification and a separate terminal result across Escape and reopen', {
  skip: process.platform === 'win32', timeout: 20000,
}, async t => {
  const { cwd, root, session, runtime, client, reopen } = await startApplication(t, false, undefined, true);
  installShellCli(t, cwd);
  await client.request('shell.jobs.subscribe', { agentId: 'main' });
  const bash = session.getToolDefinition('bash');
  assert.ok(bash);
  const marker = path.join(cwd, 'release-background-fixture');
  const watcher = await bash.execute('notify-fixture', {
    command: `while [ ! -f release-background-fixture ]; do sleep 0.02; done
      "$PI_ASYNC_SHELL_CLI" notify --key build 'watcher ready' && touch acknowledged
      while :; do sleep 1; done`, background: true, timeout: 15,
  }, undefined, undefined, session.extensionRunner.createToolContext('notify-fixture', undefined));
  const watcherId = asString(asRecord(watcher.structuredContent)?.['job_id']);
  const notices = (target: AgentSession) => target.sessionManager.getBranch().filter(entry =>
    entry.type === 'custom_message' && entry.customType === 'async-shell-notify');
  const launch = await bash.execute('background-fixture', {
    command: `while [ ! -f release-background-fixture ]; do sleep 0.02; done
      printf background
      "$PI_ASYNC_SHELL_CLI" notify 'final update'`, background: true, timeout: 10,
  }, undefined, undefined, session.extensionRunner.createToolContext('background-fixture', undefined));
  const jobId = asString(asRecord(launch.structuredContent)?.['job_id']);
  const ledgerFile = shellLedgerPath(path.join(cwd, 'agent'), root.sessionId);
  const pending = () => new ShellJobLedger({ file: ledgerFile }).pending().some(job => job.id === jobId);
  const provider = deferred<{ finish(): void }>();
  let requests = 0;
  let deliveredToModel = false;
  runtime.streamSimple = (model, context) => {
    const stream = new AssistantMessageEventStream();
    const finish = () => {
      stream.push({ type: 'done', reason: 'stop', message: {
        ...assistantShellCall('unused', ''), api: model.api, provider: model.provider, model: model.id,
        stopReason: 'stop', content: [{ type: 'text', text: 'done' }],
      } });
      stream.end();
    };
    if (++requests === 1) provider.resolve({ finish });
    else {
      const modelInput = JSON.stringify(context.messages);
      deliveredToModel = modelInput.includes(`Job ${jobId} notifications:`) && modelInput.includes('[build] watcher ready');
      finish();
    }
    return stream;
  };
  const run = session.prompt('Hold the provider response');
  const reply = await provider.promise;
  try {
    await writeFile(marker, '');
    await waitFor(() => existsSync(path.join(cwd, 'acknowledged')), { label: 'running Job notification accepted' });
    assert.equal(notices(session).length, 0, 'still pending while the provider is busy');
    await waitFor(() => client.events.some(event => asRecord(event)?.['phase'] === 'finished'), { label: 'Shell terminal handoff' });
    assert.equal(pending(), true, 'enqueue does not acknowledge the Shell result');
    session.clearQueue();
    const aborting = session.abort();
    reply.finish();
    await aborting;
    await run;
    const history = session.sessionManager.getBranch();
    const delivered = history.filter(entry => entry.type === 'custom_message' && entry.customType === 'async-shell-result');
    assert.equal(delivered.length, 1, 'the result survives Escape exactly once');
    const updates = notices(session);
    assert.equal(updates.length, 2);
    const finalUpdate = updates.find(entry => entry.type === 'custom_message' && entry.content === `Job ${jobId} notifications:\n\nfinal update`);
    assert.ok(finalUpdate && history.indexOf(finalUpdate) < history.indexOf(delivered[0]!));
    assert.match(JSON.stringify(updates), new RegExp(watcherId));
    assert.equal(root.shell.hasPending('main'), true, 'notification does not release the watcher');
    assert.match(JSON.stringify(delivered[0]), new RegExp(jobId));
    assert.match(JSON.stringify(delivered[0]), /background/, 'the notice does not consume the output cursor');
    assert.equal(pending(), false, 'a persisted result clears recovery evidence');
    assert.equal(requests, 1, 'the retained notification does not wake Main on abort');
    await session.prompt('Continue after Escape');
    assert.equal(deliveredToModel, true, 'the next user prompt includes the result and the running notice');
    await root.shell.stop('main', watcherId, cwd);
  } finally {
    if (!session.isIdle) reply.finish();
    await run;
  }
  // Recreate the disk state of a process exit after the history append but before ledger settlement.
  new ShellJobLedger({ file: ledgerFile }).record({ id: jobId, agentId: 'main', startedAt: Date.now() });
  const reopened = await reopen();
  assert.equal(notices(reopened).length, 2, 'reopen preserves history without reissuing notices');
  assert.deepEqual(recoveryNotices(reopened), []);
  assert.equal(pending(), false, 'reopen acknowledges the persisted result');
});

test('Main receives only the latest state after manual compaction, including a cancelled compaction', {
  skip: process.platform === 'win32', timeout: 25000,
}, async t => {
  const { cwd, root, session, api } = await startApplication(t);
  installShellCli(t, cwd);
  const bash = session.getToolDefinition('bash');
  assert.ok(bash);
  const command = `set -e
    for step in first second final; do
      while [ ! -f "$step" ]; do sleep 0.02; done
      "$PI_ASYNC_SHELL_CLI" notify --key state stale
      "$PI_ASYNC_SHELL_CLI" notify --if-idle ignored
      "$PI_ASYNC_SHELL_CLI" notify --key state "$step"
      touch "$step-ok"
    done`;
  const launch = await bash.execute('compact-fixture', { command, background: true, timeout: 20 },
    undefined, undefined, session.extensionRunner.createToolContext('compact-fixture', undefined));
  const id = asString(asRecord(launch.structuredContent)?.['job_id']);
  let finished = false;
  const observer = root.shell.observe('main', event => {
    if (event.jobId === id && event.phase === 'finished') finished = true;
  });
  t.after(observer.unsubscribe);
  const received: string[] = [];
  api.on('before_agent_start', event => {
    if (event.messageType === 'custom') received.push(String(event.message.content));
  });
  session.settingsManager.applyOverrides({ compaction: { enabled: false, keepRecentTokens: 1 } });
  await session.prompt('Earlier history');
  for (const step of ['first', 'second', 'final']) {
    await session.prompt(`Prepare ${step} compaction`);
    const before = received.length;
    const off = api.on('session_before_compact', async ({ preparation }) => {
      await writeFile(path.join(cwd, step), '');
      await waitFor(() => existsSync(path.join(cwd, `${step}-ok`)), { label: 'accepted notifications during compaction' });
      if (step === 'second') return { cancel: true };
      if (step === 'final') await waitFor(() => finished, { label: 'terminal callback during compaction' });
      return { compaction: { summary: 'Offline summary', firstKeptEntryId: preparation.firstKeptEntryId, tokensBefore: preparation.tokensBefore } };
    });
    if (step === 'second') await assert.rejects(session.compact(), /cancelled/);
    else await session.compact();
    off();
    await waitFor(() => received.length > before && session.isIdle, { label: 'notification wake after compaction' });
    const notice = `Job ${id} notifications:\n\n[state] ${step}`;
    if (step !== 'final') assert.deepEqual(received.slice(before), [notice]);
    else {
      const entries = session.sessionManager.getBranch().filter(entry => entry.type === 'custom_message').slice(-2);
      assert.equal(entries[0]?.content, notice);
      assert.equal(entries[1]?.customType, 'async-shell-result');
      assert.deepEqual(received.slice(before), [entries[1]?.content], 'one wake sees the update before the terminal result');
    }
  }
});

test('a fast Job cannot put completion ahead of the notification starting a Main run', {
  skip: process.platform === 'win32', timeout: 20000,
}, async t => {
  const { cwd, root, session, api } = await startApplication(t);
  installShellCli(t, cwd);
  const bash = session.getToolDefinition('bash');
  assert.ok(bash);
  const launch = await bash.execute('early-result', {
    command: `while [ ! -f release ]; do sleep 0.02; done
      "$PI_ASYNC_SHELL_CLI" notify 'ready'`, background: true, timeout: 15,
  }, undefined, undefined, session.extensionRunner.createToolContext('early-result', undefined));
  const id = asString(asRecord(launch.structuredContent)?.['job_id']);
  api.on('before_agent_start', async () => {
    await waitFor(() => !root.shell.hasPending('main'), { label: 'completion accepted during wake preparation' });
  });
  await writeFile(path.join(cwd, 'release'), '');
  await waitFor(() => !root.shell.hasPending('main') && session.isIdle, { label: 'notification and completion delivered' });
  const entries = session.sessionManager.getBranch().filter(entry => entry.type === 'custom_message');
  assert.deepEqual(entries.map(entry => entry.customType), ['async-shell-notify', 'async-shell-result']);
  assert.equal(entries[0]?.content, `Job ${id} notifications:\n\nready`);
  assert.match(String(entries[1]?.content), new RegExp(`Job ${id} completed`));
});

test('Tree rewind defers a cancelled Shell Job notice to the target branch next user prompt', {
  skip: process.platform === 'win32', timeout: 30000,
}, async t => {
  const { cwd, root, session, api } = await startApplication(t, false, undefined, true);
  installShellCli(t, cwd);

  let agentStarts = 0;
  api.on('agent_start', () => { agentStarts += 1; });

  const base = session.sessionManager.appendMessage({ role: 'user', content: 'Root anchor', timestamp: Date.now() });
  session.sessionManager.appendMessage({ role: 'user', content: 'Branch A', timestamp: Date.now() + 1 });
  const branchATip = session.sessionManager.appendCustomEntry('fixture-branch-a', {});
  await session.navigateTree(base);
  session.sessionManager.appendMessage({ role: 'user', content: 'Branch B', timestamp: Date.now() + 2 });

  const bash = session.getToolDefinition('bash');
  assert.ok(bash);
  const command = `while [ ! -f wake-main ]; do sleep 0.02; done
    "$PI_ASYNC_SHELL_CLI" notify --if-idle
    while :; do sleep 1; done`;
  const cancelledCall = 'rewind-already-cancelled-job';
  session.sessionManager.appendMessage(assistantShellCall(cancelledCall, command));
  const abort = new AbortController();
  const ledgerFile = shellLedgerPath(path.join(cwd, 'agent'), root.sessionId);
  const cancelled = assert.rejects(bash.execute(cancelledCall, { command, timeout: 10 },
    abort.signal, undefined, session.extensionRunner.createToolContext(cancelledCall, abort.signal)), { name: 'AbortError' });
  try {
    await waitFor(() => new ShellJobLedger({ file: ledgerFile }).pending().length > 0, { label: 'foreground Shell Job registration' });
  } finally {
    abort.abort();
    await cancelled;
  }
  session.sessionManager.appendMessage({ role: 'toolResult', toolCallId: cancelledCall, toolName: 'bash',
    content: [{ type: 'text', text: 'This operation was aborted' }], isError: true, timestamp: Date.now() });
  const toolCallId = 'rewind-active-job';
  const assistantEntry = session.sessionManager.appendMessage(assistantShellCall(toolCallId, command));
  const launch = await bash.execute(toolCallId, { command, background: true, timeout: 10 },
    undefined, undefined, session.extensionRunner.createToolContext(toolCallId, undefined));
  const jobId = asString(asRecord(launch.structuredContent)?.['job_id']);
  const branchB = session.sessionManager.appendMessage({
    role: 'toolResult', toolCallId, toolName: 'bash',
    content: launch.content, ...(launch.details === undefined ? {} : { details: launch.details as JsonValue }),
    isError: launch.isError === true, timestamp: Date.now(),
  });
  assert.equal(recoveryNotices(session).length, 0);
  await waitFor(() => new ShellJobLedger({ file: shellLedgerPath(path.join(cwd, 'agent'), root.sessionId) })
    .pending().some(job => job.id === jobId), { label: 'admitted Shell Job evidence' });

  const runningNotices = () => session.sessionManager.getBranch().filter(entry =>
    entry.type === 'custom_message' && entry.customType === 'async-shell-notify');
  await writeFile(path.join(cwd, 'wake-main'), '');
  await waitFor(() => agentStarts > 0 && session.isIdle, { label: 'idle wake before navigation' });
  assert.equal(runningNotices().length, 1);
  assert.match(JSON.stringify(runningNotices()), new RegExp(jobId));
  const notifiedTip = session.sessionManager.getLeafId()!;

  agentStarts = 0;
  assert.equal((await session.navigateTree(branchATip)).cancelled, false);
  assert.equal(session.sessionManager.getLeafId(), branchATip);
  assert.equal(runningNotices().length, 0, 'a sibling cannot see the notification');
  assert.equal(recoveryNotices(session).length, 0, 'tree navigation appends no notice');
  assert.equal(agentStarts, 0, 'tree navigation starts no model turn');
  assert.equal(session.sessionManager.getBranch().some(entry => entry.id === assistantEntry), false,
    'branch A does not contain the launch entry from branch B');
  await session.prompt('Continue on Branch A.');
  assert.equal(recoveryNotices(session).length, 0, 'branch B state never reaches branch A');

  agentStarts = 0;
  assert.equal((await session.navigateTree(branchB)).cancelled, false);
  assert.equal(runningNotices().length, 0, 'the launch alone does not recreate its notification');
  assert.equal(recoveryNotices(session).length, 0, 'returning to branch B appends no notice');
  assert.equal(agentStarts, 0, 'returning to branch B starts no model turn');
  await session.sendCustomMessage({ customType: 'fixture-rewind-wake', content: 'Wake without a user prompt.', display: false },
    { triggerTurn: true });
  assert.ok(agentStarts > 0, 'the custom message starts its own model turn');
  assert.equal(recoveryNotices(session).length, 0, 'a custom-trigger turn receives no deferred notice');

  await session.prompt('Continue on Branch B.');
  const notices = recoveryNotices(session);
  assert.equal(notices.length, 1, 'the next user prompt appends one notice');
  assert.equal(String(notices[0]?.content).split('\n').filter(line => line.startsWith('- ')).join('\n'),
    `- ${jobId}: cancelled`);
  agentStarts = 0;
  assert.equal((await session.navigateTree(notifiedTip)).cancelled, false);
  assert.equal(runningNotices().length, 1, 'the original notification is still in its own history');
  assert.equal(agentStarts, 0, 'returning to a notified branch never repeats its wake');
});

function presetEntries(session: AgentSession): JsonObject[] {
  return session.sessionManager.getBranch()
    .filter((entry): entry is Extract<typeof entry, { type: "custom" }> =>
      entry.type === "custom" && entry.customType === PRESET_STATE_RECORD)
    .map((entry) => asRecord(entry.data) ?? {});
}

test("preset RPC apply/clear records the same branch state and tool selection as the session", { timeout: 20000 }, async (t) => {
  const fixture = await startApplication(t);
  await assert.rejects(fixture.client.request("hooks.current"), (error: unknown) => error instanceof RpcFailure && error.code === "unavailable");
  const catalog = asRecord(await fixture.client.request("presets.catalog"));
  assert.ok(catalog);
  const presets = asArray(catalog["presets"]).map(asRecord);
  assert.ok(presets.some((preset) => preset?.["name"] === "rpc-apply"));
  assert.deepEqual(catalog["warnings"], []);

  // The read-only comparison never appends to the branch, including the
  // capability-tool-base capture, and reports no active preset.
  const branchBeforeRead = fixture.session.sessionManager.getBranch().length;
  const initial = await fixture.client.request("presets.current");
  assert.equal(validateMethodResult("presets.current", initial).ok, true, "real presets.current matches the published schema");
  assert.deepEqual(asRecord(initial), {
    preset: null, status: null, currentVersion: null, changes: [],
  });
  assert.equal(fixture.session.sessionManager.getBranch().length, branchBeforeRead,
    "presets.current is strictly read-only");

  const appliedWire = await fixture.client.request("presets.apply", { name: "rpc-apply" });
  assert.equal(validateMethodResult("presets.apply", appliedWire).ok, true, "real presets.apply matches the published schema");
  const applied = asRecord(appliedWire);
  assert.ok(applied);
  assert.equal(applied["applied"], true);
  assert.equal(applied["unchanged"], false);
  const appliedSnapshot = asRecord(applied["snapshot"]);
  assert.equal(appliedSnapshot?.["name"], "rpc-apply");
  assert.equal(typeof appliedSnapshot?.["contentHash"], "string");
  assert.equal(applied["contentHash"], appliedSnapshot?.["contentHash"],
    "the result reports the actual applied version");
  assert.equal(fixture.session.getActiveToolNames().includes("read"), true);
  assert.equal(fixture.session.getActiveToolNames().includes("write"), false);

  const entries = presetEntries(fixture.session);
  assert.ok(entries.length >= 1);
  assert.equal(asRecord(entries.at(-1)?.["snapshot"])?.["name"], "rpc-apply");

  const current = asRecord(await fixture.client.request("presets.current"));
  assert.equal(asRecord(current?.["preset"])?.["name"], "rpc-apply");
  assert.equal(current?.["status"], "current");
  assert.equal(current?.["currentVersion"], applied["contentHash"]);
  assert.deepEqual(current?.["changes"], []);

  // Changing only the instruction text changes the version hash. presets.current
  // reports the mismatch without writing, and a stale expectedVersion is refused
  // before any record or live effect.
  const agentDir = path.join(fixture.cwd, "agent");
  const updatedPresets = {
    "rpc-apply": { tools: ["+read", "-write"], instructions: "RPC_PRESET_INSTRUCTION_V2" },
    "rpc-gated": { tools: ["+read", "-write"], instructions: "RPC_GATED_INSTRUCTION" },
  };
  await writeFile(path.join(agentDir, "presets.toml"), stringify({ version: 1, presets: updatedPresets }));
  const branchBeforeOutdated = fixture.session.sessionManager.getBranch().length;
  const outdatedWire = await fixture.client.request("presets.current");
  assert.equal(validateMethodResult("presets.current", outdatedWire).ok, true, "real outdated comparison matches the published schema");
  const outdated = asRecord(outdatedWire);
  assert.equal(outdated?.["status"], "outdated");
  assert.equal(typeof outdated?.["currentVersion"], "string");
  assert.notEqual(outdated?.["currentVersion"], applied["contentHash"]);
  assert.ok(asArray(outdated?.["changes"]).includes("instructions: changed"));
  assert.equal(fixture.session.sessionManager.getBranch().length, branchBeforeOutdated,
    "the outdated comparison does not write");

  await assert.rejects(
    () => fixture.client.request("presets.apply", { name: "rpc-apply", expectedVersion: applied["contentHash"] }),
    (error: unknown) => {
      assert.ok(error instanceof RpcFailure);
      assert.equal(error.code, "preset_version_mismatch");
      const detail = asRecord(error.detail);
      assert.equal(detail?.["expectedVersion"], applied["contentHash"]);
      assert.equal(detail?.["currentVersion"], outdated?.["currentVersion"]);
      return true;
    },
  );
  assert.equal(fixture.session.sessionManager.getBranch().length, branchBeforeOutdated,
    "a refused version mismatch writes no branch record");
  assert.equal(asRecord(presetEntries(fixture.session).at(-1)?.["snapshot"])?.["contentHash"], applied["contentHash"]);

  const upgradedWire = await fixture.client.request("presets.apply", {
    name: "rpc-apply", expectedVersion: outdated?.["currentVersion"],
  });
  assert.equal(validateMethodResult("presets.apply", upgradedWire).ok, true, "real version upgrade matches the published schema");
  const upgraded = asRecord(upgradedWire);
  assert.ok(upgraded);
  assert.equal(upgraded["applied"], true);
  assert.equal(upgraded["unchanged"], false);
  assert.equal(upgraded["contentHash"], outdated?.["currentVersion"]);
  assert.equal(presetEntries(fixture.session).length, entries.length + 1, "the version upgrade writes one record");

  // Re-applying the same version is a no-op: no redundant record, reported honestly.
  const again = asRecord(await fixture.client.request("presets.apply", {
    name: "rpc-apply", expectedVersion: outdated?.["currentVersion"],
  }));
  assert.ok(again);
  assert.equal(again["applied"], true);
  assert.equal(again["unchanged"], true);
  assert.equal(again["contentHash"], outdated?.["currentVersion"]);
  assert.equal(presetEntries(fixture.session).length, entries.length + 1, "an idempotent re-apply writes nothing");

  // A name the loader rejects is unresolvable, not missing, and cannot be applied.
  await writeFile(path.join(agentDir, "presets.toml"), stringify({ version: 1, presets: { "rpc-apply": { tools: 123 } } }));
  const branchBeforeInvalid = fixture.session.sessionManager.getBranch().length;
  const invalid = asRecord(await fixture.client.request("presets.current"));
  assert.equal(asRecord(invalid?.["preset"])?.["name"], "rpc-apply");
  assert.equal(invalid?.["status"], "unresolvable");
  assert.equal(invalid?.["currentVersion"], null);
  assert.deepEqual(invalid?.["changes"], []);
  assert.equal(fixture.session.sessionManager.getBranch().length, branchBeforeInvalid);
  await assert.rejects(
    () => fixture.client.request("presets.apply", { name: "rpc-apply" }),
    (error: unknown) => {
      assert.ok(error instanceof RpcFailure);
      assert.equal(error.code, "not_found");
      assert.match(error.message, /invalid in the current configuration/);
      return true;
    },
  );

  const clearedWire = await fixture.client.request("presets.clear");
  assert.equal(validateMethodResult("presets.clear", clearedWire).ok, true, "real presets.clear matches the published schema");
  const cleared = asRecord(clearedWire);
  assert.deepEqual(cleared, { cleared: true, snapshot: null, toolSyncError: null });
  assert.equal(fixture.session.getActiveToolNames().includes("read"), true,
    "clear returns to the effective baseline instead of rolling it back");
  assert.equal(fixture.session.getActiveToolNames().includes("write"), true,
    "clear withdraws the preset blacklist, so a baseline tool becomes available again");
  const afterClear = asRecord(await fixture.client.request("presets.current"));
  assert.equal(afterClear?.["preset"], null);
  assert.equal(asRecord(presetEntries(fixture.session).at(-1)?.["snapshot"]), null);
});

test("preset RPC reports a tool the manual base layer retains", { timeout: 20000 }, async (t) => {
  const fixture = await startApplication(t);
  const added = asRecord(await fixture.client.request("tools.base.add", { targets: ["write"] }));
  assert.ok(added);

  const result = await fixture.client.request("presets.apply", { name: "rpc-apply" });
  assert.equal(validateMethodResult("presets.apply", result).ok, true, "real apply with a retained tool matches the published schema");
  const applied = asRecord(result);
  assert.ok(applied);
  assert.equal(applied["applied"], true);
  const retained = asArray(applied["problems"]).map(asRecord).find((problem) => problem?.["kind"] === "tool_retained_by_branch");
  assert.ok(retained, "the preset's -write is reported as retained by the manual base layer");
  assert.deepEqual(retained["retainedTools"], ["write"]);
  assert.equal(fixture.session.getActiveToolNames().includes("write"), true,
    "manual base membership wins over the preset exclusion");
  assert.equal(fixture.session.getActiveToolNames().includes("read"), true);
});

test("Preset apply rechecks the Root epoch after a gated SDK model selection", { timeout: 20000 }, async (t) => {
  const fixture = await startApplication(t);
  const anchor = fixture.session.sessionManager.appendMessage({
    role: "user", content: "Preset epoch anchor", timestamp: Date.now(),
  });
  const later = fixture.session.sessionManager.appendMessage({
    role: "user", content: "later branch point", timestamp: Date.now() + 1,
  });
  const started = deferred<void>();
  const release = deferred<void>();
  const originalSetModel = fixture.api.setModel.bind(fixture.api);
  fixture.api.setModel = async model => {
    started.resolve();
    await release.promise;
    return originalSetModel(model);
  };
  t.after(() => release.resolve());

  const pending = fixture.client.request("presets.apply", { name: "rpc-gated" });
  await started.promise;

  // This is the real public SDK session tree operation, not a queued RPC
  // request. It changes the Root while setModel is still pending.
  await fixture.session.navigateTree(anchor);
  assert.notEqual(fixture.session.sessionManager.getLeafId(), later);
  const toolsAtNavigation = fixture.session.getActiveToolNames();
  const thinkingAtNavigation = fixture.session.thinkingLevel;

  release.resolve();
  await assert.rejects(
    pending,
    (error: unknown) => error instanceof RpcFailure && error.code === "runtime_transitioning",
  );

  assert.deepEqual(fixture.session.getActiveToolNames(), toolsAtNavigation,
    "the rejected old apply must not write the Preset tool selection to the new branch");
  assert.equal(fixture.session.thinkingLevel, thinkingAtNavigation,
    "the rejected old apply must not write the Preset thinking level to the new branch");
  assert.deepEqual(presetEntries(fixture.session), [],
    "the rejected old apply must not write a Preset snapshot to the new branch");
  fixture.api.setModel = originalSetModel;
});

test('approval mode RPC pins the default and shares state and status with /permissions', async t => {
  const { client, session, permissionStatuses } = await startApplication(t, false, true);
  const inherited = { enabled: true, mode: 'auto', source: 'config', defaultMode: 'auto', autoFallbackToManual: true };
  const originalLeaf = session.sessionManager.getLeafId();
  assert.deepEqual(await client.request('approvals.mode.get'), inherited);
  assert.equal(session.sessionManager.getLeafId(), originalLeaf);
  assert.deepEqual(await client.request('approvals.mode.set', { mode: 'auto' }), {
    mode: 'auto', previousMode: 'auto', changed: true, source: 'branch',
  });
  const pinned = session.sessionManager.getLeafId();
  assert.notEqual(pinned, originalLeaf);
  assert.deepEqual(await client.request('approvals.mode.set', { mode: 'auto' }), {
    mode: 'auto', previousMode: 'auto', changed: false, source: 'branch',
  });
  assert.equal(session.sessionManager.getLeafId(), pinned);
  assert.deepEqual(await client.request('approvals.mode.set', { mode: 'ask' }), {
    mode: 'ask', previousMode: 'auto', changed: true, source: 'branch',
  });
  assert.equal(permissionStatuses.at(-1), 'Permissions: Ask');
  await session.prompt('/permissions yolo');
  assert.deepEqual(await client.request('approvals.mode.get'), { ...inherited, mode: 'yolo', source: 'branch', autoFallbackToManual: false });
});

test('disabled approval mode is readable but rejects mutation', async t => {
  const { client, session } = await startApplication(t, false, false);
  const leaf = session.sessionManager.getLeafId();
  assert.deepEqual(await client.request('approvals.mode.get'), {
    enabled: false, mode: 'auto', source: 'config', defaultMode: 'auto', autoFallbackToManual: false,
  });
  await assert.rejects(client.request('approvals.mode.set', { mode: 'ask' }), (error: unknown) =>
    error instanceof RpcFailure && error.code === 'unavailable');
  assert.equal(session.sessionManager.getLeafId(), leaf);
});

test("approval RPC observes and decides the live controller; unsubscribe, timeout and dispose stay fail-closed", { timeout: 20000 }, async (t) => {
  const fixture = await startApplication(t);
  const subscribed = asRecord(await fixture.client.request("approvals.subscribe"));
  assert.ok(subscribed);
  const subscription = asString(subscribed["subscription"]);
  assert.deepEqual(subscribed["items"], []);

  const pending = fixture.controller.request({
    sourceAgent: "sub_fixture", shell: "bash", cwd: fixture.cwd,
    command: "printf approve", reason: "approval-rpc-fixture", timeoutSeconds: 30,
  });
  await waitFor(() => fixture.client.events.some((event) => {
    const value = asRecord(event);
    return value?.["kind"] === "approvals" && asArray(value["items"]).length === 1;
  }), { label: "approval subscription event" });

  const listed = asRecord(await fixture.client.request("approvals.list"));
  const items = asArray(listed?.["items"]).map(asRecord);
  const item = items[0];
  assert.ok(item);
  const id = asString(item["id"]);
  assert.equal(item["sourceAgent"], "sub_fixture");
  assert.equal(item["command"], "printf approve");
  assert.equal(asRecord(await fixture.client.request("approvals.get", { id }))?.["item"] !== null, true);

  const responded = asRecord(await fixture.client.request("approvals.respond", { id, decision: "allow" }));
  assert.deepEqual(responded, { accepted: true, decision: "allow" });
  assert.deepEqual(await pending, { approved: true, reason: "approved" });
  assert.deepEqual(asArray(asRecord(await fixture.client.request("approvals.list"))?.["items"]), []);

  const second = fixture.controller.request({
    sourceAgent: "sub_fixture", shell: "bash", cwd: fixture.cwd,
    command: "printf no-decision", reason: "unsubscribe-fixture", timeoutSeconds: 30,
  });
  await waitFor(() => fixture.controller.list().some((entry) => entry.command === "printf no-decision"), {
    label: "second pending approval",
  });
  const secondId = fixture.controller.list().find((entry) => entry.command === "printf no-decision")!.id;
  const unsubscribed = asRecord(await fixture.client.request("stream.unsubscribe", { subscription }));
  assert.equal(unsubscribed?.["removed"], true);
  assert.equal(fixture.controller.get(secondId)?.command, "printf no-decision",
    "removing the RPC observer does not settle or cancel the admitted approval");
  const secondResponse = asRecord(await fixture.client.request("approvals.respond", { id: secondId, decision: "allow" }));
  assert.deepEqual(secondResponse, { accepted: true, decision: "allow" });
  assert.deepEqual(await second, { approved: true, reason: "approved" });

  // The previous observation was intentionally removed. A new consumer is
  // required for a later request because the controller refuses to queue when
  // no presentation path exists; this keeps the timeout case about timeout.
  await fixture.client.request("approvals.subscribe");
  const timed = fixture.controller.request({
    sourceAgent: "sub_fixture", shell: "bash", cwd: fixture.cwd,
    command: "printf timeout", reason: "timeout-fixture", timeoutSeconds: 1,
  });
  await waitFor(() => fixture.controller.list().some((entry) => entry.command === "printf timeout"), {
    label: "timeout pending approval",
  });
  const timedId = fixture.controller.list().find((entry) => entry.command === "printf timeout")!.id;
  assert.deepEqual(await timed, { approved: false, reason: "timeout" });
  assert.deepEqual(asRecord(await fixture.client.request("approvals.respond", { id: timedId, decision: "allow" })),
    { accepted: false, reason: "not_pending" });

  fixture.controller.dispose();
  assert.deepEqual(asArray(asRecord(await fixture.client.request("approvals.list"))?.["items"]), []);
  assert.deepEqual(asRecord(await fixture.client.request("approvals.respond", { id: "approval-missing", decision: "allow" })),
    { accepted: false, reason: "disposed" });
});

test("session RPC lists published peers and connects by host-resolved identity only", { timeout: 20000 }, async (t) => {
  const fixture = await startApplication(t);
  const peer = await registerSession(fixture.root.socketRoot, {
    sessionId: "peer-application-rpc", cwd: fixture.cwd, name: "Peer fixture",
  });
  t.after(() => unregisterSession(fixture.root.socketRoot, peer.sessionId));

  const listed = asRecord(await fixture.client.request("sessions.list"));
  const sessions = asArray(listed?.["sessions"]).map(asRecord);
  assert.ok(sessions.some((session) => session?.["uid"] === peer.uid));
  assert.ok(sessions.some((session) => session?.["sessionId"] === fixture.root.sessionId));

  const connected = asRecord(await fixture.client.request("sessions.connect", {
    target: peer.uid,
    // Extra caller fields are not authority: the port must use only target and
    // resolve the peer, address and grant through the host.
    sessionId: "caller-chosen-session",
    address: "/tmp/caller-chosen.sock",
    sourceAgent: "caller-chosen-source",
  }));
  assert.ok(connected);
  assert.equal(asRecord(connected["session"])?.["uid"], peer.uid);
  assert.equal(connected["address"], sessionSenderId(peer.uid));
  assert.ok(asArray(connected["enabled"]).includes("msg_write")
    || asArray(connected["alreadyEnabled"]).includes("msg_write"));
  const contacts = fixture.session.sessionManager.getBranch()
    .filter((entry): entry is Extract<typeof entry, { type: "custom_message" }> => entry.type === "custom_message")
    .filter((entry) => entry.customType === "subagent-session-contact");
  assert.ok(contacts.some((entry) => typeof entry.content === "string" && entry.content.includes(sessionSenderId(peer.uid))),
    "the host appends the resolved contact message to the live branch");

  await assert.rejects(
    fixture.client.request("sessions.connect", { target: fixture.root.sessionId }),
    (error: unknown) => error instanceof RpcFailure && error.code === "invalid_target",
  );
  await assert.rejects(
    fixture.client.request("sessions.connect", { target: "missing-session" }),
    (error: unknown) => error instanceof RpcFailure && error.code === "session_not_found",
  );
});

test("config.reload refreshes Hook rules in place and retains the previous snapshot on invalid edits", { timeout: 20000 }, async (t) => {
  const fixture = await startApplication(t, true);
  const hooksFile = path.join(fixture.cwd, "agent", "hooks.toml");
  const rule = (id: string, text: string) => [
    "version = 1",
    `[hooks.${id}]`,
    'on = "before_agent_start"',
    "[[hooks." + id + ".actions]]",
    'type = "injectHint"',
    `text = ${JSON.stringify(text)}`,
    "",
  ].join("\n");
  await writeFile(hooksFile, rule("alpha", "first hint"), "utf8");

  const first = asRecord(await fixture.client.request("config.reload"));
  const firstItems = asArray(first?.["items"]).map(asRecord);
  const firstHooks = firstItems.find((item) => item?.["name"] === "hooks.toml");
  assert.equal(firstHooks?.["status"], "updated");

  const currentAfterFirst = asRecord(await fixture.client.request("hooks.current"));
  assert.equal(currentAfterFirst?.["valid"], true);
  assert.deepEqual(asArray(currentAfterFirst?.["rules"]).map((entry) => asRecord(entry)?.["id"]), ["alpha"]);

  const unchanged = asRecord(await fixture.client.request("config.reload"));
  const unchangedHooks = asArray(unchanged?.["items"]).map(asRecord).find((item) => item?.["name"] === "hooks.toml");
  assert.equal(unchangedHooks?.["status"], "unchanged");

  await writeFile(hooksFile, rule("beta", "second hint"), "utf8");
  const updated = asRecord(await fixture.client.request("config.reload"));
  const updatedHooks = asArray(updated?.["items"]).map(asRecord).find((item) => item?.["name"] === "hooks.toml");
  assert.equal(updatedHooks?.["status"], "updated");
  const currentAfterSecond = asRecord(await fixture.client.request("hooks.current"));
  assert.deepEqual(asArray(currentAfterSecond?.["rules"]).map((entry) => asRecord(entry)?.["id"]), ["beta"]);

  await writeFile(hooksFile, "version = 999\n", "utf8");
  const failed = asRecord(await fixture.client.request("config.reload"));
  const failedHooks = asArray(failed?.["items"]).map(asRecord).find((item) => item?.["name"] === "hooks.toml");
  assert.equal(failedHooks?.["status"], "failed");
  assert.equal(failedHooks?.["keptPrevious"], true);
  assert.ok(typeof failedHooks?.["error"] === "string" && failedHooks["error"].length > 0);
  const currentAfterFailed = asRecord(await fixture.client.request("hooks.current"));
  assert.deepEqual(asArray(currentAfterFailed?.["rules"]).map((entry) => asRecord(entry)?.["id"]), ["beta"],
    "a failed reload retains the last valid Hook snapshot");
});
