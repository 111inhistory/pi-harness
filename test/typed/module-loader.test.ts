import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { extractModuleDescription, ModuleLoadError, ModuleRegistry, staticModuleSpecifiers } from '../../src/capability/module-loader.ts';

async function tempDir(t: TestContext): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'pi-module-loader-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function pathPattern(value: string): RegExp {
  return new RegExp(value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
}

type LoadErrorExpectation = {
  readonly code: ModuleLoadError['code'];
  readonly moduleId?: string;
  readonly message?: RegExp;
  readonly root?: string;
};

function assertLoadError(run: () => unknown, expected: LoadErrorExpectation): void {
  assert.throws(run, (error: unknown) => {
    assert.ok(error instanceof ModuleLoadError);
    assert.equal(error.code, expected.code);
    if (expected.moduleId !== undefined) assert.equal(error.moduleId, expected.moduleId);
    if (expected.message !== undefined) assert.match(error.message, expected.message);
    if (expected.root !== undefined) assert.doesNotMatch(error.message, pathPattern(expected.root));
    return true;
  });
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
  assert.match(plan.entry.source, /^const format = importModule/);
  assert.match(plan.entry.source, /module\.exports/);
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
  assertLoadError(() => registry.register('github', second, 'agent'), {
    code: 'module_name_conflict',
    root,
  });
  assert.equal(registry.list()[0]?.filePath, first);
});

test('directory discovery skips a lower-priority agent module with the same name', async (t) => {
  const root = await tempDir(t);
  const packageDir = path.join(root, 'package');
  const agentDir = path.join(root, 'agent');
  await mkdir(packageDir);
  await mkdir(agentDir);
  await writeFile(path.join(packageDir, 'shared.js'), 'module.exports = {};');
  await writeFile(path.join(agentDir, 'shared.js'), 'module.exports = {};');

  const registry = new ModuleRegistry({ packageDir, agentDir });
  registry.registerDirectory(packageDir, 'package');
  registry.registerDirectory(agentDir, 'agent');
  assert.deepEqual(registry.list().map((mod) => mod.id), ['shared']);
  assert.equal(registry.resolve('shared').kind, 'package');
});

test('workspace modules reject path escape and symlink traversal', async (t) => {
  const root = await tempDir(t);
  const outside = await tempDir(t);
  await writeFile(path.join(outside, 'escape.js'), 'module.exports = {};');
  await symlink(outside, path.join(root, 'linked'));
  const registry = new ModuleRegistry({ workspaceRoot: root, cwd: root });

  assertLoadError(() => registry.prepare('../escape.js'), {
    code: 'module_path_escape',
    root,
  });
  assertLoadError(() => registry.prepare('./linked/escape.js'), {
    code: 'module_path_escape',
    root,
  });
});

test('module imports require static string literals and cycles are rejected', async (t) => {
  const root = await tempDir(t);
  await writeFile(path.join(root, 'dynamic.js'), 'const name = "./other.js"; importModule(name);');
  await writeFile(path.join(root, 'a.js'), "importModule('./b.js'); module.exports = {};\n");
  await writeFile(path.join(root, 'b.js'), "importModule('./a.js'); module.exports = {};\n");
  const registry = new ModuleRegistry({ workspaceRoot: root, cwd: root });

  assertLoadError(() => registry.prepare('./dynamic.js'), {
    code: 'module_source_invalid',
    moduleId: './dynamic.js',
    message: /Module \.\/dynamic\.js:1:\d+/,
    root,
  });
  assertLoadError(() => registry.prepare('./a.js'), {
    code: 'module_cycle',
    root,
  });
});

