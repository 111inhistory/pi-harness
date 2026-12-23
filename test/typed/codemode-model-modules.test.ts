import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import type { ExtensionAPI, ExtensionToolContext, ToolDefinition } from '@earendil-works/pi-coding-agent';
import { installCapabilityCodemode } from '../../src/capability/codemode.ts';
import { DEFAULT_HARNESS_CONFIG, type HarnessConfig } from '../../src/harness-config.ts';
import { deferred } from '../../test-support/async.ts';

interface FakeModel {
  readonly provider: string;
  readonly id: string;
  readonly type: 'classifier' | 'image';
  readonly input?: string[];
  readonly output: string[];
  readonly api: string;
  readonly name: string;
}

interface ModelCall {
  readonly type: 'classifier' | 'image';
  readonly provider: string;
  readonly id: string;
  readonly context: Record<string, unknown>;
  readonly options: Record<string, unknown>;
}

interface FixtureOptions {
  readonly catalog?: Partial<Record<'classifier' | 'image', readonly FakeModel[]>>;
  readonly classify?: (
    model: FakeModel,
    context: Record<string, unknown>,
    options: Record<string, unknown>,
  ) => Promise<unknown>;
  readonly generateImages?: (
    model: FakeModel,
    context: Record<string, unknown>,
    options: Record<string, unknown>,
  ) => Promise<unknown>;
  readonly config?: HarnessConfig;
}

function fakeModel(
  id: string,
  type: 'classifier' | 'image',
  options: { readonly input?: readonly string[]; readonly output?: readonly string[] } = {},
): FakeModel {
  return {
    provider: 'fake-provider',
    id,
    type,
    input: [...(options.input ?? ['text'])],
    output: [...(options.output ?? (type === 'image' ? ['image'] : ['text']))],
    api: `fake-${type}-api`,
    name: id,
  };
}

function stopResult(model: FakeModel, extra: Record<string, unknown>): Record<string, unknown> {
  return {
    api: model.api,
    provider: model.provider,
    model: model.id,
    stopReason: 'stop',
    timestamp: 1,
    ...extra,
  };
}

async function setup(t: TestContext, options: FixtureOptions = {}) {
  const root = await mkdtemp(path.join(tmpdir(), 'pi-codemode-model-modules-'));
  const previousAgentDir = process.env['PI_CODING_AGENT_DIR'];
  process.env['PI_CODING_AGENT_DIR'] = path.join(root, 'agent');
  await mkdir(path.join(root, 'agent', 'codemode-modules'), { recursive: true });
  t.after(async () => {
    if (previousAgentDir === undefined) delete process.env['PI_CODING_AGENT_DIR'];
    else process.env['PI_CODING_AGENT_DIR'] = previousAgentDir;
    await rm(root, { recursive: true, force: true });
  });

  const definitions = new Map<string, ToolDefinition>();
  const entries: { type: string; customType?: string; data?: unknown }[] = [];
  const active = ['codemode'];
  const pi = {
    registerTool(tool: ToolDefinition) { definitions.set(tool.name, tool); },
    registerCommand() {},
    on() { return () => {}; },
    getSettings: () => ({ codemode: { mode: 'on' } }),
    getActiveTools: () => [...active],
    setActiveTools(names: string[]) { active.splice(0, active.length, ...names); },
    getAllTools: () => [...definitions.values()],
    getPendingNamespaces: () => [],
    appendEntry(customType: string, data?: unknown) {
      entries.push({ type: 'custom', customType, data });
    },
  } as unknown as ExtensionAPI;

  const catalog = options.catalog ?? {};
  const calls: ModelCall[] = [];
  const availabilityCalls: { type: string; provider: string }[] = [];
  const listFor = (type: string, provider?: string) =>
    (catalog[type as 'classifier' | 'image'] ?? [])
      .filter((model) => provider === undefined || model.provider === provider);
  const modelRegistry = {
    getAvailableOfType: async (type: string, provider?: string) => {
      availabilityCalls.push({ type, provider: provider ?? '' });
      return listFor(type, provider);
    },
    getModelsOfType: (type: string, provider?: string) => listFor(type, provider),
    getModelOfType: (type: string, provider: string, id: string) =>
      listFor(type, provider).find((model) => model.id === id),
    classify: async (model: FakeModel, context: Record<string, unknown>, requestOptions: Record<string, unknown>) => {
      calls.push({
        type: 'classifier', provider: model.provider, id: model.id,
        context: structuredClone(context), options: requestOptions,
      });
      assert.ok(options.classify, 'unexpected classifier call');
      return options.classify(model, context, requestOptions);
    },
    generateImages: async (model: FakeModel, context: Record<string, unknown>, requestOptions: Record<string, unknown>) => {
      calls.push({
        type: 'image', provider: model.provider, id: model.id,
        context: structuredClone(context), options: requestOptions,
      });
      assert.ok(options.generateImages, 'unexpected image generation call');
      return options.generateImages(model, context, requestOptions);
    },
  };

  installCapabilityCodemode(
    pi,
    () => () => true,
    () => () => true,
    () => options.config ?? DEFAULT_HARNESS_CONFIG,
  );
  const ctx = {
    cwd: path.join(root, 'project'),
    tools: [],
    sessionManager: {
      getBranch: () => entries,
      getSessionId: () => 'codemode-model-modules-session',
    },
    modelRegistry,
    isProjectTrusted: () => true,
    ui: { notify() {}, addAutocompleteProvider() {} },
    executeTool: async () => { throw new Error('nested tools are not used'); },
  } as unknown as ExtensionToolContext;

  const run = (code: string, signal?: AbortSignal) => {
    const definition = definitions.get('codemode');
    assert.ok(definition);
    return definition.execute('call', { code }, signal, undefined, ctx);
  };
  return { entries, calls, availabilityCalls, run };
}

