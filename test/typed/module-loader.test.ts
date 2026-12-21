import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { extractModuleDescription, ModuleLoadError, ModuleRegistry, staticModuleSpecifiers } from '../../src/capability/module-loader.ts';

async function tempDir(t: TestContext): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'pi-module-loader-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test('module registry prepares static CommonJS-like modules with module-relative imports', async (t) => {
  const root = await tempDir(t);
  await mkdir(path.join(root, 'workflows'));
  await writeFile(path.join(root, 'workflows', 'format.js'), 'module.exports = { normalize(value) { return value; } };');
  await writeFile(path.join(root, 'workflows', 'main.js'), [
    "const format = importModule('./format.js');",
    'module.exports = { async run(value) { return format.normalize(value); } };',
  ].join('\n'));

  const registry = new ModuleRegistry({ workspaceRoot: root, cwd: root });
  const plan = registry.prepare('./workflows/main.js');
  assert.equal(plan.entry.descriptor.id, './workflows/main.js');
  assert.equal(plan.modules.length, 2);
  assert.deepEqual(plan.entry.imports.map((entry) => entry.descriptor.id), ['./workflows/format.js']);
  assert.match(plan.entry.factorySource, /^\(function\(module,exports,importModule\)\{/);
  assert.match(plan.entry.factorySource, /module\.exports/);
});

test('module names reject collisions while keeping the first registration', async (t) => {
  const root = await tempDir(t);
  const packageDir = path.join(root, 'package');
  const agentDir = path.join(root, 'agent');
  await mkdir(packageDir);
  await mkdir(agentDir);
  const first = path.join(packageDir, 'github.js');
  const second = path.join(agentDir, 'github.js');
  await writeFile(first, 'module.exports = {};');
  await writeFile(second, 'module.exports = {};');

  const registry = new ModuleRegistry({ workspaceRoot: root, cwd: root, packageDir, agentDir });
  registry.register('github', first, 'package');
  assert.throws(() => registry.register('github', second, 'agent'), (error: unknown) => {
    assert.ok(error instanceof ModuleLoadError);
    assert.equal(error.code, 'module_name_conflict');
    return true;
  });
  assert.equal(registry.list()[0]?.filePath, first);
});

test('directory discovery reports package-agent module collisions', async (t) => {
  const root = await tempDir(t);
  const packageDir = path.join(root, 'package');
  const agentDir = path.join(root, 'agent');
  await mkdir(packageDir);
  await mkdir(agentDir);
  await writeFile(path.join(packageDir, 'shared.js'), 'module.exports = {};');
  await writeFile(path.join(agentDir, 'shared.js'), 'module.exports = {};');

  const registry = new ModuleRegistry({ packageDir, agentDir });
  registry.registerDirectory(packageDir, 'package');
  assert.throws(() => registry.registerDirectory(agentDir, 'agent', new Set(['shared'])), (error: unknown) => {
    assert.ok(error instanceof ModuleLoadError);
    assert.equal(error.code, 'module_name_conflict');
    assert.match(error.message, /shared/);
    return true;
  });
});

test('workspace modules reject path escape and symlink traversal', async (t) => {
  const root = await tempDir(t);
  const outside = await tempDir(t);
  await writeFile(path.join(outside, 'escape.js'), 'module.exports = {};');
  await symlink(outside, path.join(root, 'linked'));
  const registry = new ModuleRegistry({ workspaceRoot: root, cwd: root });

  assert.throws(() => registry.prepare('../escape.js'), (error: unknown) => {
    assert.ok(error instanceof ModuleLoadError);
    assert.equal(error.code, 'module_path_escape');
    return true;
  });
  assert.throws(() => registry.prepare('./linked/escape.js'), (error: unknown) => {
    assert.ok(error instanceof ModuleLoadError);
    assert.equal(error.code, 'module_path_escape');
    return true;
  });
});

