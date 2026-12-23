import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import {
  fauxAssistantMessage, fauxProvider, fauxToolCall, getCurrentTools, InMemoryCredentialStore,
  type ImageContent, type ImagesContext, type ClassifierContext,
} from '@earendil-works/pi-ai';
import {
  createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager,
  type AgentSession,
} from '@earendil-works/pi-coding-agent';
import capabilityExtension from '../../src/capability/extension.ts';
import { CALLBACK_ENV_KEYS } from '../../test-support/test-environment.mjs';

const png: ImageContent = {
  type: 'image', mimeType: 'image/png',
  data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
};
const provider = 'fake-provider';
const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
const usage = { ...cost, input: 2, output: 1, totalTokens: 3, cost: { ...cost, total: 0 } };

const storeEntries = (active: AgentSession) => active.sessionManager.getBranch().filter(entry =>
  entry.type === 'custom' && entry.customType === 'codemode-store');

async function setup(t: TestContext, excludeTools = ['bash']) {
  const cwd = await mkdtemp(path.join(tmpdir(), 'pi-model-sdk-'));
  const agentDir = path.join(cwd, 'agent');
  const keys = [...CALLBACK_ENV_KEYS, 'PI_CODING_AGENT_DIR', 'PI_OFFLINE'];
  const previous = new Map(keys.map(key => [key, process.env[key]]));
  for (const key of CALLBACK_ENV_KEYS) delete process.env[key];
  process.env['PI_OFFLINE'] = '1';
  process.env['PI_CODING_AGENT_DIR'] = agentDir;
  let session: AgentSession | undefined;
  t.after(async () => {
    session?.dispose();
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(cwd, { recursive: true, force: true });
  });
  await mkdir(agentDir);
  const configure = (id: string) => writeFile(path.join(agentDir, 'harness.json'), JSON.stringify({
    version: 1, classifier: { models: [{ provider, id: 'check' }] },
    image: { models: [{ provider: 'missing-provider', id: 'art' }, { provider, id }] },
  }));
  await configure('art');
  const chat = fauxProvider({ models: [{ id: 'model-fixture', input: ['text', 'image'] }] });
  const runtime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsPath: null, refreshOnCreate: false });
  runtime.registerNativeProvider(chat.provider);
  const generated: ImagesContext[] = [];
  const judged: ClassifierContext[] = [];
  runtime.registerProvider(provider, {
    baseUrl: 'https://example.invalid', apiKey: 'offline-only',
    models: [
      { type: 'image', id: 'art', name: 'art', api: 'fake-image', input: ['text', 'image'], output: ['image'], cost },
      { type: 'classifier', id: 'check', name: 'check', api: 'fake-classifier', input: ['text', 'image'], contextWindow: 1024, cost },
    ],
    images: { 'fake-image': { async generateImages(model, context) {
      generated.push(context);
      return { api: model.api, provider, model: model.id, output: [png], stopReason: 'stop', usage, timestamp: Date.now() };
    } } },
    classifiers: { 'fake-classifier': { async classify(model, context) {
      judged.push(context);
      return { api: model.api, provider, model: model.id, answers: { answer: { type: 'bool', probability: 1 } },
        stopReason: 'stop', usage, timestamp: Date.now() };
    } } },
  });
  const errors: unknown[] = [];
  async function open(manager: SessionManager) {
    session?.dispose();
    session = undefined;
    const settingsManager = SettingsManager.inMemory({ retry: { enabled: false }, compaction: { enabled: false },
      cacheWarming: 'off', codemode: { mode: 'on' }, defaultTools: ['+codemode'] });
    const resourceLoader = new DefaultResourceLoader({
      cwd, agentDir, settingsManager, noExtensions: true, noSkills: true, noContextFiles: true,
      noPromptTemplates: true, noThemes: true,
      extensionFactories: [api => { capabilityExtension(api); }],
    });
    await resourceLoader.reload();
    assert.deepEqual(resourceLoader.getExtensions().errors, []);
    const { session: active } = await createAgentSession({ cwd, agentDir, modelRuntime: runtime,
      model: chat.models[0]!, sessionManager: manager, settingsManager, resourceLoader,
      excludeTools });
    session = active;
    await active.bindExtensions({ onError: error => errors.push(error) });
    return active;
  }
  let id = 0;
  let declaration = '';
  let received: unknown;
  async function run(active: AgentSession, code: string) {
    const call = `call-${++id}`;
    chat.setResponses([context => {
      declaration = getCurrentTools(context.messages).find(tool => tool.name === 'codemode')?.description ?? '';
      return fauxAssistantMessage(fauxToolCall('codemode', { code }, { id: call }), { stopReason: 'toolUse' });
    }, context => {
      received = context.messages.findLast(message => message.role === 'toolResult');
      return fauxAssistantMessage('Done');
    }]);
    await active.prompt('Offline script');
    const result = active.messages.findLast(message => message.role === 'toolResult');
    assert.ok(result?.role === 'toolResult' && result.toolCallId === call, JSON.stringify(active.messages.at(-1)));
    return result;
  }
  return { cwd, configure, generated, judged, errors, open, run, get declaration() { return declaration; },
    get received() { return received; } };
}

