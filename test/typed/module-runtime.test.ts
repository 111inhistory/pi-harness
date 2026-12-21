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
  assert.doesNotMatch(code, new RegExp(root.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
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
      assert.doesNotMatch(result.error.stack ?? '', new RegExp(root.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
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
    if (!result.ok) assert.match(result.error.stack ?? '', /harness-module:\.\/main\.js:1/);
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