test('module imports require static string literals and cycles are rejected', async (t) => {
  const root = await tempDir(t);
  await writeFile(path.join(root, 'dynamic.js'), 'const name = "./other.js"; importModule(name);');
  await writeFile(path.join(root, 'a.js'), "importModule('./b.js'); module.exports = {};\n");
  await writeFile(path.join(root, 'b.js'), "importModule('./a.js'); module.exports = {};\n");
  const registry = new ModuleRegistry({ workspaceRoot: root, cwd: root });

  assert.throws(() => registry.prepare('./dynamic.js'), (error: unknown) => {
    assert.ok(error instanceof ModuleLoadError);
    assert.equal(error.code, 'module_source_invalid');
    return true;
  });
  assert.throws(() => registry.prepare('./a.js'), (error: unknown) => {
    assert.ok(error instanceof ModuleLoadError);
    assert.equal(error.code, 'module_cycle');
    return true;
  });
});

test('static import scanning ignores comments and quoted source text', () => {
  assert.deepEqual(
    staticModuleSpecifiers(`// importModule(dynamic)\nconst text = "importModule(dynamic)";\nimportModule('./real.js');`),
    ['./real.js'],
  );
});

test('static import scanning handles regex literals, template expressions, and methods', () => {
  const source = "const re = /'/; function f() { return /'/; } const obj = { importModule(value) {} }; const text = `\${importModule('./template.js')}`; importModule('./real.js');";
  assert.deepEqual(staticModuleSpecifiers(source), ['./template.js', './real.js']);
});

test('module preparation enforces source and empty-plan limits', async (t) => {
  const root = await tempDir(t);
  await writeFile(path.join(root, 'large.js'), `module.exports = "${'x'.repeat(256 * 1024)}";`);
  const registry = new ModuleRegistry({ workspaceRoot: root, cwd: root });
  assert.throws(() => registry.prepare('./large.js'), (error: unknown) => {
    assert.ok(error instanceof ModuleLoadError);
    assert.equal(error.code, 'module_source_invalid');
    return true;
  });
  assert.throws(() => registry.prepareMany([]), (error: unknown) => error instanceof ModuleLoadError);
});

test('module loader rejects absolute paths, non-js/mjs extensions, excessive depth, and module count limits', async (t) => {
  const root = await tempDir(t);
  await writeFile(path.join(root, 'abs.js'), 'module.exports = {};');
  await writeFile(path.join(root, 'bad.ts'), 'export const x: number = 1;');
  await writeFile(path.join(root, 'data.json'), '{}');
  await writeFile(path.join(root, 'bad.cjs'), 'module.exports = {};');
  const registry = new ModuleRegistry({ workspaceRoot: root, cwd: root });

  for (const bad of [path.join(root, 'abs.js'), './bad.ts', './data.json', './bad.cjs']) {
    assert.throws(() => registry.prepare(bad), (error: unknown) => {
      assert.ok(error instanceof ModuleLoadError);
      assert.equal(error.code, 'module_path_invalid');
      return true;
    });
  }

  // Depth > 16 (0 -> 1 -> ... -> 17)
  await writeFile(path.join(root, 'd17.js'), 'module.exports = { end: true };');
  for (let i = 16; i >= 0; i -= 1) {
    await writeFile(path.join(root, `d${i}.js`), `importModule('./d${i + 1}.js'); module.exports = {};`);
  }
  assert.throws(() => registry.prepare('./d0.js'), (error: unknown) => {
    assert.ok(error instanceof ModuleLoadError);
    assert.equal(error.code, 'module_source_invalid');
    assert.match(error.message, /depth/i);
    return true;
  });

  // Count > 64 (1 entry + 65 leaves = 66 modules)
  const leafImports: string[] = [];
  for (let i = 0; i < 65; i += 1) {
    await writeFile(path.join(root, `leaf-${i}.js`), `module.exports = ${i};`);
    leafImports.push(`importModule('./leaf-${i}.js');`);
  }
  await writeFile(path.join(root, 'many.js'), `${leafImports.join('\n')}\nmodule.exports = {};`);
  assert.throws(() => registry.prepare('./many.js'), (error: unknown) => {
    assert.ok(error instanceof ModuleLoadError);
    assert.equal(error.code, 'module_source_invalid');
    assert.match(error.message, /64 modules/);
    return true;
  });
});