function scriptText(result: unknown): string {
  const content = (result as { content?: { type: string; text?: string }[] }).content ?? [];
  return content.filter((part) => part.type === 'text').map((part) => part.text ?? '').join('\n');
}

function scriptJson<T>(result: unknown): T {
  const text = scriptText(result);
  assert.doesNotMatch(text, /Script error/, text);
  const start = text.lastIndexOf('\nOutput:\n');
  assert.notEqual(start, -1, text);
  return JSON.parse(text.slice(start + '\nOutput:\n'.length)) as T;
}

test('package model modules are discoverable and the internal helper stays private', async (t) => {
  const fixture = await setup(t);
  const result = await fixture.run(`
    const classifier = await describe("classifier");
    const gen = await describe("gen_image");
    const helper = await describe("internal/models.js");
    const apiText = await api("classifier", "gen_image");
    return JSON.stringify({
      classifier,
      gen,
      helper,
      apiText,
      classifierExports: Object.keys(importModule("classifier")).sort(),
      imageExports: Object.keys(importModule("gen_image")).sort(),
    });
  `);
  const out = scriptJson<{
    classifier: { kind: string; name: string; sourceKind: string; description?: string };
    gen: { kind: string; name: string; sourceKind: string; description?: string };
    helper: unknown;
    apiText: string;
    classifierExports: string[];
    imageExports: string[];
  }>(result);
  assert.equal(out.classifier.kind, 'module');
  assert.equal(out.classifier.name, 'classifier');
  assert.equal(out.classifier.sourceKind, 'package');
  assert.match(out.classifier.description ?? '', /importModule\("classifier"\)/);
  assert.match(out.classifier.description ?? '', /judge/);
  assert.match(out.classifier.description ?? '', /choose/);
  assert.match(out.classifier.description ?? '', /score/);
  assert.equal(out.gen.kind, 'module');
  assert.equal(out.gen.name, 'gen_image');
  assert.equal(out.gen.sourceKind, 'package');
  assert.match(out.gen.description ?? '', /importModule\("gen_image"\)/);
  assert.match(out.gen.description ?? '', /generate/);
  assert.match(out.gen.description ?? '', /aspectRatio/);
  assert.equal(out.helper, undefined);
  assert.match(out.apiText, /importModule\("classifier"\)/);
  assert.match(out.apiText, /importModule\("gen_image"\)/);
  assert.doesNotMatch(out.apiText, /internal\/models/);
  assert.deepEqual(out.classifierExports, ['choose', 'judge', 'score']);
  assert.deepEqual(out.imageExports, ['generate']);
});