test('static preparation errors use stable virtual IDs, source positions, and sanitized diagnostics', async (t) => {
  const root = await tempDir(t);
  const packageDir = path.join(root, 'package');
  await mkdir(packageDir);
  await writeFile(path.join(root, 'invalid.js'), [
    '// header',
    '  importModule(name);',
    'module.exports = {};',
  ].join('\n'));
  await writeFile(path.join(root, 'template.js'), [
    'const first = 1;',
    'const text = `${importModule(name)}`;',
  ].join('\n'));
  await writeFile(path.join(packageDir, 'named.js'), [
    '// header',
    'importModule(name);',
    'module.exports = {};',
  ].join('\n'));
  await writeFile(path.join(root, 'abs.js'), 'module.exports = {};');

  const workspace = new ModuleRegistry({ workspaceRoot: root, cwd: root });
  assertLoadError(() => workspace.prepare('./invalid.js'), {
    code: 'module_source_invalid',
    moduleId: './invalid.js',
    message: /Module \.\/invalid\.js:2:3 must use a static string literal/,
    root,
  });
  assertLoadError(() => workspace.prepare('./template.js'), {
    code: 'module_source_invalid',
    message: /Module \.\/template\.js:2:17 must use a static string literal/,
    root,
  });
  assertLoadError(() => workspace.prepare(path.join(root, 'abs.js')), {
    code: 'module_path_invalid',
    root,
  });
  assertLoadError(() => staticModuleSpecifiers('// header\nimportModule(name);'), {
    code: 'module_source_invalid',
    moduleId: '<script>',
    message: /Module <script>:2:1 must use a static string literal/,
  });
  assertLoadError(() => staticModuleSpecifiers('const a = 1;\r\n\u2028importModule('), {
    code: 'module_source_invalid',
    message: /Module <script>:3:1 must use a static string literal/,
  });

  const named = new ModuleRegistry({ packageDir });
  named.registerDirectory(packageDir, 'package');
  assertLoadError(() => named.prepare('named'), {
    code: 'module_source_invalid',
    moduleId: 'named',
    message: /Module named:2:1 must use a static string literal/,
    root,
  });
});