test('package modules resolve without a workspace cwd and broken directory entries are skipped', async (t) => {
  const root = await tempDir(t);
  const packageDir = path.join(root, 'package');
  await mkdir(packageDir);
  await writeFile(path.join(packageDir, 'preset.js'), 'module.exports = { value: 1 };');
  await symlink(path.join(packageDir, 'missing.js'), path.join(packageDir, 'stale.js'));
  const registry = new ModuleRegistry({ packageDir });
  registry.registerDirectory(packageDir, 'package');
  assert.equal(registry.resolve('preset').id, 'preset');
  assert.equal(registry.list().some((entry) => entry.id === 'stale'), false);
});

test('agent modules may resolve through a trusted symlinked module directory', async (t) => {
  const root = await tempDir(t);
  const source = await tempDir(t);
  await writeFile(path.join(source, 'helper.js'), 'module.exports = {};');
  await writeFile(path.join(source, 'niri-cua.js'), "const helper = importModule('./helper.js'); module.exports = { helper };");
  const agentDir = path.join(root, 'agent');
  await mkdir(agentDir);
  await symlink(source, path.join(agentDir, 'codemode-modules'));
  const registry = new ModuleRegistry({ workspaceRoot: root, cwd: root, agentDir: path.join(agentDir, 'codemode-modules') });
  const descriptor = registry.register('niri-cua', path.join(agentDir, 'codemode-modules', 'niri-cua.js'), 'agent');
  assert.equal(descriptor.kind, 'agent');
  const plan = registry.prepare('niri-cua');
  assert.equal(plan.entry.descriptor.id, 'niri-cua');
  assert.equal(plan.entry.imports[0]?.descriptor.kind, 'agent');
  assert.equal(plan.entry.imports[0]?.descriptor.filePath, path.join(source, 'helper.js'));
});

test('extractModuleDescription extracts concise JSDoc for package/agent modules and skips workspace', async (t) => {
  const root = await tempDir(t);
  const packageDir = path.join(root, 'package');
  const agentDir = path.join(root, 'agent');
  await mkdir(packageDir);
  await mkdir(agentDir);

  const bomShebang = path.join(packageDir, 'cua.js');
  await writeFile(bomShebang, [
    '\uFEFF#!/usr/bin/env node',
    '  /**\r',
    '   * Capture and normalize\u0007 desktop\tscreenshots.\r',
    '   *   \u001b[31mBounded summary\u001b[0m.\r',
    '   */',
    'const SECRET_SOURCE = "never returned";',
    'module.exports = { SECRET_SOURCE };',
  ].join('\n'));

  const longJsDoc = path.join(agentDir, 'long.js');
  await writeFile(longJsDoc, `/**\n * ${'word '.repeat(120)}\n */\nmodule.exports = {};`);

  const noJsDoc = path.join(agentDir, 'plain.js');
  await writeFile(noJsDoc, '/* plain comment */\nmodule.exports = { code: true };');

  const unclosed = path.join(agentDir, 'unclosed.js');
  await writeFile(unclosed, `/**\n * ${'a'.repeat(5000)}\n */\nmodule.exports = {};`);

  const empty = path.join(agentDir, 'empty.js');
  await writeFile(empty, '/**\n *   \n */\nmodule.exports = {};');

  const workspaceMod = path.join(root, 'work.js');
  await writeFile(workspaceMod, '/** Workspace module description */\nmodule.exports = {};');

  assert.equal(extractModuleDescription(bomShebang), 'Capture and normalize desktop screenshots. Bounded summary.');
  const truncated = extractModuleDescription(longJsDoc);
  assert.ok(truncated !== undefined && truncated.length <= 400 && truncated.endsWith('…'));
  assert.equal(extractModuleDescription(noJsDoc), undefined);
  assert.equal(extractModuleDescription(unclosed), undefined);
  assert.equal(extractModuleDescription(empty), undefined);
  assert.equal(extractModuleDescription(path.join(root, 'missing.js')), undefined);

  const registry = new ModuleRegistry({ workspaceRoot: root, cwd: root, packageDir, agentDir });
  registry.registerDirectory(packageDir, 'package');
  registry.registerDirectory(agentDir, 'agent');
  const pkgDesc = registry.resolve('cua');
  assert.equal(pkgDesc.description, 'Capture and normalize desktop screenshots. Bounded summary.');
  assert.doesNotMatch(pkgDesc.description ?? '', /SECRET_SOURCE/);
  assert.equal(registry.resolve('plain').description, undefined);
  assert.equal(registry.resolve('./work.js').description, undefined);
});