test('classifier functions forward questions, state, criteria and images and return Pi answers', async (t) => {
  const fixture = await setup(t, {
    catalog: { classifier: [fakeModel('classifier-a', 'classifier', { input: ['text', 'image'] })] },
    classify: async (model, context) => {
      const question = (context['questions'] as Record<string, { type: string }>)['answer'];
      assert.ok(question);
      if (question.type === 'bool') {
        return stopResult(model, { answers: { answer: { type: 'bool', probability: 0.75 } } });
      }
      if (question.type === 'choice') {
        return stopResult(model, {
          answers: { answer: { type: 'choice', choice: 'alpha', probabilities: { alpha: 0.8, beta: 0.2 }, confidence: 0.8 } },
        });
      }
      return stopResult(model, { answers: { answer: { type: 'score', score: 1.25, confidence: 0.6 } } });
    },
  });
  const result = await fixture.run(`
    store("classifier.models", [{ provider: "fake-provider", id: "classifier-a" }]);
    const { judge, choose, score } = importModule("classifier");
    const ref = { type: "image", data: "AAAA", mimeType: "image/png" };
    const a = await judge("Is it broken?", { log: "x" }, {
      criteria: { true: "broken", false: "ok" },
      images: [ref],
    });
    const b = await choose("Which?", { n: 1 }, { alpha: "first", beta: "second" });
    const c = await score("How much?", { n: 2 }, ["low", "mid", "high"], { images: [ref] });
    const d = await judge("Default?", { n: 3 });
    return JSON.stringify({ a, b, c, d });
  `);
  const out = scriptJson<{
    a: unknown; b: unknown; c: unknown; d: unknown;
  }>(result);
  assert.deepEqual(out.a, { type: 'bool', probability: 0.75 });
  assert.deepEqual(out.b, { type: 'choice', choice: 'alpha', probabilities: { alpha: 0.8, beta: 0.2 }, confidence: 0.8 });
  assert.deepEqual(out.c, { type: 'score', score: 1.25, confidence: 0.6 });
  assert.deepEqual(out.d, { type: 'bool', probability: 0.75 });
  assert.equal(fixture.calls.length, 4);
  assert.deepEqual(fixture.calls.map((call) => call.id), [
    'classifier-a', 'classifier-a', 'classifier-a', 'classifier-a',
  ]);

  const first = fixture.calls[0]!.context as {
    state: unknown;
    images?: unknown;
    questions: Record<string, unknown>;
  };
  assert.deepEqual(first.state, { log: 'x' });
  assert.deepEqual(first.images, [{ type: 'image', data: 'AAAA', mimeType: 'image/png' }]);
  assert.deepEqual(first.questions['answer'], {
    type: 'bool',
    instructions: 'Is it broken?',
    criteria: { true: 'broken', false: 'ok' },
  });

  const second = fixture.calls[1]!.context as {
    state: unknown;
    images?: unknown;
    questions: Record<string, unknown>;
  };
  assert.deepEqual(second.state, { n: 1 });
  assert.equal('images' in second, false);
  assert.deepEqual(second.questions['answer'], {
    type: 'choice',
    instructions: 'Which?',
    criteria: { alpha: 'first', beta: 'second' },
  });

  const third = fixture.calls[2]!.context as { questions: Record<string, unknown>; images?: unknown };
  assert.deepEqual(third.questions['answer'], {
    type: 'score',
    instructions: 'How much?',
    criteria: ['low', 'mid', 'high'],
  });
  assert.deepEqual(third.images, [{ type: 'image', data: 'AAAA', mimeType: 'image/png' }]);

  const fourth = fixture.calls[3]!.context as { questions: Record<string, unknown>; images?: unknown };
  assert.deepEqual(fourth.questions['answer'], {
    type: 'bool',
    instructions: 'Default?',
    criteria: { true: 'The condition holds.', false: 'The condition does not hold.' },
  });
  assert.equal('images' in fourth, false);
});

