import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { CodemodeSandbox } from '@earendil-works/pi-codemode';
import { ModuleRegistry } from '../../src/capability/module-loader.ts';
import { injectModuleRuntime } from '../../src/capability/module-runtime.ts';

async function tempDir(t: TestContext): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'pi-module-runtime-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

test('prepared factories execute inside QuickJS and return module exports', async (t) => {
  const root = await tempDir(t);
  await mkdir(path.join(root, 'workflow'));
  await writeFile(path.join(root, 'workflow', 'format.js'), 'module.exports = { normalize(value) { return `formatted:${value}`; } };');
  await writeFile(path.join(root, 'workflow', 'main.js'), [
    "const format = importModule('./format.js');",
    'module.exports = { run(value) { return format.normalize(value); } };',
  ].join('\n'));
  const registry = new ModuleRegistry({ workspaceRoot: root, cwd: root });
  const plan = registry.prepare('./workflow/main.js');
  const sandbox = new CodemodeSandbox();
  try {
    const result = await sandbox.execute(injectModuleRuntime('return importModule("./workflow/main.js").run("ok");', plan));
    assert.equal(result.ok, true);
    if (result.ok) assert.equal(result.value, 'formatted:ok');
  } finally {
    await sandbox.close();
  }
});

test('module runtime preserves the options directive as the first line', async (t) => {
  const root = await tempDir(t);
  await writeFile(path.join(root, 'main.js'), 'module.exports = { value: 42 };');
  const registry = new ModuleRegistry({ workspaceRoot: root, cwd: root });
  const plan = registry.prepare('./main.js');
  const code = injectModuleRuntime('// @options: {"timeout_ms": 1000}\nreturn importModule("./main.js").value;', plan);
  assert.match(code, /^\/\/ @options: \{"timeout_ms": 1000\}\n/);
  const sandbox = new CodemodeSandbox();
  try {
    const result = await sandbox.execute(code);
    assert.equal(result.ok, true);
    if (result.ok) assert.equal(result.value, 42);
  } finally {
    await sandbox.close();
  }
});

test('module runtime keeps host paths out of injected source and appends after the script', async (t) => {
  const root = await tempDir(t);
  await writeFile(path.join(root, 'main.js'), 'module.exports = { value: 42 };');
  const registry = new ModuleRegistry({ workspaceRoot: root, cwd: root });
  const plan = registry.prepare('./main.js');
  const code = injectModuleRuntime('throw new Error("main");', plan);
  assert.equal(code.startsWith('throw new Error("main");'), true);
  assert.doesNotMatch(code, new RegExp(escapeRegExp(root)));
  assert.match(code, /harness-module:\.\/main\.js/);
  const sandbox = new CodemodeSandbox();
  try {
    const result = await sandbox.execute(code);
    assert.equal(result.ok, false);
    if (!result.ok) assert.match(result.error.message, /main/);
  } finally {
    await sandbox.close();
  }
});

test('module failures preserve the stable module ID and source line', async (t) => {
  const root = await tempDir(t);
  await writeFile(path.join(root, 'main.js'), [
    'const value = 1;',
    'throw new Error("module failure");',
  ].join('\n'));
  const registry = new ModuleRegistry({ workspaceRoot: root, cwd: root });
  const plan = registry.prepare('./main.js');
  const sandbox = new CodemodeSandbox();
  try {
    const result = await sandbox.execute(injectModuleRuntime('return importModule("./main.js");', plan));
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.match(result.error.stack ?? '', /harness-module:\.\/main\.js:2/);
      assert.doesNotMatch(result.error.stack ?? '', new RegExp(escapeRegExp(root)));
    }
  } finally {
    await sandbox.close();
  }
});

test('exported function failures preserve the stable module ID and source line', async (t) => {
  const root = await tempDir(t);
  await writeFile(path.join(root, 'main.js'), 'module.exports = { run() { throw new Error("export failure"); } };');
  const registry = new ModuleRegistry({ workspaceRoot: root, cwd: root });
  const plan = registry.prepare('./main.js');
  const sandbox = new CodemodeSandbox();
  try {
    const result = await sandbox.execute(injectModuleRuntime('return importModule("./main.js").run();', plan));
    assert.equal(result.ok, false);
    if (!result.ok) {
      const stack = result.error.stack ?? '';
      assert.match(stack, /harness-module:\.\/main\.js:1/);
      assert.match(stack, /codemode\.js:1/);
      assert.doesNotMatch(stack, /<input>:/);
      assert.doesNotMatch(stack, new RegExp(escapeRegExp(root)));
    }

    const caught = await sandbox.execute(injectModuleRuntime(`
      const mod = importModule("./main.js");
      try {
        mod.run();
      } catch (error) {
        return String(error && error.stack || error);
      }
    `, plan));
    assert.equal(caught.ok, true);
    if (caught.ok) {
      assert.match(String(caught.value), /harness-module:\.\/main\.js:1/);
      assert.match(String(caught.value), /codemode\.js:4/);
      assert.doesNotMatch(String(caught.value), /<input>:/);
    }
  } finally {
    await sandbox.close();
  }
});