test('SDK model modules use configured identities, account for calls and reuse display paths across sessions', async t => {
  const fixture = await setup(t, ['bash', 'write']);
  const { cwd, configure, generated, judged, errors, open, run } = fixture;
  const first = await open(SessionManager.create(cwd, path.join(cwd, 'sessions')));
  assert.ok(!first.getActiveToolNames().includes('write'));
  const shown = await run(first, `
    const pic = await importModule('gen_image').generate('fox');
    const answer = await importModule('classifier').judge('fox?', {}, { images: [pic] });
    if (answer.probability === 1) { image(pic); image(pic); }
  `);
  assert.equal(shown.isError, false, JSON.stringify(shown.content));
  assert.match(fixture.declaration, /gen_image/);
  assert.deepEqual(generated, [{ input: [{ type: 'text', text: 'fox' }] }]);
  assert.deepEqual(judged[0]?.images, [png]);
  assert.equal(shown.usage?.totalTokens, 6);
  assert.deepEqual(shown.content.map(block => block.type), ['text', 'text', 'image', 'text', 'image']);
  const label = shown.content[1];
  assert.ok(label?.type === 'text');
  const file = /^\[Image saved to (.+) \(image\/png, /.exec(label.text)?.[1];
  assert.ok(file, label.text);
  t.after(() => rm(file, { force: true }));
  assert.deepEqual(shown.content[3], label);
  assert.ok(JSON.stringify(fixture.received).includes(JSON.stringify(file).slice(1, -1)));
  assert.deepEqual(await readFile(file), Buffer.from(png.data, 'base64'));
  assert.equal(storeEntries(first).length, 0);
  const beforeOverride = first.sessionManager.getLeafId();
  assert.ok(beforeOverride);
  const reuse = await run(first, `
    store('cover', ${JSON.stringify(file)});
    const ref = await tools.read({ path: load('cover') });
    await importModule('gen_image').generate('watercolor', { images: [ref] });
    store('image.models', []);
  `);
  assert.equal(reuse.isError, false, JSON.stringify(reuse.content));
  assert.equal(generated[1]?.input[1]?.type, 'image');
  assert.equal(storeEntries(first).length, 1);
  const sessionFile = first.sessionManager.getSessionFile();
  assert.ok(sessionFile);
  const fork = await open(SessionManager.forkFrom(sessionFile, cwd, path.join(cwd, 'sessions')));
  const inherited = await run(fork, `return load('cover');`);
  assert.ok(inherited.content[0]?.type === 'text' && inherited.content[0].text.endsWith(file));
  await rm(file);
  await configure('new-default');
  const reopened = await open(SessionManager.open(sessionFile));
  const check = await run(reopened, `
    const defaults = await models.getDefaults('image');
    return JSON.stringify([defaults, load('image.models'), load('cover')]);
  `);
  assert.ok(check.content[0]?.type === 'text');
  assert.deepEqual(JSON.parse(check.content[0].text.split('Output:\n')[1]!), [
    [{ provider: 'missing-provider', id: 'art' }, { provider, id: 'new-default' }], [], file,
  ]);
  const lost = await run(reopened, `await tools.read({ path: load('cover') });`);
  assert.equal(lost.isError, true);
  await reopened.navigateTree(beforeOverride);
  assert.equal(storeEntries(reopened).length, 0);
  await configure('after-reload');
  await reopened.reload();
  const refreshed = await run(reopened, `await importModule('gen_image').generate('after reload');`);
  assert.ok(refreshed.content[0]?.type === 'text');
  assert.match(refreshed.content[0].text, /fake-provider\/after-reload/);
  assert.equal(storeEntries(reopened).length, 0);
  assert.equal(generated.length, 2);
  assert.equal(judged.length, 1);
  assert.deepEqual(errors, []);
});
