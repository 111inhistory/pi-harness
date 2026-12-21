import { closeSync, lstatSync, openSync, readdirSync, readFileSync, readSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';

export const MODULE_LIMITS = {
  maxBytesPerModule: 256 * 1024,
  maxModulesPerPlan: 64,
  maxDependencyDepth: 16,
} as const;

const MAX_DESCRIPTION_READ_BYTES = 4096;
const MAX_DESCRIPTION_CHARS = 400;

export type ModuleSourceKind = 'package' | 'agent' | 'workspace';

export interface ModuleDescriptor {
  readonly id: string;
  readonly kind: ModuleSourceKind;
  readonly filePath: string;
  readonly description?: string;
}

export interface ModuleRegistryOptions {
  /** Existing Harness workspace root; workspace modules cannot escape it. */
  readonly workspaceRoot?: string;
  /** Current session cwd, used as the root for the first relative import. */
  readonly cwd?: string;
  /** Trusted user module directory. Symlinked module repositories are allowed. */
  readonly agentDir?: string;
  /** Optional package-provided module directory. */
  readonly packageDir?: string;
}

export interface PreparedImport {
  readonly specifier: string;
  readonly descriptor: ModuleDescriptor;
}

export interface PreparedModule {
  readonly descriptor: ModuleDescriptor;
  readonly source: string;
  readonly factorySource: string;
  readonly imports: readonly PreparedImport[];
}

export interface ModulePlan {
  readonly entry: PreparedModule;
  readonly modules: readonly PreparedModule[];
  /** The original top-level specifiers mapped to their canonical module IDs. */
  readonly entries: readonly PreparedImport[];
}

export class ModuleLoadError extends Error {
  readonly code:
    | 'module_name_conflict'
    | 'module_not_found'
    | 'module_path_invalid'
    | 'module_path_escape'
    | 'module_not_file'
    | 'module_source_invalid'
    | 'module_cycle';
  readonly moduleId: string | undefined;
  readonly filePath: string | undefined;

  constructor(code: ModuleLoadError['code'], message: string, details: { moduleId?: string; filePath?: string } = {}) {
    super(message);
    this.name = 'ModuleLoadError';
    this.code = code;
    this.moduleId = details.moduleId;
    this.filePath = details.filePath;
  }
}

type RegisteredModule = ModuleDescriptor & { readonly canonicalPath: string };

function isWithin(filePath: string, root: string): boolean {
  const relative = path.relative(root, filePath);
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
}

function canonicalExisting(filePath: string): string {
  try {
    return realpathSync(filePath);
  } catch {
    return path.resolve(filePath);
  }
}

function hasAllowedExtension(filePath: string): boolean {
  return path.extname(filePath) === '.js' || path.extname(filePath) === '.mjs';
}

function readModuleHead(filePath: string): string | undefined {
  let fd: number | undefined;
  try {
    fd = openSync(filePath, 'r');
    const buffer = Buffer.allocUnsafe(MAX_DESCRIPTION_READ_BYTES);
    const bytesRead = readSync(fd, buffer, 0, MAX_DESCRIPTION_READ_BYTES, 0);
    return buffer.subarray(0, bytesRead).toString('utf8');
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* ignore close error */ }
    }
  }
}

/**
 * Extract a concise summary from a leading `/** ... *\/` JSDoc header in a
 * module file. Reads at most 4096 bytes and never returns full module source.
 */