test('identical exported function sources map to their own module', async (t) => {
  const root = await tempDir(t);
  const source = 'module.exports = {fail() {throw Error("MAGIC")}};';
  await writeFile(path.join(root, 'first.js'), source);
  await writeFile(path.join(root, 'second.js'), source);
  await writeFile(path.join(root, 'main.js'), [
    'module.exports = {',
    "  first: importModule('./first.js'),",
    "  second: importModule('./second.js'),",
    '};',
  ].join('\n'));
  const registry = new ModuleRegistry({ workspaceRoot: root, cwd: root });
  const plan = registry.prepare('./main.js');
  const sandbox = new CodemodeSandbox();
  try {
    const result = await sandbox.execute(injectModuleRuntime(`
      const modules = importModule("./main.js");
      const stacks = [];
      for (const key of ['first', 'second']) {
        try {
          modules[key].fail();
        } catch (error) {
          stacks.push(String(error && error.stack || error));
        }
      }
      return JSON.stringify(stacks);
    `, plan));
    assert.equal(result.ok, true);
    if (result.ok) {
      const stacks = JSON.parse(String(result.value)) as string[];
      assert.match(stacks[0] ?? '', /harness-module:\.\/first\.js:1/);
      assert.doesNotMatch(stacks[0] ?? '', /second\.js/);
      assert.match(stacks[1] ?? '', /harness-module:\.\/second\.js:1/);
      assert.doesNotMatch(stacks[1] ?? '', /first\.js/);
    }
  } finally {
    await sandbox.close();
  }
});

test('module runtime preserves export identity, function properties, classes, getters, and frozen objects', async (t) => {
  const root = await tempDir(t);
  await writeFile(path.join(root, 'main.js'), [
    'const fn = function exported(value) { return value + 1; };',
    "fn.extra = 'kept';",
    "fn.prototype.method = function () { return 'prototype'; };",
    'class Counter {',
    '  constructor() { this.value = 1; }',
    '  get doubled() { return this.value * 2; }',
    '  increment() { return ++this.value; }',
    '}',
    'const frozen = Object.freeze({ marker: 7 });',
    'let reads = 0;',
    'const getterBacked = { get value() { return ++reads; } };',
    'module.exports = { fn, alias: fn, Counter, frozen, getterBacked };',
  ].join('\n'));
  const registry = new ModuleRegistry({ workspaceRoot: root, cwd: root });
  const plan = registry.prepare('./main.js');
  const sandbox = new CodemodeSandbox();
  try {
    const result = await sandbox.execute(injectModuleRuntime(`
      const first = importModule('./main.js');
      const second = importModule('./main.js');
      const counter = new first.Counter();
      return JSON.stringify({
        sameModule: first === second,
        sameFunction: first.fn === first.alias,
        extra: first.fn.extra,
        prototypeMethod: first.fn.prototype.method(),
        className: first.Counter.name,
        instanceOf: counter instanceof first.Counter,
        doubled: counter.doubled,
        incremented: counter.increment(),
        frozen: Object.isFrozen(first.frozen),
        frozenMarker: first.frozen.marker,
        getter: first.getterBacked.value,
        getterDescriptor: typeof Object.getOwnPropertyDescriptor(first.getterBacked, 'value').get,
      });
    `, plan));
    assert.equal(result.ok, true);
    if (result.ok) {
      assert.deepEqual(JSON.parse(String(result.value)), {
        sameModule: true,
        sameFunction: true,
        extra: 'kept',
        prototypeMethod: 'prototype',
        className: 'Counter',
        instanceOf: true,
        doubled: 2,
        incremented: 2,
        frozen: true,
        frozenMarker: 7,
        getter: 1,
        getterDescriptor: 'function',
      });
    }
  } finally {
    await sandbox.close();
  }
});

test('failed module initialization never leaves partially cached exports', async (t) => {
  const root = await tempDir(t);
  await writeFile(path.join(root, 'state.js'), 'module.exports = { attempts: 0 };');
  await writeFile(path.join(root, 'bad.js'), [
    "const state = importModule('./state.js');",
    'state.attempts += 1;',
    'module.exports.partial = state.attempts;',
    'throw new Error(`init failed ${state.attempts}`);',
  ].join('\n'));
  await writeFile(path.join(root, 'outer.js'), "module.exports = importModule('./bad.js');");
  const registry = new ModuleRegistry({ workspaceRoot: root, cwd: root });
  const plan = registry.prepareMany(['./outer.js', './state.js']);
  const sandbox = new CodemodeSandbox();
  try {
    const result = await sandbox.execute(injectModuleRuntime(`
      const state = importModule('./state.js');
      const failures = [];
      let returnedPartial = false;
      for (let index = 0; index < 3; index += 1) {
        try {
          const loaded = importModule('./outer.js');
          returnedPartial = loaded && loaded.partial !== undefined;
        } catch (error) {
          failures.push(String(error && error.message || error));
        }
      }
      return JSON.stringify({ attempts: state.attempts, failures, returnedPartial });
    `, plan));
    assert.equal(result.ok, true);
    if (result.ok) {
      assert.deepEqual(JSON.parse(String(result.value)), {
        attempts: 3,
        failures: ['init failed 1', 'init failed 2', 'init failed 3'],
        returnedPartial: false,
      });
    }
  } finally {
    await sandbox.close();
  }
});