test('classifier reads global defaults only when the store key is missing and never writes the store', async (t) => {
  const a = fakeModel('classifier-a', 'classifier');
  const b = fakeModel('classifier-b', 'classifier');
  const fixture = await setup(t, {
    catalog: { classifier: [a, b] },
    config: {
      ...DEFAULT_HARNESS_CONFIG,
      classifier: { models: [{ provider: 'fake-provider', id: 'classifier-a' }, { provider: 'fake-provider', id: 'classifier-b' }] },
    },
    classify: async (model) => stopResult(model, {
      answers: { answer: { type: 'bool', probability: model.id === 'classifier-a' ? 0.25 : 0.75 } },
    }),
  });

  const first = await fixture.run(`
    const { judge } = importModule("classifier");
    return JSON.stringify(await judge("first?", { step: 1 }));
  `);
  assert.deepEqual(scriptJson(first), { type: 'bool', probability: 0.25 });
  assert.deepEqual(fixture.calls.map((call) => call.id), ['classifier-a']);
  assert.equal(fixture.entries.length, 0, 'reading defaults must not write a codemode-store entry');

  const override = await fixture.run(`
    store("classifier.models", [{ provider: "fake-provider", id: "classifier-b" }]);
    const { judge } = importModule("classifier");
    return JSON.stringify(await judge("override?", { step: 2 }));
  `);
  assert.deepEqual(scriptJson(override), { type: 'bool', probability: 0.75 });
  assert.deepEqual(fixture.calls.map((call) => call.id), ['classifier-a', 'classifier-b']);
  assert.equal(fixture.entries.length, 1);

  const branchOverride = await fixture.run(`
    const { judge } = importModule("classifier");
    return JSON.stringify(await judge("branch?", { step: 3 }));
  `);
  assert.deepEqual(scriptJson(branchOverride), { type: 'bool', probability: 0.75 });
  assert.deepEqual(fixture.calls.map((call) => call.id), ['classifier-a', 'classifier-b', 'classifier-b']);
  assert.equal(fixture.entries.length, 1, 'reading a stored override does not append another record');

  const cleared = await fixture.run(`
    const { judge } = importModule("classifier");
    store("classifier.models", []);
    let emptyError = null;
    try { await judge("disabled?", { step: 4 }); } catch (error) { emptyError = error.message; }
    store("classifier.models", undefined);
    const restored = await judge("restored?", { step: 5 });
    return JSON.stringify({ emptyError, restored });
  `);
  const clearedOut = scriptJson<{ emptyError: string; restored: unknown }>(cleared);
  assert.match(clearedOut.emptyError, /No classifier model candidates/);
  assert.match(clearedOut.emptyError, /classifier\.models/);
  assert.match(clearedOut.emptyError, /store\("classifier\.models"/);
  assert.deepEqual(clearedOut.restored, { type: 'bool', probability: 0.25 });
  assert.deepEqual(fixture.calls.map((call) => call.id), [
    'classifier-a', 'classifier-b', 'classifier-b', 'classifier-a',
  ]);
  assert.equal(fixture.entries.length, 2);

  const afterDelete = await fixture.run(`
    const { judge } = importModule("classifier");
    return JSON.stringify(await judge("after-delete?", { step: 6 }));
  `);
  assert.deepEqual(scriptJson(afterDelete), { type: 'bool', probability: 0.25 });
  assert.deepEqual(fixture.calls.map((call) => call.id), [
    'classifier-a', 'classifier-b', 'classifier-b', 'classifier-a', 'classifier-a',
  ]);
  assert.equal(fixture.entries.length, 2, 'deleting the key restores defaults without writing again');
});

test('classifier stops on post-dispatch errors, aborts and thrown calls without retrying another model', async (t) => {
  const a = fakeModel('classifier-a', 'classifier');
  const b = fakeModel('classifier-b', 'classifier');
  let mode: 'error' | 'aborted' | 'throw' = 'error';
  const fixture = await setup(t, {
    catalog: { classifier: [a, b] },
    classify: async (model) => {
      assert.equal(model.id, 'classifier-a');
      if (mode === 'error') {
        return {
          api: model.api, provider: model.provider, model: model.id, answers: {},
          stopReason: 'error', errorMessage: 'model unavailable: 404', timestamp: 1,
        };
      }
      if (mode === 'aborted') {
        return {
          api: model.api, provider: model.provider, model: model.id, answers: {},
          stopReason: 'aborted', timestamp: 1,
        };
      }
      throw new Error('transport exploded');
    },
  });
  const storeScript = 'store("classifier.models", [{ provider: "fake-provider", id: "classifier-a" }, { provider: "fake-provider", id: "classifier-b" }]);';
  const callScript = (label: string) => `
    ${label === 'first' ? storeScript : ''}
    const { judge } = importModule("classifier");
    try {
      await judge("q", {});
      return JSON.stringify({ error: "NO_ERROR" });
    } catch (error) {
      return JSON.stringify({ name: error.name, message: error.message });
    }
  `;

  const errored = scriptJson<{ name: string; message: string }>(await fixture.run(callScript('first')));
  assert.equal(errored.name, 'Error');
  assert.match(errored.message, /classifier-a/);
  assert.match(errored.message, /model unavailable: 404/);
  assert.deepEqual(fixture.calls.map((call) => call.id), ['classifier-a'],
    'plain post-dispatch errors must not match message text or try classifier-b');

  mode = 'aborted';
  const aborted = scriptJson<{ name: string; message: string }>(await fixture.run(callScript('aborted')));
  assert.equal(aborted.name, 'AbortError');
  assert.match(aborted.message, /classifier-a/);
  assert.match(aborted.message, /aborted/);
  assert.deepEqual(fixture.calls.map((call) => call.id), ['classifier-a', 'classifier-a']);

  mode = 'throw';
  const thrown = scriptJson<{ name: string; message: string }>(await fixture.run(callScript('throw')));
  assert.equal(thrown.name, 'Error');
  assert.match(thrown.message, /classifier-a/);
  assert.match(thrown.message, /call failed/);
  assert.match(thrown.message, /transport exploded/);
  assert.deepEqual(fixture.calls.map((call) => call.id), ['classifier-a', 'classifier-a', 'classifier-a']);
});

test('classifier rejects malformed store entries and invalid arguments before calling a model', async (t) => {
  const fixture = await setup(t, {
    catalog: { classifier: [fakeModel('classifier-a', 'classifier')] },
    classify: async () => { throw new Error('must not classify'); },
  });
  const result = await fixture.run(`
    const { judge, choose, score } = importModule("classifier");
    const errors = {};
    async function check(name, fn) {
      try { await fn(); errors[name] = "NO_ERROR"; }
      catch (error) { errors[name] = error.message; }
    }
    await check("nonList", async () => {
      store("classifier.models", { provider: "fake-provider", id: "classifier-a" });
      await judge("q", {});
    });
    await check("badItem", async () => {
      store("classifier.models", [
        { provider: "fake-provider", id: "classifier-a" },
        { provider: "fake-provider" },
      ]);
      await judge("q", {});
    });
    await check("badCriteria", async () => {
      store("classifier.models", [{ provider: "fake-provider", id: "classifier-a" }]);
      await judge("q", {}, { criteria: { true: "yes" } });
    });
    await check("unknownOption", async () => {
      await judge("q", {}, { apiKey: "fake-key" });
    });
    await check("badImages", async () => {
      await judge("q", {}, { images: [{ type: "image", data: "", mimeType: "image/png" }] });
    });
    await check("badState", async () => {
      await judge("q", "not-an-object");
    });
    await check("chooseCriteria", async () => {
      await choose("q", {}, {});
    });
    await check("scoreCriteria", async () => {
      await score("q", {}, []);
    });
    return JSON.stringify(errors);
  `);
  const errors = scriptJson<Record<string, string>>(result);
  assert.match(errors['nonList'] ?? '', /load\("classifier\.models"\) must be an array/);
  assert.match(errors['badItem'] ?? '', /load\("classifier\.models"\)\[1\] must contain only a non-empty provider and id/);
  assert.match(errors['badCriteria'] ?? '', /judge\(\) options\.criteria must be an object with true and false criteria/);
  assert.match(errors['unknownOption'] ?? '', /judge\(\) options does not accept apiKey/);
  assert.match(errors['badImages'] ?? '', /judge\(\) options\.images\[0\] must be an image block/);
  assert.match(errors['badState'] ?? '', /Classifier state must be an object/);
  assert.match(errors['chooseCriteria'] ?? '', /choose\(\) criteria must be a non-empty object/);
  assert.match(errors['scoreCriteria'] ?? '', /score\(\) criteria must be a non-empty array/);
  assert.equal(fixture.calls.length, 0);
});

test('generate forwards inputs, merges image.options defaults, overrides per call and returns the first image', async (t) => {
  const fixture = await setup(t, {
    catalog: { image: [fakeModel('image-a', 'image', { input: ['text', 'image'], output: ['image'] })] },
    generateImages: async (model) => stopResult(model, {
      output: [
        { type: 'text', text: 'generated' },
        { type: 'image', data: 'AAAA', mimeType: 'image/png' },
        { type: 'image', data: 'BBBB', mimeType: 'image/png' },
      ],
    }),
  });
  const result = await fixture.run(`
    const { generate } = importModule("gen_image");
    store("image.models", [{ provider: "fake-provider", id: "image-a" }]);
    const ref = { type: "image", data: "REF", mimeType: "image/jpeg" };
    const first = await generate("fox", { images: [ref], aspectRatio: "16:9", size: "2K" });
    store("image.options", { aspectRatio: "1:1", size: "1K" });
    const second = await generate("defaults");
    const third = await generate("override", { aspectRatio: "4:3", size: undefined });
    store("image.options", undefined);
    const fourth = await generate("cleared", { aspectRatio: undefined });
    return JSON.stringify({ first, second, third, fourth });
  `);
  const out = scriptJson<{ first: unknown; second: unknown; third: unknown; fourth: unknown }>(result);
  assert.deepEqual(out.first, { type: 'image', data: 'AAAA', mimeType: 'image/png' });
  assert.deepEqual(out.second, out.first);
  assert.deepEqual(out.third, out.first);
  assert.deepEqual(out.fourth, out.first);
  const content = (result as { content?: { type: string }[] }).content ?? [];
  assert.equal(content.some((part) => part.type === 'image'), false,
    'generate must not display generated images');
  assert.equal(fixture.calls.length, 4);
  assert.deepEqual(fixture.calls[0]!.context['input'], [
    { type: 'text', text: 'fox' },
    { type: 'image', data: 'REF', mimeType: 'image/jpeg' },
  ]);
  assert.equal(fixture.calls[0]!.options['aspectRatio'], '16:9');
  assert.equal(fixture.calls[0]!.options['size'], '2K');
  assert.equal(fixture.calls[0]!.options['sessionId'], 'codemode-model-modules-session');
  assert.deepEqual(fixture.calls[1]!.context['input'], [{ type: 'text', text: 'defaults' }]);
  assert.equal(fixture.calls[1]!.options['aspectRatio'], '1:1');
  assert.equal(fixture.calls[1]!.options['size'], '1K');
  assert.deepEqual(fixture.calls[2]!.context['input'], [{ type: 'text', text: 'override' }]);
  assert.equal(fixture.calls[2]!.options['aspectRatio'], '4:3');
  assert.equal(fixture.calls[2]!.options['size'], '1K');
  assert.equal(fixture.calls[3]!.options['aspectRatio'], undefined);
  assert.equal(fixture.calls[3]!.options['size'], undefined);
});

test('gen_image skips missing and incompatible candidates before dispatch and summarizes exhaustion', async (t) => {
  const compatible = fakeModel('image-b', 'image', { input: ['text', 'image'], output: ['image'] });
  const incompatible = fakeModel('image-c', 'image', { input: ['text'], output: ['image'] });
  const { input: _input, ...unspecified } = fakeModel('no-input', 'image');
  const fixture = await setup(t, {
    catalog: { image: [compatible, incompatible, unspecified] },
    generateImages: async (model) => stopResult(model, {
      output: [{ type: 'image', data: 'GOOD', mimeType: 'image/png' }],
    }),
  });
  const result = await fixture.run(`
    const { generate } = importModule("gen_image");
    store("image.models", [
      { provider: "fake-provider", id: "missing" },
      { provider: "fake-provider", id: "no-input" },
      { provider: "fake-provider", id: "image-c" },
      { provider: "fake-provider", id: "image-b" },
    ]);
    const ref = { type: "image", data: "REF", mimeType: "image/png" };
    const first = await generate("first", { images: [ref] });
    const second = await generate("second", { images: [ref] });
    await generate("text only");
    return JSON.stringify({ first, second });
  `);
  const out = scriptJson<{ first: unknown; second: unknown }>(result);
  assert.deepEqual(out.first, { type: 'image', data: 'GOOD', mimeType: 'image/png' });
  assert.deepEqual(out.second, out.first);
  assert.deepEqual(fixture.calls.map((call) => call.id), ['image-b', 'image-b', 'no-input']);

  const exhausted = await fixture.run(`
    const { generate } = importModule("gen_image");
    store("image.models", [
      { provider: "fake-provider", id: "missing" },
      { provider: "fake-provider", id: "image-c" },
    ]);
    try {
      await generate("none", { images: [{ type: "image", data: "REF", mimeType: "image/png" }] });
      return JSON.stringify({ error: "NO_ERROR" });
    } catch (error) {
      return JSON.stringify({ message: error.message });
    }
  `);
  const exhaustedOut = scriptJson<{ message: string }>(exhausted);
  assert.match(exhaustedOut.message, /No available image model/);
  assert.deepEqual(fixture.availabilityCalls, Array(4).fill({ type: 'image', provider: 'fake-provider' }),
    'one scoped availability lookup per provider per invocation');
  assert.match(exhaustedOut.message, /fake-provider\/missing/);
  assert.match(exhaustedOut.message, /fake-provider\/image-c/);
  assert.match(exhaustedOut.message, /not available in the current catalog/);
  assert.match(exhaustedOut.message, /does not support image input/);
  assert.deepEqual(fixture.calls.map((call) => call.id), ['image-b', 'image-b', 'no-input'],
    'pre-dispatch skips and exhaustion never call the model');
});

test('cancelling concurrent generations aborts admitted requests without dispatching queued work or committing Store',
  { timeout: 10000 }, async t => {
    const admitted = deferred();
    const signals: AbortSignal[] = [];
    const fixture = await setup(t, {
      catalog: { image: [fakeModel('image-a', 'image')] },
      generateImages: async (_model, _context, { signal }) => {
        assert.ok(signal instanceof AbortSignal);
        signals.push(signal);
        if (signals.length === 4) admitted.resolve();
        await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
        return { stopReason: 'aborted', output: [] };
      },
    });
    const controller = new AbortController();
    const pending = fixture.run(`
      store('image.models', [{ provider: 'fake-provider', id: 'image-a' }]);
      const { generate } = importModule('gen_image');
      await Promise.all(Array.from({length: 6}, (_, i) => generate('item ' + i)));
    `, controller.signal);
    await admitted.promise;
    controller.abort();
    assert.equal((await pending).isError, true);
    assert.equal(fixture.calls.length, 4);
    assert.ok(signals.every(signal => signal.aborted));
    assert.equal(fixture.entries.length, 0);
  });

test('generate stops on post-dispatch errors and text-only results without trying another candidate', async (t) => {
  const a = fakeModel('image-a', 'image', { input: ['text'], output: ['image'] });
  const b = fakeModel('image-b', 'image', { input: ['text'], output: ['image'] });
  let mode: 'error' | 'text' = 'error';
  const fixture = await setup(t, {
    catalog: { image: [a, b] },
    generateImages: async (model) => {
      assert.equal(model.id, 'image-a');
      if (mode === 'error') {
        return {
          api: model.api, provider: model.provider, model: model.id, output: [],
          stopReason: 'error', errorMessage: 'provider said model unavailable', timestamp: 1,
        };
      }
      return stopResult(model, { output: [{ type: 'text', text: 'Sorry, no image' }] });
    },
  });
  const first = await fixture.run(`
    store("image.models", [
      { provider: "fake-provider", id: "image-a" },
      { provider: "fake-provider", id: "image-b" },
    ]);
    const { generate } = importModule("gen_image");
    try {
      await generate("q");
      return JSON.stringify({ error: "NO_ERROR" });
    } catch (error) {
      return JSON.stringify({ message: error.message });
    }
  `);
  const firstOut = scriptJson<{ message: string }>(first);
  assert.match(firstOut.message, /image-a/);
  assert.match(firstOut.message, /provider said model unavailable/);
  assert.deepEqual(fixture.calls.map((call) => call.id), ['image-a']);

  mode = 'text';
  const second = await fixture.run(`
    const { generate } = importModule("gen_image");
    try {
      await generate("q");
      return JSON.stringify({ error: "NO_ERROR" });
    } catch (error) {
      return JSON.stringify({ message: error.message });
    }
  `);
  const secondOut = scriptJson<{ message: string }>(second);
  assert.match(secondOut.message, /image-a/);
  assert.match(secondOut.message, /returned no image/);
  assert.match(secondOut.message, /Sorry, no image/);
  assert.deepEqual(fixture.calls.map((call) => call.id), ['image-a', 'image-a']);
});

test('gen_image rejects malformed image.options and call options before host work', async (t) => {
  const fixture = await setup(t, {
    catalog: { image: [fakeModel('image-a', 'image', { input: ['text'], output: ['image'] })] },
    generateImages: async () => { throw new Error('must not generate'); },
  });
  const result = await fixture.run(`
    const { generate } = importModule("gen_image");
    store("image.models", [{ provider: "fake-provider", id: "image-a" }]);
    const errors = {};
    async function check(name, fn) {
      try { await fn(); errors[name] = "NO_ERROR"; }
      catch (error) { errors[name] = error.message; }
    }
    await check("storedUnknown", async () => {
      store("image.options", { aspectRatio: "1:1", images: [] });
      await generate("q");
    });
    await check("storedType", async () => {
      store("image.options", { size: 1 });
      await generate("q");
    });
    await check("callUnknown", async () => {
      store("image.options", undefined);
      await generate("q", { apiKey: "fake-key" });
    });
    await check("callEmpty", async () => {
      await generate("q", { aspectRatio: " " });
    });
    await check("callNull", () => generate("q", { size: null }));
    await check("badPrompt", async () => {
      await generate(" ", {});
    });
    return JSON.stringify(errors);
  `);
  const errors = scriptJson<Record<string, string>>(result);
  assert.match(errors['storedUnknown'] ?? '', /load\("image\.options"\) does not accept images/);
  assert.match(errors['storedType'] ?? '', /load\("image\.options"\)\.size must be a non-empty string/);
  assert.match(errors['callUnknown'] ?? '', /generate\(\) options does not accept apiKey/);
  assert.match(errors['callEmpty'] ?? '', /generate\(\) options\.aspectRatio must be a non-empty string/);
  assert.match(errors['callNull'] ?? '', /generate\(\) options\.size must be a non-empty string/);
  assert.match(errors['badPrompt'] ?? '', /generate\(\) prompt must be a non-empty string/);
  assert.equal(fixture.calls.length, 0);
});