export function extractModuleDescription(filePath: string): string | undefined {
  const head = readModuleHead(filePath);
  if (head === undefined) return undefined;
  let text = head.replace(/^\uFEFF/, '');
  if (text.startsWith('#!')) {
    const newline = text.indexOf('\n');
    text = newline < 0 ? '' : text.slice(newline + 1);
  }
  text = text.trimStart();
  if (!text.startsWith('/**') || text.startsWith('/**/')) return undefined;
  const end = text.indexOf('*/', 3);
  if (end < 0) return undefined;
  const cleaned = text
    .slice(3, end)
    .split(/\r?\n/)
    .map((line) => line.replace(/^\s*\* ?/, ''))
    .join('\n')
    .replace(/\u001b\[[0-9;]*[a-zA-Z]/g, '')
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (cleaned === '') return undefined;
  return cleaned.length <= MAX_DESCRIPTION_CHARS
    ? cleaned
    : `${cleaned.slice(0, MAX_DESCRIPTION_CHARS - 1).trimEnd()}…`;
}

/** Finds only literal importModule calls; dynamic module IDs are rejected. */
export function staticModuleSpecifiers(source: string, filePath = '<script>'): readonly string[] {
  const identifierPart = (value: string): boolean => /[A-Za-z0-9_$]/.test(value);
  const imports: string[] = [];
  const skipQuoted = (text: string, start: number, quote: string): number => {
    let index = start + 1;
    while (index < text.length) {
      if (text[index] === '\\') { index += 2; continue; }
      if (text[index] === quote) return index + 1;
      index++;
    }
    return text.length;
  };
  const skipRegex = (text: string, start: number): number => {
    let index = start + 1;
    let inClass = false;
    while (index < text.length) {
      if (text[index] === '\\') { index += 2; continue; }
      if (text[index] === '[') inClass = true;
      else if (text[index] === ']') inClass = false;
      else if (text[index] === '/' && !inClass) {
        index++;
        while (/[A-Za-z]/.test(text[index] ?? '')) index++;
        return index;
      }
      index++;
    }
    return text.length;
  };
  const matchingBrace = (text: string, start: number): number => {
    let depth = 1;
    let index = start + 1;
    while (index < text.length && depth > 0) {
      const character = text[index]!;
      if (character === '\'' || character === '"' || character === '`') { index = skipQuoted(text, index, character); continue; }
      if (text.startsWith('//', index)) { const end = text.indexOf('\n', index + 2); index = end < 0 ? text.length : end + 1; continue; }
      if (text.startsWith('/*', index)) { const end = text.indexOf('*/', index + 2); index = end < 0 ? text.length : end + 2; continue; }
      if (character === '{') depth++;
      else if (character === '}') depth--;
      index++;
    }
    return index - 1;
  };
  const scan = (text: string): void => {
    let index = 0;
    while (index < text.length) {
      if (text.startsWith('//', index)) { const end = text.indexOf('\n', index + 2); index = end < 0 ? text.length : end + 1; continue; }
      if (text.startsWith('/*', index)) { const end = text.indexOf('*/', index + 2); index = end < 0 ? text.length : end + 2; continue; }
      const character = text[index]!;
      if (character === '\'' || character === '"') { index = skipQuoted(text, index, character); continue; }
      if (character === '`') {
        let cursor = index + 1;
        while (cursor < text.length) {
          if (text[cursor] === '\\') { cursor += 2; continue; }
          if (text[cursor] === '`') { cursor++; break; }
          if (text[cursor] === '$' && text[cursor + 1] === '{') {
            const end = matchingBrace(text, cursor + 1);
            scan(text.slice(cursor + 2, end));
            cursor = end + 1;
            continue;
          }
          cursor++;
        }
        index = cursor;
        continue;
      }
      if (character === '/' && text[index + 1] !== '/' && text[index + 1] !== '*') {
        let previous = index - 1;
        while (previous >= 0 && /\s/.test(text[previous]!)) previous--;
        let previousWord = '';
        if (previous >= 0 && /[A-Za-z_$]/.test(text[previous]!)) {
          let wordStart = previous;
          while (wordStart > 0 && /[A-Za-z0-9_$]/.test(text[wordStart - 1]!)) wordStart--;
          previousWord = text.slice(wordStart, previous + 1);
        }
        if (previous < 0 || '=([{,:;!&|?'.includes(text[previous]!)
          || ['return', 'throw', 'case', 'delete', 'void', 'typeof', 'instanceof', 'in', 'of', 'yield', 'await', 'else', 'do', 'new'].includes(previousWord)) {
          index = skipRegex(text, index);
          continue;
        }
      }
      if (!text.startsWith('importModule', index)
        || (index > 0 && (identifierPart(text[index - 1]!) || text[index - 1] === '.'))
        || (index + 12 < text.length && identifierPart(text[index + 12]!))) {
        index++;
        continue;
      }
      let cursor = index + 12;
      while (/\s/.test(text[cursor] ?? '')) cursor++;
      if (text[cursor] !== '(') {
        // Object/class method declarations use `importModule(x) { ... }` and
        // are not calls to the host loader.
        if (text[cursor] === undefined || text[cursor] === '{') { index += 12; continue; }
        index += 12;
        continue;
      }
      const open = cursor++;
      while (/\s/.test(text[cursor] ?? '')) cursor++;
      const quote = text[cursor];
      if (quote !== '\'' && quote !== '"') {
        const close = text.indexOf(')', open + 1);
        const after = close < 0 ? '' : text.slice(close + 1).match(/^\s*\{/)?.[0];
        if (after !== undefined) { index = close + 1; continue; }
        throw new ModuleLoadError('module_source_invalid', `Module ${filePath} must use a static string literal with importModule().`, { filePath });
      }
      const valueStart = ++cursor;
      while (cursor < text.length && text[cursor] !== quote) {
        if (text[cursor] === '\\' || text[cursor] === '\n' || text[cursor] === '\r') throw new ModuleLoadError('module_source_invalid', `Module ${filePath} must use a plain static string literal with importModule().`, { filePath });
        cursor++;
      }
      if (cursor >= text.length) throw new ModuleLoadError('module_source_invalid', `Module ${filePath} has an unterminated importModule() string.`, { filePath });
      imports.push(text.slice(valueStart, cursor));
      cursor++;
      while (/\s/.test(text[cursor] ?? '')) cursor++;
      if (text[cursor] !== ')') throw new ModuleLoadError('module_source_invalid', `Module ${filePath} must use one static string argument with importModule().`, { filePath });
      index = cursor + 1;
    }
  };
  scan(source);
  return imports;
}

/**
 * Resolves trusted workflow modules and prepares their source for a QuickJS
 * module factory. Execution stays with the Codemode sandbox; this class only
 * owns source identity, path boundaries, collision checks, and per-plan cache.
 */
export class ModuleRegistry {
  readonly #workspaceRoot: string | undefined;
  readonly #cwd: string | undefined;
  readonly #agentDir: string | undefined;
  readonly #packageDir: string | undefined;
  readonly #modules = new Map<string, RegisteredModule>();
  readonly #modulesByPath = new Map<string, RegisteredModule>();
  readonly #visible = new Set<string>();

  constructor(options: ModuleRegistryOptions) {
    this.#workspaceRoot = options.workspaceRoot === undefined ? undefined : canonicalExisting(options.workspaceRoot);
    this.#cwd = options.cwd === undefined ? undefined : canonicalExisting(options.cwd);
    this.#agentDir = options.agentDir === undefined ? undefined : canonicalExisting(options.agentDir);
    this.#packageDir = options.packageDir === undefined ? undefined : canonicalExisting(options.packageDir);
    if (this.#workspaceRoot !== undefined && this.#cwd !== undefined && !isWithin(this.#cwd, this.#workspaceRoot)) {
      throw new ModuleLoadError('module_path_escape', `Session cwd escapes the workspace root: ${this.#cwd}`, { filePath: this.#cwd });
    }
  }

  list(): readonly ModuleDescriptor[] {
    return [...this.#visible].map((id) => this.publicDescriptor(this.#modules.get(id)!));
  }

  registerDirectory(
    directory: string,
    kind: Exclude<ModuleSourceKind, 'workspace'>,
    blockedNames: ReadonlySet<string> = new Set(),
    options: { readonly onConflict?: 'throw' | 'skip' } = {},
  ): readonly ModuleDescriptor[] {
    let entries;
    try { entries = readdirSync(directory, { withFileTypes: true }); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
    const onConflict = options.onConflict ?? 'throw';
    const modules: ModuleDescriptor[] = [];
    for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
      if (!entry.isFile() && !entry.isSymbolicLink()) continue;
      if (!hasAllowedExtension(entry.name)) continue;
      const name = path.basename(entry.name, path.extname(entry.name));
      if (blockedNames.has(name) || (onConflict === 'skip' && blockedNames.has(name.toLowerCase()))) {
        if (this.#modules.has(name)) {
          if (onConflict === 'skip') continue;
          const existing = this.#modules.get(name)!;
          throw new ModuleLoadError('module_name_conflict',
            `Module name ${name} is already registered for ${existing.filePath}; cannot register ${path.join(directory, entry.name)}.`,
            { moduleId: name, filePath: path.join(directory, entry.name) });
        }
        continue;
      }
      if (this.#modules.has(name)) continue;
      try {
        modules.push(this.register(name, path.join(directory, entry.name), kind, true));
      } catch (error) {
        if (error instanceof ModuleLoadError && error.code === 'module_name_conflict') {
          if (onConflict === 'skip') continue;
          throw error;
        }
        if (!(error instanceof ModuleLoadError)) throw error;
        // A single stale or invalid optional module must not disable the whole
        // Codemode surface. It remains absent until the next invocation scan.
      }
    }
    return modules;
  }

  register(name: string, filePath: string, kind: Exclude<ModuleSourceKind, 'workspace'>, visible = true): ModuleDescriptor {
    this.validateName(name);
    const resolved = canonicalExisting(filePath);
    const root = this.rootFor(kind);
    if (root === undefined || !isWithin(resolved, root)) {
      throw new ModuleLoadError('module_path_escape', `Module ${name} is outside its ${kind} module root.`, { moduleId: name, filePath });
    }
    return this.registerResolved(name, kind, resolved, visible);
  }

  resolve(specifier: string, importer?: ModuleDescriptor): ModuleDescriptor {
    if (!specifier || specifier.includes('\0')) {
      throw new ModuleLoadError('module_path_invalid', 'Module specifier must be a non-empty string.', { moduleId: specifier });
    }
    if (path.isAbsolute(specifier)) {
      throw new ModuleLoadError('module_path_invalid', `Module path must not be absolute: ${specifier}`, { moduleId: specifier });
    }
    if (!specifier.startsWith('.')) {
      const module = this.#modules.get(specifier);
      if (module === undefined) throw new ModuleLoadError('module_not_found', `Unknown module: ${specifier}`, { moduleId: specifier });
      return this.publicDescriptor(module);
    }
    const kind = importer?.kind ?? 'workspace';
    const base = importer === undefined ? this.#cwd : path.dirname(importer.filePath);
    if (base === undefined) {
      throw new ModuleLoadError('module_path_escape', `Relative module imports require a session cwd: ${specifier}`, { moduleId: specifier });
    }
    const lexical = path.resolve(base, specifier);
    const root = this.rootFor(kind);
    if (root === undefined || !isWithin(lexical, root)) {
      throw new ModuleLoadError('module_path_escape', `Module path escapes its ${kind} root: ${specifier}`, { moduleId: specifier, filePath: lexical });
    }
    if (kind === 'workspace' && this.#workspaceRoot !== undefined) this.rejectWorkspaceSymlink(lexical, specifier);
    const resolved = canonicalExisting(lexical);
    if (!isWithin(resolved, root)) {
      throw new ModuleLoadError('module_path_escape', `Module path resolves outside its ${kind} root: ${specifier}`, { moduleId: specifier, filePath: resolved });
    }
    if (!hasAllowedExtension(resolved)) {
      throw new ModuleLoadError('module_path_invalid', `Module must use .js or .mjs: ${specifier}`, { moduleId: specifier, filePath: resolved });
    }
    this.validateRegularFile(resolved, specifier);
    // Workspace IDs are rooted at the workspace, while import specifiers stay
    // relative to their importer. This keeps same-named files in sibling
    // directories distinct without exposing host absolute paths to QuickJS.
    const relativeRoot = kind === 'workspace' ? this.#workspaceRoot : root;
    if (relativeRoot === undefined) {
      throw new ModuleLoadError('module_path_escape', `Workspace module imports require a workspace root: ${specifier}`, { moduleId: specifier, filePath: resolved });
    }
    const relativeName = path.relative(relativeRoot, resolved).replaceAll(path.sep, '/');
    const name = kind === 'workspace' ? `./${relativeName}` : `@${kind}/${relativeName}`;
    const existing = this.#modulesByPath.get(resolved);
    if (existing !== undefined) return this.publicDescriptor(existing);
    return this.registerResolved(name, kind, resolved, false);
  }

  prepare(specifier: string): ModulePlan {
    return this.prepareMany([specifier]);
  }

  prepareMany(specifiers: readonly string[]): ModulePlan {
    if (specifiers.length === 0) throw new ModuleLoadError('module_source_invalid', 'At least one module specifier is required.');
    const prepared = new Map<string, PreparedModule>();
    const visiting = new Set<string>();
    const visit = (descriptor: ModuleDescriptor, depth: number): PreparedModule => {
      if (depth > MODULE_LIMITS.maxDependencyDepth) {
        throw new ModuleLoadError('module_source_invalid', `Module dependency depth exceeds ${MODULE_LIMITS.maxDependencyDepth}.`, { moduleId: descriptor.id, filePath: descriptor.filePath });
      }
      const key = descriptor.filePath;
      const existing = prepared.get(key);
      if (existing !== undefined) return existing;
      if (prepared.size >= MODULE_LIMITS.maxModulesPerPlan) {
        throw new ModuleLoadError('module_source_invalid', `Module plan exceeds ${MODULE_LIMITS.maxModulesPerPlan} modules.`, { moduleId: descriptor.id, filePath: descriptor.filePath });
      }
      if (visiting.has(key)) throw new ModuleLoadError('module_cycle', `Circular module import involving ${descriptor.id}.`, { moduleId: descriptor.id, filePath: descriptor.filePath });
      visiting.add(key);
      const source = this.readSource(descriptor);
      const imports = staticModuleSpecifiers(source, descriptor.filePath).map((specifier): PreparedImport => ({
        specifier,
        descriptor: this.resolve(specifier, descriptor),
      }));
      for (const dependency of imports) visit(dependency.descriptor, depth + 1);
      const result: PreparedModule = { descriptor, source, factorySource: this.factorySource(descriptor, source), imports };
      visiting.delete(key);
      prepared.set(key, result);
      return result;
    };
    const entries = specifiers.map((specifier): PreparedImport => ({ specifier, descriptor: visit(this.resolve(specifier), 0).descriptor }));
    return { entry: prepared.get(entries[0]!.descriptor.filePath)!, modules: [...prepared.values()], entries };
  }

  private rootFor(kind: ModuleSourceKind): string | undefined {
    if (kind === 'workspace') return this.#workspaceRoot;
    return kind === 'agent' ? this.#agentDir : this.#packageDir;
  }

  private registerResolved(name: string, kind: ModuleSourceKind, resolved: string, visible: boolean): ModuleDescriptor {
    this.validateRegularFile(resolved, name);
    const existing = this.#modules.get(name);
    if (existing !== undefined && existing.canonicalPath !== resolved) {
      throw new ModuleLoadError('module_name_conflict', `Module name ${name} is already registered for ${existing.filePath}.`, { moduleId: name, filePath: resolved });
    }
    if (existing !== undefined) return this.publicDescriptor(existing);
    const byPath = this.#modulesByPath.get(resolved);
    if (byPath !== undefined) return this.publicDescriptor(byPath);
    const description = kind === 'workspace' ? undefined : extractModuleDescription(resolved);
    const descriptor: RegisteredModule = {
      id: name,
      kind,
      filePath: resolved,
      canonicalPath: resolved,
      ...(description === undefined ? {} : { description }),
    };
    this.#modules.set(name, descriptor);
    this.#modulesByPath.set(resolved, descriptor);
    if (visible) this.#visible.add(name);
    return this.publicDescriptor(descriptor);
  }

  private readSource(descriptor: ModuleDescriptor): string {
    try {
      if (statSync(descriptor.filePath).size > MODULE_LIMITS.maxBytesPerModule) {
        throw new ModuleLoadError('module_source_invalid', `Module exceeds ${MODULE_LIMITS.maxBytesPerModule} bytes.`, { moduleId: descriptor.id, filePath: descriptor.filePath });
      }
      const source = readFileSync(descriptor.filePath, 'utf8');
      if (Buffer.byteLength(source, 'utf8') > MODULE_LIMITS.maxBytesPerModule) {
        throw new ModuleLoadError('module_source_invalid', `Module exceeds ${MODULE_LIMITS.maxBytesPerModule} bytes.`, { moduleId: descriptor.id, filePath: descriptor.filePath });
      }
      return source;
    }
    catch (error) {
      if (error instanceof ModuleLoadError) throw error;
      const message = error instanceof Error ? error.message : String(error);
      throw new ModuleLoadError('module_not_found', `Cannot read module ${descriptor.id}: ${message}`, { moduleId: descriptor.id, filePath: descriptor.filePath });
    }
  }

  private factorySource(descriptor: ModuleDescriptor, source: string): string {
    // QuickJS does not honor eval's sourceURL comment. Rewrite its generated
    // <input> frame at the module boundary so callers still get a stable
    // virtual module ID and the original source line, without exposing a host
    // filesystem path.
    const moduleId = JSON.stringify(`harness-module:${descriptor.id}`);
    return `(function(module,exports,importModule){\ntry {\n${source}\n} catch (error) {\n` +
      `if (error && typeof error.stack === 'string') error.stack = error.stack.replace(/<input>:(\\d+)(?::(\\d+))?/g, function(_, line, column) { return ${moduleId} + ':' + Math.max(1, Number(line) - 2) + (column === undefined ? '' : ':' + column); });\n` +
      `throw error;\n}\n})\n`;
  }

  private validateRegularFile(filePath: string, specifier: string): void {
    if (!hasAllowedExtension(filePath)) throw new ModuleLoadError('module_path_invalid', `Module must use .js or .mjs: ${specifier}`, { filePath });
    let stat;
    try { stat = lstatSync(filePath); } catch { throw new ModuleLoadError('module_not_found', `Module does not exist: ${specifier}`, { filePath }); }
    if (!stat.isFile()) throw new ModuleLoadError('module_not_file', `Module is not a regular file: ${specifier}`, { filePath });
  }

  private rejectWorkspaceSymlink(filePath: string, specifier: string): void {
    const workspaceRoot = this.#workspaceRoot;
    if (workspaceRoot === undefined) return;
    let current = workspaceRoot;
    const relative = path.relative(workspaceRoot, filePath);
    for (const segment of relative.split(path.sep).filter(Boolean)) {
      current = path.join(current, segment);
      try {
        if (lstatSync(current).isSymbolicLink()) throw new ModuleLoadError('module_path_escape', `Workspace module path contains a symlink: ${specifier}`, { moduleId: specifier, filePath });
      } catch (error) {
        if (error instanceof ModuleLoadError) throw error;
      }
    }
  }

  private validateName(name: string): void {
    if (!name || name.startsWith('.') || name.includes('/') || name.includes('\\') || name.includes('\0')) throw new ModuleLoadError('module_path_invalid', `Invalid module name: ${name}`, { moduleId: name });
  }

  private publicDescriptor(module: RegisteredModule): ModuleDescriptor {
    return {
      id: module.id,
      kind: module.kind,
      filePath: module.filePath,
      ...(module.description === undefined ? {} : { description: module.description }),
    };
  }
}