test('loader sanitizes filesystem failures while preserving module identity', async (t) => {
  const root = await tempDir(t);
  const packageDir = path.join(root, 'package');
  await mkdir(packageDir);
  const gone = path.join(packageDir, 'gone.js');
  await writeFile(gone, 'module.exports = {};');
  const registry = new ModuleRegistry({ packageDir });
  registry.registerDirectory(packageDir, 'package');
  await unlink(gone);

  assertLoadError(() => registry.prepare('gone'), {
    code: 'module_not_found',
    moduleId: 'gone',
    message: /Cannot read module gone/,
    root,
  });

  const notDirectory = path.join(root, 'not-a-directory');
  await writeFile(notDirectory, 'not a directory');
  assertLoadError(() => registry.registerDirectory(notDirectory, 'package'), {
    code: 'module_path_invalid',
    message: /Cannot read package module directory/,
    root,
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
  assertLoadError(() => registry.prepare('./large.js'), {
    code: 'module_source_invalid',
    message: /262144/,
    root,
  });
  assertLoadError(() => registry.prepareMany([]), { code: 'module_source_invalid' });
});

test('module loader rejects absolute paths and non-js/mjs extensions', async (t) => {
  const root = await tempDir(t);
  await writeFile(path.join(root, 'abs.js'), 'module.exports = {};');
  await writeFile(path.join(root, 'bad.ts'), 'export const x: number = 1;');
  await writeFile(path.join(root, 'data.json'), '{}');
  await writeFile(path.join(root, 'bad.cjs'), 'module.exports = {};');
  const registry = new ModuleRegistry({ workspaceRoot: root, cwd: root });

  for (const bad of [path.join(root, 'abs.js'), './bad.ts', './data.json', './bad.cjs']) {
    assertLoadError(() => registry.prepare(bad), {
      code: 'module_path_invalid',
      root,
    });
  }
});

test('module loader enforces dependency depth boundaries including cached dependencies', async (t) => {
  const root = await tempDir(t);
  const registry = new ModuleRegistry({ workspaceRoot: root, cwd: root });

  // Depth 17 is rejected.
  await writeFile(path.join(root, 'd17.js'), 'module.exports = { end: true };');
  for (let i = 16; i >= 0; i -= 1) {
    await writeFile(path.join(root, `d${i}.js`), `importModule('./d${i + 1}.js'); module.exports = {};`);
  }
  assertLoadError(() => registry.prepare('./d0.js'), {
    code: 'module_source_invalid',
    message: /depth/i,
    root,
  });

  // Reusing a prepared dependency must still account for its subtree depth.
  assert.equal(registry.prepare('./d1.js').modules.length, 17);
  assertLoadError(() => registry.prepareMany(['./d1.js', './d0.js']), {
    code: 'module_source_invalid',
    message: /depth/i,
    root,
  });
});

test('module loader enforces module count boundaries and counts duplicate imports once', async (t) => {
  const root = await tempDir(t);
  const registry = new ModuleRegistry({ workspaceRoot: root, cwd: root });
  const leafImports: string[] = [];
  for (let i = 0; i < 63; i += 1) {
    await writeFile(path.join(root, `leaf-${i}.js`), `module.exports = ${i};`);
    leafImports.push(`importModule('./leaf-${i}.js');`);
  }

  // 1 entry + 63 leaves = 64 modules is accepted.
  await writeFile(path.join(root, 'accepted.js'), `${leafImports.join('\n')}\nmodule.exports = {};`);
  assert.equal(registry.prepare('./accepted.js').modules.length, 64);

  await writeFile(path.join(root, 'duplicate.js'), [
    "importModule('./leaf-0.js');",
    "importModule('./leaf-0.js');",
    ...leafImports.slice(1),
    'module.exports = {};',
  ].join('\n'));
  assert.equal(registry.prepare('./duplicate.js').modules.length, 64);

  await writeFile(path.join(root, 'repeat.js'), [
    ...Array.from({ length: 70 }, () => "importModule('./leaf-0.js');"),
    'module.exports = {};',
  ].join('\n'));
  assert.equal(registry.prepare('./repeat.js').modules.length, 2);

  // 1 entry + 64 leaves = 65 modules is rejected.
  await writeFile(path.join(root, 'leaf-63.js'), 'module.exports = 63;');
  await writeFile(path.join(root, 'overflow.js'), `${[...leafImports, "importModule('./leaf-63.js');"].join('\n')}\nmodule.exports = {};`);
  assertLoadError(() => registry.prepare('./overflow.js'), {
    code: 'module_source_invalid',
    message: /64 modules/,
    root,
  });

  // The entry is still visiting while its first leaf imports one extra module,
  // so the plan would contain 65 unique modules and must be rejected.
  await writeFile(path.join(root, 'extra.js'), 'module.exports = { extra: true };');
  await writeFile(path.join(root, 'leaf-0.js'), "importModule('./extra.js'); module.exports = 0;");
  await writeFile(path.join(root, 'nested-overflow.js'), `${leafImports.join('\n')}\nmodule.exports = {};`);
  assertLoadError(() => registry.prepare('./nested-overflow.js'), {
    code: 'module_source_invalid',
    message: /64 modules/,
    root,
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

test('linked entries in one repository share dependencies and stable IDs across import orders', async (t) => {
  const agentDir = await tempDir(t);
  const repo = await tempDir(t);
  const packageDir = await tempDir(t);
  await mkdir(path.join(repo, 'lib'));
  await writeFile(path.join(repo, 'lib', 'helper.js'), "module.exports = importModule('../value.js');");
  await writeFile(path.join(repo, 'value.js'), 'module.exports = {};');
  for (const name of ['one', 'two']) {
    const entry = path.join(repo, `${name}-entry.js`);
    await writeFile(entry, "module.exports = importModule('./lib/helper.js');");
    await symlink(entry, path.join(agentDir, `${name}.js`));
  }
  await symlink(path.join(repo, 'missing.js'), path.join(agentDir, 'stale.js'));
  await symlink(path.join(repo, 'value.js'), path.join(packageDir, 'escaped.js'));

  for (const names of [['one', 'two'], ['two', 'one']]) {
    const registry = new ModuleRegistry({ packageDir, agentDir });
    registry.registerDirectory(packageDir, 'package');
    registry.registerDirectory(agentDir, 'agent');
    assert.deepEqual(registry.list().map((module) => module.id), ['one', 'two']);
    assert.deepEqual(registry.prepareMany(names).modules.map((module) => module.descriptor.id).sort(), [
      '@agent-external/one/lib/helper.js', '@agent-external/one/value.js', 'one', 'two',
    ]);
  }
});

test('external agent entry dependencies cannot escape their target root or trust nested symlinks', async (t) => {
  const root = await tempDir(t);
  const outside = await tempDir(t);
  const agentModules = path.join(root, 'agent', 'codemode-modules');
  await mkdir(agentModules, { recursive: true });
  const target = path.join(outside, 'entry-root');
  await mkdir(target, { recursive: true });
  await writeFile(path.join(outside, 'sibling.js'), 'module.exports = {};');
  await writeFile(path.join(target, 'lexical-escape.js'), "importModule('../sibling.js'); module.exports = {};");
  await symlink(path.join(target, 'lexical-escape.js'), path.join(agentModules, 'lexical-escape.js'));
  await writeFile(path.join(outside, 'secret.js'), 'module.exports = {};');
  await symlink(path.join(outside, 'secret.js'), path.join(target, 'linked.js'));
  await writeFile(path.join(target, 'linked-entry.js'), "importModule('./linked.js'); module.exports = {};");
  await symlink(path.join(target, 'linked-entry.js'), path.join(agentModules, 'linked-entry.js'));
  await writeFile(path.join(target, 'nested.js'), 'module.exports = {};');
  await mkdir(path.join(agentModules, 'nested'));
  await symlink(path.join(target, 'nested.js'), path.join(agentModules, 'nested', 'internal.js'));
  await writeFile(path.join(agentModules, 'main.js'), "importModule('./nested/internal.js'); module.exports = {};");

  const registry = new ModuleRegistry({ workspaceRoot: root, cwd: root, agentDir: agentModules });
  registry.registerDirectory(agentModules, 'agent');
  assertLoadError(() => registry.prepare('lexical-escape'), {
    code: 'module_path_escape',
    moduleId: '../sibling.js',
    root: outside,
  });
  assertLoadError(() => registry.prepare('linked-entry'), {
    code: 'module_path_escape',
    moduleId: './linked.js',
    root: outside,
  });
  assertLoadError(() => registry.prepare('main'), {
    code: 'module_path_escape',
    moduleId: './nested/internal.js',
    root: outside,
  });
});

test('external agent entries sharing a file keep their own dependency root', async (t) => {
  const root = await tempDir(t);
  const outside = await tempDir(t);
  const agentModules = path.join(root, 'agent', 'codemode-modules');
  await mkdir(agentModules, { recursive: true });
  const repo = path.join(outside, 'repo');
  await mkdir(path.join(repo, 'sub'), { recursive: true });
  await writeFile(path.join(repo, 'file.js'), 'module.exports = { value: "inside" };');
  await writeFile(path.join(repo, 'sub', 'shared.js'), "const file = importModule('../file.js'); module.exports = file;");
  await writeFile(path.join(repo, 'outer.js'), "const shared = importModule('./sub/shared.js'); module.exports = shared;");
  await writeFile(path.join(repo, 'sub', 'inner.js'), "const shared = importModule('./shared.js'); module.exports = shared;");
  await symlink(path.join(repo, 'outer.js'), path.join(agentModules, 'outer.js'));
  await symlink(path.join(repo, 'sub', 'inner.js'), path.join(agentModules, 'inner.js'));

  const registry = (): ModuleRegistry => {
    const created = new ModuleRegistry({ workspaceRoot: root, cwd: root, agentDir: agentModules });
    created.registerDirectory(agentModules, 'agent');
    return created;
  };

  const outerOnly = registry().prepare('outer');
  assert.deepEqual(
    outerOnly.modules.map((module) => module.descriptor.id).sort(),
    ['@agent-external/outer/file.js', '@agent-external/outer/sub/shared.js', 'outer'],
  );

  const escape = {
    code: 'module_path_escape' as const,
    moduleId: '../file.js',
    root: outside,
  };
  assertLoadError(() => registry().prepare('inner'), escape);
  assertLoadError(() => registry().prepareMany(['outer', 'inner']), escape);
  assertLoadError(() => registry().prepareMany(['inner', 'outer']), escape);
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

test('module descriptions are read lazily and cached after registration', async (t) => {
  const root = await tempDir(t);
  const packageDir = path.join(root, 'package');
  await mkdir(packageDir);
  const filePath = path.join(packageDir, 'lazy.js');
  await writeFile(filePath, '/** First summary. */\nmodule.exports = {};');
  const registry = new ModuleRegistry({ packageDir });
  registry.registerDirectory(packageDir, 'package');
  const descriptor = registry.list()[0]!;
  assert.equal(descriptor.id, 'lazy');

  await writeFile(filePath, '/** Second summary. */\nmodule.exports = {};');
  assert.equal(descriptor.description, 'Second summary.', 'description is read on first access, not during registration');

  await writeFile(filePath, '/** Third summary. */\nmodule.exports = {};');
  assert.equal(descriptor.description, 'Second summary.', 'description is cached per registration');
});

test('module requirements parse leading JSDoc with BOM, shebang, escaped components, and exact locations', async (t) => {
  const root = await tempDir(t);
  const entry = path.join(root, 'requires.js');
  await writeFile(entry, [
    '\uFEFF#!/usr/bin/env node',
    '/**',
    ' * Collect issues.',
    ' * @requires tool://read',
    ' * @requires mcp://github',
    ' * @requires mcp://git%68ub/search%5Fissues',
    ' * @requires mcp://github/raw%2Fname',
    ' */',
    'module.exports = {};',
  ].join('\n'));
  const single = path.join(root, 'single.js');
  await writeFile(single, '/** @requires tool://read */\nmodule.exports = {};');
  const late = path.join(root, 'late.js');
  await writeFile(late, "const value = 1;\n/** @requires tool://read */\nmodule.exports = { value };\n");
  const registry = new ModuleRegistry({ workspaceRoot: root, cwd: root });

  assert.deepEqual(registry.prepare('./requires.js').requirements, [
    {
      location: 'harness-module:./requires.js:4:4',
      ref: 'tool://read',
      kind: 'tool',
      name: 'read',
    },
    {
      location: 'harness-module:./requires.js:5:4',
      ref: 'mcp://github',
      kind: 'mcp',
      server: 'github',
    },
    {
      location: 'harness-module:./requires.js:6:4',
      ref: 'mcp://git%68ub/search%5Fissues',
      kind: 'mcp',
      server: 'github',
      member: 'search_issues',
    },
    {
      location: 'harness-module:./requires.js:7:4',
      ref: 'mcp://github/raw%2Fname',
      kind: 'mcp',
      server: 'github',
      member: 'raw/name',
    },
  ]);
  assert.deepEqual(registry.prepare('./single.js').requirements, [
    { location: 'harness-module:./single.js:1:5', ref: 'tool://read', kind: 'tool', name: 'read' },
  ]);
  assert.deepEqual(registry.prepare('./late.js').requirements, []);
  await writeFile(late, '#!/usr/bin/env node /** @requires tool://ignored */\rimportModule("./single.js");');
  const withShebang = registry.prepare('./late.js');
  assert.deepEqual(withShebang.requirements.map(({ ref }) => ref), ['tool://read'],
    'a shebang cannot declare dependencies or hide imports on the next line');
  assert.equal(extractModuleDescription(entry), 'Collect issues.');
});

test('module requirements reject malformed, unknown, and unsafe declarations during preparation', async (t) => {
  const root = await tempDir(t);
  const registry = new ModuleRegistry({ workspaceRoot: root, cwd: root });
  const cases: readonly (readonly [string, string, RegExp])[] = [
    ['unknown-scheme.js', 'namespace://subagent', /unknown scheme/],
    ['missing-scheme.js', 'read', /must use tool:\/\/ or mcp:\/\//],
    ['empty-target.js', '', /needs one target/],
    ['multiple-targets.js', 'tool://read mcp://github', /exactly one target per line/],
    ['invalid-encoding.js', 'tool://%ZZ', /invalid percent encoding/],
    ['raw-control.js', 'tool://a\u0007b', /contains control characters/],
    ['encoded-control.js', 'tool://a%00b', /contains control characters/],
    ['tool-whitespace.js', 'tool://a%20b', /tool name contains whitespace/],
    ['tool-brackets.js', 'tool://read[lazy]', /tool name contains selection brackets/],
    ['tool-leading-dash.js', 'tool://-read', /tool name starts with '-'/],
    ['tool-wildcard.js', 'tool://read*', /tool name contains a wildcard prefix/],
    ['tool-scheme-prefix.js', 'tool://mcp%3A%2F%2Fgithub', /tool name contains a scheme prefix/],
    ['tool-encoded-slash.js', 'tool://a%2Fb', /tool name contains '\/'/],
    ['tool-literal-slash.js', 'tool://a/b', /tool name contains '\/'/],
    ['mcp-empty-server.js', 'mcp://', /empty MCP server/],
    ['mcp-empty-member.js', 'mcp://github/', /empty MCP member/],
    ['mcp-extra-slash.js', 'mcp://github/a/b', /extra path separators/],
    ['mcp-server-slash.js', 'mcp://git%2Fhub', /MCP server contains '\/'/],
    ['mcp-member-control.js', 'mcp://github/a%0Ab', /MCP member contains control characters/],
    ['mcp-member-bracket.js', 'mcp://github/a[b]', /MCP member contains selection brackets/],
    ['mcp-member-dash.js', 'mcp://github/-x', /MCP member starts with '-'/],
  ];
  for (const [name, value, message] of cases) {
    await writeFile(path.join(root, name), `/**\n * @requires ${value}\n */\nmodule.exports = {};\n`);
    assertLoadError(() => registry.prepare(`./${name}`), {
      code: 'module_source_invalid',
      moduleId: `./${name}`,
      message,
      root,
    });
  }
  const bomInvalid = path.join(root, 'bom-invalid.js');
  await writeFile(bomInvalid, '\uFEFF#!/usr/bin/env node\r\n/**\r\n * @requires nope\r\n */\r\nmodule.exports = {};\r\n');
  assertLoadError(() => registry.prepare('./bom-invalid.js'), {
    code: 'module_source_invalid',
    moduleId: './bom-invalid.js',
    message: /Module \.\/bom-invalid\.js:3:4 @requires must use tool:\/\/ or mcp:\/\//,
    root,
  });
});

test('module plan requirements deduplicate by decoded identity in graph order and keep the first site', async (t) => {
  const root = await tempDir(t);
  await writeFile(path.join(root, 'dep.js'), [
    '/**',
    ' * @requires mcp://github',
    ' * @requires mcp://github/raw%2Fname',
    ' * @requires tool://write',
    ' */',
    'module.exports = {};',
  ].join('\n'));
  await writeFile(path.join(root, 'main.js'), [
    '/**',
    ' * Entry.',
    ' * @requires tool://read',
    ' * @requires mcp://github',
    ' * @requires tool://%72ead',
    ' */',
    "importModule('./dep.js');",
    "importModule('./dep.js');",
    'module.exports = {};',
  ].join('\n'));
  const registry = new ModuleRegistry({ workspaceRoot: root, cwd: root });
  assert.deepEqual(registry.prepare('./main.js').requirements, [
    { location: 'harness-module:./main.js:3:4', ref: 'tool://read', kind: 'tool', name: 'read' },
    { location: 'harness-module:./main.js:4:4', ref: 'mcp://github', kind: 'mcp', server: 'github' },
    { location: 'harness-module:./dep.js:3:4', ref: 'mcp://github/raw%2Fname', kind: 'mcp', server: 'github', member: 'raw/name' },
    { location: 'harness-module:./dep.js:4:4', ref: 'tool://write', kind: 'tool', name: 'write' },
  ]);
});

test('module plan bounds distinct requirements to 256 across the graph', async (t) => {
  const root = await tempDir(t);
  const registry = new ModuleRegistry({ workspaceRoot: root, cwd: root });
  const lines = (prefix: string, count: number): string[] =>
    Array.from({ length: count }, (_, index) => ` * @requires tool://${prefix}${index}`);
  await writeFile(path.join(root, 'ok.js'), `/**\n${lines('t', 256).join('\n')}\n */\nmodule.exports = {};\n`);
  assert.equal(registry.prepare('./ok.js').requirements.length, 256);

  await writeFile(path.join(root, 'duplicate.js'), [
    '/**',
    ...lines('d', 256),
    ' * @requires tool://d0',
    ' */',
    'module.exports = {};',
  ].join('\n'));
  assert.equal(registry.prepare('./duplicate.js').requirements.length, 256);

  await writeFile(path.join(root, 'overflow.js'), `/**\n${lines('o', 257).join('\n')}\n */\nmodule.exports = {};\n`);
  assertLoadError(() => registry.prepare('./overflow.js'), {
    code: 'module_source_invalid',
    message: /256 requirements/,
    root,
  });

  await writeFile(path.join(root, 'base.js'), `/**\n${lines('base-', 200).join('\n')}\n */\nmodule.exports = {};\n`);
  await writeFile(path.join(root, 'combined.js'), [
    '/**',
    ...lines('combined-', 57),
    ' */',
    "importModule('./base.js');",
    'module.exports = {};',
  ].join('\n'));
  assertLoadError(() => registry.prepare('./combined.js'), {
    code: 'module_source_invalid',
    message: /256 requirements/,
    root,
  });
});

test('module discovery and descriptions do not parse @requires; preparation reports them', async (t) => {
  const root = await tempDir(t);
  const packageDir = path.join(root, 'package');
  await mkdir(packageDir);
  await writeFile(path.join(packageDir, 'doc.js'), [
    '/**',
    ' * Summarize docs.',
    ' * @requires tool://read',
    ' * @requires bogus',
    ' */',
    'module.exports = {};',
  ].join('\n'));
  await writeFile(path.join(packageDir, 'only.js'), '/**\n * @requires tool://read\n */\nmodule.exports = {};\n');
  assert.equal(extractModuleDescription(path.join(packageDir, 'doc.js')), 'Summarize docs.');
  assert.equal(extractModuleDescription(path.join(packageDir, 'only.js')), undefined);
  const registry = new ModuleRegistry({ packageDir });
  const discovered = registry.registerDirectory(packageDir, 'package');
  assert.deepEqual(discovered.map((module) => module.id), ['doc', 'only']);
  assert.equal(discovered[0]?.description, 'Summarize docs.');
  assertLoadError(() => registry.prepare('doc'), {
    code: 'module_source_invalid',
    moduleId: 'doc',
    message: /Module doc:4:4 @requires must use tool:\/\/ or mcp:\/\//,
    root,
  });
  assert.deepEqual(registry.prepare('only').requirements.map((requirement) => requirement.ref), ['tool://read']);
});