test('module stack mapping leaves messages, main frames, and unrelated eval frames unchanged', async (t) => {
  const root = await tempDir(t);
  await writeFile(path.join(root, 'main.js'), 'module.exports = { fail() { throw new Error("bad <input>:99"); } };');
  const registry = new ModuleRegistry({ workspaceRoot: root, cwd: root });
  const plan = registry.prepare('./main.js');
  const sandbox = new CodemodeSandbox();
  try {
    const result = await sandbox.execute(injectModuleRuntime('importModule("./main.js");\nimportModule("./main.js").fail();', plan));
    assert.equal(result.ok, false);
    if (!result.ok) {
      const stack = result.error.stack ?? '';
      assert.match(stack, /^Error: bad <input>:99/);
      assert.match(stack, /harness-module:\.\/main\.js:1/);
      assert.match(stack, /at <anonymous> \(codemode\.js:2:/);
      assert.doesNotMatch(stack, /Error: bad harness-module/);
      assert.doesNotMatch(stack.split('\n').slice(1).join('\n'), /<input>:/);
    }

    const evalResult = await sandbox.execute(injectModuleRuntime(`
      importModule("./main.js");
      let evalStack = '';
      try {
        eval('function userEval() {\\n  throw new Error("USER_EVAL");\\n}\\nuserEval();');
      } catch (error) {
        evalStack = String(error && error.stack || error);
      }
      let functionStack = '';
      try {
        new Function('throw new Error("USER_FUNCTION")')();
      } catch (error) {
        functionStack = String(error && error.stack || error);
      }
      return JSON.stringify({ evalStack, functionStack });
    `, plan));
    assert.equal(evalResult.ok, true);
    if (evalResult.ok) {
      const parsed = JSON.parse(String(evalResult.value)) as { evalStack: string; functionStack: string };
      assert.match(parsed.evalStack, /<input>:2:/);
      assert.doesNotMatch(parsed.evalStack, /harness-module:/);
      assert.match(parsed.functionStack, /<input>:3:/);
      assert.doesNotMatch(parsed.functionStack, /harness-module:/);
    }
  } finally {
    await sandbox.close();
  }
});

test('module runtime compiles each module lazily so an unimported broken dependency does not block valid imports', async (t) => {
  const root = await tempDir(t);
  await writeFile(path.join(root, 'good.js'), 'module.exports = { value: 41 };');
  await writeFile(path.join(root, 'broken.js'), 'function broken( {');
  await writeFile(path.join(root, 'main.js'), [
    "const good = importModule('./good.js');",
    'module.exports = { good, unused() { return importModule(\'./broken.js\'); } };',
  ].join('\n'));
  const registry = new ModuleRegistry({ workspaceRoot: root, cwd: root });
  const plan = registry.prepare('./main.js');
  assert.equal(plan.modules.some((module) => module.descriptor.id === './broken.js'), true);
  const sandbox = new CodemodeSandbox();
  try {
    const valid = await sandbox.execute(injectModuleRuntime('return importModule("./main.js").good.value;', plan));
    assert.equal(valid.ok, true);
    if (valid.ok) assert.equal(valid.value, 41);

    const broken = await sandbox.execute(injectModuleRuntime(`
      try {
        importModule("./main.js").unused();
      } catch (error) {
        return String(error && error.stack || error);
      }
    `, plan));
    assert.equal(broken.ok, true);
    if (broken.ok) {
      assert.match(String(broken.value), /harness-module:\.\/broken\.js:1/);
      assert.doesNotMatch(String(broken.value), /<input>:/);
    }
  } finally {
    await sandbox.close();
  }
});

test('top-level relative imports resolve from a session cwd below the workspace root', async (t) => {
  const root = await tempDir(t);
  const cwd = path.join(root, 'project');
  await mkdir(path.join(cwd, 'workflow'), { recursive: true });
  await writeFile(path.join(cwd, 'workflow', 'main.js'), 'module.exports = { value: 7 };');
  const registry = new ModuleRegistry({ workspaceRoot: root, cwd });
  const plan = registry.prepare('./workflow/main.js');
  const sandbox = new CodemodeSandbox();
  try {
    const result = await sandbox.execute(injectModuleRuntime('return importModule("./workflow/main.js").value;', plan));
    assert.equal(result.ok, true);
    if (result.ok) assert.equal(result.value, 7);
  } finally {
    await sandbox.close();
  }
});
