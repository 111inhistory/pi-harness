import { closeSync, lstatSync, openSync, readdirSync, readFileSync, readSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';

export const MODULE_LIMITS = {
  maxBytesPerModule: 256 * 1024,
  maxModulesPerPlan: 64,
  maxDependencyDepth: 16,
  maxRequirementsPerPlan: 256,
} as const;

const MAX_DESCRIPTION_READ_BYTES = 4096;
const MAX_DESCRIPTION_CHARS = 400;
const REQUIRES = /^\s*(?:\*\s*)?@requires(?![A-Za-z0-9_-])/;
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f-\u009f]/;

export type ModuleSourceKind = 'package' | 'agent' | 'workspace';

export interface ModuleDescriptor {
  readonly id: string;
  readonly kind: ModuleSourceKind;
  readonly filePath: string;
  readonly origin: ModuleOrigin;
  readonly description?: string | undefined;
}

export type ModuleRequirement = { readonly location: string; readonly ref: string } & (
  | { readonly kind: 'tool'; readonly name: string }
  | { readonly kind: 'mcp'; readonly server: string; readonly member?: string }
);

interface ModuleOrigin {
  readonly root: string;
  readonly idPrefix: string;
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
  readonly imports: readonly PreparedImport[];
}

export interface ModulePlan {
  readonly entry: PreparedModule;
  readonly modules: readonly PreparedModule[];
  /** The original top-level specifiers mapped to their canonical module IDs. */
  readonly entries: readonly PreparedImport[];
  /** Deduplicated `@requires` declarations in graph discovery order. */
  readonly requirements: readonly ModuleRequirement[];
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

  constructor(code: ModuleLoadError['code'], message: string, details: { moduleId?: string } = {}) {
    super(message);
    this.name = 'ModuleLoadError';
    this.code = code;
    this.moduleId = details.moduleId;
  }
}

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

function errorCodeSuffix(error: unknown): string {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return typeof code === 'string' && code.length > 0 ? ` (${code})` : '';
}

function sourcePosition(source: string, offset: number): { readonly line: number; readonly column: number } {
  const limit = Math.min(offset, source.length);
  let line = 1;
  let lineStart = 0;
  for (let index = 0; index < limit; index += 1) {
    if (source[index] === '\r' || source[index] === '\n' || source[index] === '\u2028' || source[index] === '\u2029') {
      if (source[index] === '\r' && source[index + 1] === '\n') index++;
      line += 1;
      lineStart = index + 1;
    }
  }
  return { line, column: Math.max(1, limit - lineStart + 1) };
}

function leadingJsDoc(source: string) {
  const start = /^\uFEFF?(?:#!.*[\r\n\u2028\u2029])?\s*\/\*\*/.exec(source)?.[0].length;
  if (start === undefined) return undefined;
  const end = source.indexOf('*/', start - 1);
  if (end < start) return undefined;
  return { ...sourcePosition(source, start), lines: source.slice(start, end).split(/\r\n|[\n\r\u2028\u2029]/) };
}

function invalidComponent(value: string, label: string, allowSlash: boolean): string | undefined {
  if (!value) return `has an empty ${label}`;
  if (CONTROL_CHARACTERS.test(value)) return `${label} contains control characters`;
  if (/\s/.test(value)) return `${label} contains whitespace`;
  if (value.includes('[') || value.includes(']')) return `${label} contains selection brackets`;
  if (value.startsWith('-')) return `${label} starts with '-'`;
  if (value.includes('*')) return `${label} contains a wildcard prefix`;
  if (value.includes('://')) return `${label} contains a scheme prefix`;
  if (!allowSlash && value.includes('/')) return `${label} contains '/'`;
  return undefined;
}

/** Prefer the stable identity only when it round-trips through the header grammar. */
export function moduleRequirementRef(name: string, server?: string, member?: string): string {
  if (server && member && !invalidComponent(server, 'MCP server', false) && !invalidComponent(member, 'MCP member', true)) {
    return `mcp://${encodeURIComponent(server)}/${encodeURIComponent(member)}`;
  }
  return `tool://${encodeURIComponent(name)}`;
}

function parseRequirement(moduleId: string, line: number, column: number, ref: string): ModuleRequirement {
  const location = `harness-module:${moduleId}:${line}:${column}`;
  const fail = (reason: string): never => {
    throw new ModuleLoadError('module_source_invalid', `Module ${moduleId}:${line}:${column} @requires ${reason}.`, { moduleId });
  };
  if (!ref) return fail('needs one target');
  if (CONTROL_CHARACTERS.test(ref)) return fail('contains control characters');
  if (/\s/.test(ref)) return fail('must declare exactly one target per line');
  const scheme = /^(tool|mcp):\/\//i.exec(ref);
  if (!scheme) return fail(/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(ref) ? 'uses an unknown scheme' : 'must use tool:// or mcp://');

  const decode = (raw: string, label: string, allowSlash = false): string => {
    let value: string;
    try { value = decodeURIComponent(raw); }
    catch { return fail('has invalid percent encoding'); }
    const reason = invalidComponent(value, label, allowSlash);
    if (reason) fail(reason);
    return value;
  };

  const rest = ref.slice(scheme[0].length);
  if (scheme[1]!.toLowerCase() === 'tool') return { location, ref, kind: 'tool', name: decode(rest, 'tool name') };
  // Split before decoding: a slash in an original MCP member is written as %2F.
  const [rawServer, rawMember, extra] = rest.split('/', 3);
  if (extra !== undefined) return fail('has extra path separators in the MCP member');
  const server = decode(rawServer!, 'MCP server');
  return rawMember === undefined ? { location, ref, kind: 'mcp', server }
    : { location, ref, kind: 'mcp', server, member: decode(rawMember, 'MCP member', true) };
}

function collectRequirements(source: string, moduleId: string, requirements: Map<string, ModuleRequirement>): void {
  const header = leadingJsDoc(source);
  if (!header) return;
  for (const [index, line] of header.lines.entries()) {
    const tag = REQUIRES.exec(line)?.[0];
    if (!tag) continue;
    const column = (index === 0 ? header.column : 1) + tag.indexOf('@');
    const req = parseRequirement(moduleId, header.line + index, column, line.slice(tag.length).trim());
    const key = req.kind === 'tool' ? `tool\0${req.name}` : `mcp\0${req.server}\0${req.member ?? ''}`;
    if (requirements.has(key)) continue;
    if (requirements.size >= MODULE_LIMITS.maxRequirementsPerPlan) {
      throw new ModuleLoadError('module_source_invalid',
        `Module plan exceeds ${MODULE_LIMITS.maxRequirementsPerPlan} requirements: ${moduleId}.`, { moduleId });
    }
    requirements.set(key, req);
  }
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
  const header = leadingJsDoc(head);
  if (!header) return undefined;
  const cleaned = header.lines
    .filter((line) => !REQUIRES.test(line))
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
export function staticModuleSpecifiers(source: string, moduleId = '<script>'): readonly string[] {
  const identifierPart = (value: string): boolean => /[A-Za-z0-9_$]/.test(value);
  const imports: string[] = [];
  const fail = (message: string, offset: number): never => {
    const { line, column } = sourcePosition(source, offset);
    throw new ModuleLoadError('module_source_invalid', `Module ${moduleId}:${line}:${column} ${message}`, { moduleId });
  };
  const skipQuoted = (start: number, end: number, quote: string): number => {
    let index = start + 1;
    while (index < end) {
      if (source[index] === '\\') { index += 2; continue; }
      if (source[index] === quote) return index + 1;
      index++;
    }
    return end;
  };
  const skipRegex = (start: number, end: number): number => {
    let index = start + 1;
    let inClass = false;
    while (index < end) {
      if (source[index] === '\\') { index += 2; continue; }
      if (source[index] === '[') inClass = true;
      else if (source[index] === ']') inClass = false;
      else if (source[index] === '/' && !inClass) {
        index++;
        while (index < end && /[A-Za-z]/.test(source[index] ?? '')) index++;
        return index;
      }
      index++;
    }
    return end;
  };
  const matchingBrace = (start: number, end: number): number => {
    let depth = 1;
    let index = start + 1;
    while (index < end && depth > 0) {
      const character = source[index]!;
      if (character === '\'' || character === '"' || character === '`') { index = skipQuoted(index, end, character); continue; }
      if (source.startsWith('//', index)) {
        const lineEnd = source.indexOf('\n', index + 2);
        index = lineEnd < 0 || lineEnd >= end ? end : lineEnd + 1;
        continue;
      }
      if (source.startsWith('/*', index)) {
        const commentEnd = source.indexOf('*/', index + 2);
        index = commentEnd < 0 || commentEnd + 2 > end ? end : commentEnd + 2;
        continue;
      }
      if (character === '{') depth++;
      else if (character === '}') depth--;
      index++;
    }
    return index - 1;
  };
  const scan = (start: number, end: number): void => {
    let index = start;
    while (index < end) {
      if (source.startsWith('//', index)) {
        const lineEnd = source.indexOf('\n', index + 2);
        index = lineEnd < 0 || lineEnd >= end ? end : lineEnd + 1;
        continue;
      }
      if (source.startsWith('/*', index)) {
        const commentEnd = source.indexOf('*/', index + 2);
        index = commentEnd < 0 || commentEnd + 2 > end ? end : commentEnd + 2;
        continue;
      }
      const character = source[index]!;
      if (character === '\'' || character === '"') { index = skipQuoted(index, end, character); continue; }
      if (character === '`') {
        let cursor = index + 1;
        while (cursor < end) {
          if (source[cursor] === '\\') { cursor += 2; continue; }
          if (source[cursor] === '`') { cursor++; break; }
          if (source[cursor] === '$' && source[cursor + 1] === '{') {
            const close = matchingBrace(cursor + 1, end);
            scan(cursor + 2, close);
            cursor = close + 1;
            continue;
          }
          cursor++;
        }
        index = cursor;
        continue;
      }
      if (character === '/' && source[index + 1] !== '/' && source[index + 1] !== '*') {
        let previous = index - 1;
        while (previous >= start && /\s/.test(source[previous]!)) previous--;
        let previousWord = '';
        if (previous >= start && /[A-Za-z_$]/.test(source[previous]!)) {
          let wordStart = previous;
          while (wordStart > start && /[A-Za-z0-9_$]/.test(source[wordStart - 1]!)) wordStart--;
          previousWord = source.slice(wordStart, previous + 1);
        }
        if (previous < start || '=([{,:;!&|?'.includes(source[previous]!)
          || ['return', 'throw', 'case', 'delete', 'void', 'typeof', 'instanceof', 'in', 'of', 'yield', 'await', 'else', 'do', 'new'].includes(previousWord)) {
          index = skipRegex(index, end);
          continue;
        }
      }
      if (index + 12 > end || !source.startsWith('importModule', index)
        || (index > start && (identifierPart(source[index - 1]!) || source[index - 1] === '.'))
        || (index + 12 < end && identifierPart(source[index + 12]!))) {
        index++;
        continue;
      }
      let cursor = index + 12;
      while (cursor < end && /\s/.test(source[cursor] ?? '')) cursor++;
      if (cursor >= end || source[cursor] !== '(') {
        index += 12;
        continue;
      }
      const open = cursor++;
      while (cursor < end && /\s/.test(source[cursor] ?? '')) cursor++;
      const quote = source[cursor];
      if (quote !== '\'' && quote !== '"') {
        const close = source.indexOf(')', open + 1);
        // An object/class method `importModule(x) { ... }` is not a call.
        if (close >= 0 && close < end && /^\s*\{/.test(source.slice(close + 1, end))) {
          index = close + 1;
          continue;
        }
        fail('must use a static string literal with importModule().', index);
      }
      const valueStart = ++cursor;
      while (cursor < end && source[cursor] !== quote) {
        if (source[cursor] === '\\' || source[cursor] === '\n' || source[cursor] === '\r') fail('must use a plain static string literal with importModule().', index);
        cursor++;
      }
      if (cursor >= end) fail('has an unterminated importModule() string.', index);
      imports.push(source.slice(valueStart, cursor));
      cursor++;
      while (cursor < end && /\s/.test(source[cursor] ?? '')) cursor++;
      if (source[cursor] !== ')') fail('must use one static string argument with importModule().', index);
      index = cursor + 1;
    }
  };
  scan(0, source.length);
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
  readonly #modules = new Map<string, ModuleDescriptor>();
  // A real file reached through different dependency roots must not inherit
  // the wider one's permissions or reuse its prepared subtree.
  readonly #byRoot = new Map<string, { origin: ModuleOrigin; files: Map<string, ModuleDescriptor> }>();
  readonly #visible = new Set<string>();

  constructor(options: ModuleRegistryOptions) {
    this.#workspaceRoot = options.workspaceRoot === undefined ? undefined : canonicalExisting(options.workspaceRoot);
    this.#cwd = options.cwd === undefined ? undefined : canonicalExisting(options.cwd);
    this.#agentDir = options.agentDir === undefined ? undefined : canonicalExisting(options.agentDir);
    this.#packageDir = options.packageDir === undefined ? undefined : canonicalExisting(options.packageDir);
    if (this.#workspaceRoot !== undefined && this.#cwd !== undefined && !isWithin(this.#cwd, this.#workspaceRoot)) {
      throw new ModuleLoadError('module_path_escape', 'Session cwd escapes the workspace root.');
    }
  }

  list(): readonly ModuleDescriptor[] {
    return [...this.#visible].map((id) => this.#modules.get(id)!);
  }

  /**
   * Limit non-relative `importModule(id)` resolution to the descriptors
   * admitted by the host catalog. Relative paths still resolve as files.
   */
  restrictNamedModules(modules: readonly ModuleDescriptor[]): void {
    this.#visible.clear();
    for (const module of modules) this.#visible.add(module.id);
  }

  registerDirectory(
    directory: string,
    kind: Exclude<ModuleSourceKind, 'workspace'>,
  ): readonly ModuleDescriptor[] {
    let entries;
    try { entries = readdirSync(directory, { withFileTypes: true }); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw new ModuleLoadError('module_path_invalid', `Cannot read ${kind} module directory${errorCodeSuffix(error)}.`);
    }
    const modules: ModuleDescriptor[] = [];
    for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
      if (!entry.isFile() && !entry.isSymbolicLink()) continue;
      if (!hasAllowedExtension(entry.name)) continue;
      const name = path.basename(entry.name, path.extname(entry.name));
      if (this.#modules.has(name)) continue;
      try {
        modules.push(this.register(name, path.join(directory, entry.name), kind, true));
      } catch (error) {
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
    const root = kind === 'agent' ? this.#agentDir : this.#packageDir;
    if (root !== undefined && isWithin(resolved, root)) {
      return this.registerResolved(name, kind, resolved, visible, { root, idPrefix: `@${kind}/` });
    }
    // Only an explicit top-level agent link grants a new dependency root.
    // Relative imports inherit it and cannot create further roots.
    if (kind === 'agent' && root !== undefined && this.isTrustedAgentEntrySymlink(filePath, root)) {
      return this.registerResolved(name, kind, resolved, visible, {
        root: path.dirname(resolved),
        idPrefix: `@agent-external/${name}/`,
      });
    }
    throw new ModuleLoadError('module_path_escape', `Module ${name} is outside its ${kind} module root.`, { moduleId: name });
  }

  resolve(specifier: string, importer?: ModuleDescriptor): ModuleDescriptor {
    if (!specifier || specifier.includes('\0')) {
      throw new ModuleLoadError('module_path_invalid', 'Module specifier must be a non-empty string.');
    }
    if (path.isAbsolute(specifier)) {
      throw new ModuleLoadError('module_path_invalid', 'Module path must not be absolute.');
    }
    if (!specifier.startsWith('.')) {
      const module = this.#visible.has(specifier) ? this.#modules.get(specifier) : undefined;
      if (module === undefined) throw new ModuleLoadError('module_not_found', `Unknown module: ${specifier}`, { moduleId: specifier });
      return module;
    }
    const kind = importer?.kind ?? 'workspace';
    const origin = importer?.origin ?? (this.#workspaceRoot === undefined
      ? undefined : { root: this.#workspaceRoot, idPrefix: './' });
    const base = importer === undefined ? this.#cwd : path.dirname(importer.filePath);
    if (base === undefined) {
      throw new ModuleLoadError('module_path_escape', `Relative module imports require a session cwd: ${specifier}`, { moduleId: specifier });
    }
    const lexical = path.resolve(base, specifier);
    if (origin === undefined || !isWithin(lexical, origin.root)) {
      throw new ModuleLoadError('module_path_escape', `Module path escapes its ${kind} root: ${specifier}`, { moduleId: specifier });
    }
    if (kind === 'workspace' && this.#workspaceRoot !== undefined) this.rejectWorkspaceSymlink(lexical, specifier);
    const resolved = canonicalExisting(lexical);
    if (!isWithin(resolved, origin.root)) {
      throw new ModuleLoadError('module_path_escape', `Module path resolves outside its ${kind} root: ${specifier}`, { moduleId: specifier });
    }
    const relativeName = path.relative(origin.root, resolved).replaceAll(path.sep, '/');
    return this.registerResolved(origin.idPrefix + relativeName, kind, resolved, false, origin);
  }

  prepare(specifier: string): ModulePlan {
    return this.prepareMany([specifier]);
  }

  prepareMany(specifiers: readonly string[]): ModulePlan {
    if (specifiers.length === 0) throw new ModuleLoadError('module_source_invalid', 'At least one module specifier is required.');
    // Cached modules retain their deepest dependency offset so reusing a
    // prepared subtree at a deeper position still enforces the global depth bound.
    // Identity is the canonical descriptor, so the same file under another
    // origin is prepared and counted separately.
    type PreparedEntry = { readonly module: PreparedModule; readonly subtreeDepth: number };
    const prepared = new Map<ModuleDescriptor, PreparedEntry>();
    const visiting = new Set<ModuleDescriptor>();
    const requirements = new Map<string, ModuleRequirement>();
    const assertDepth = (descriptor: ModuleDescriptor, depth: number): void => {
      if (depth > MODULE_LIMITS.maxDependencyDepth) {
        throw new ModuleLoadError('module_source_invalid', `Module ${descriptor.id}: dependency depth exceeds ${MODULE_LIMITS.maxDependencyDepth}.`, { moduleId: descriptor.id });
      }
    };
    const visit = (descriptor: ModuleDescriptor, depth: number): PreparedEntry => {
      assertDepth(descriptor, depth);
      const existing = prepared.get(descriptor);
      if (existing !== undefined) {
        assertDepth(descriptor, depth + existing.subtreeDepth);
        return existing;
      }
      if (visiting.has(descriptor)) {
        throw new ModuleLoadError('module_cycle', `Circular module import involving ${descriptor.id}.`, { moduleId: descriptor.id });
      }
      if (prepared.size + visiting.size >= MODULE_LIMITS.maxModulesPerPlan) {
        throw new ModuleLoadError('module_source_invalid', `Module plan exceeds ${MODULE_LIMITS.maxModulesPerPlan} modules: ${descriptor.id}.`, { moduleId: descriptor.id });
      }
      visiting.add(descriptor);
      const original = this.readSource(descriptor);
      collectRequirements(original, descriptor.id, requirements);
      // A shebang is legal at file start, but not inside the sandbox factory.
      const source = original.replace(/^\uFEFF?#!.*/, '');
      let subtreeDepth = 0;
      const imports = staticModuleSpecifiers(source, descriptor.id).map((specifier): PreparedImport => {
        const child = visit(this.resolve(specifier, descriptor), depth + 1);
        subtreeDepth = Math.max(subtreeDepth, child.subtreeDepth + 1);
        return { specifier, descriptor: child.module.descriptor };
      });
      const entry: PreparedEntry = {
        module: { descriptor, source, imports },
        subtreeDepth,
      };
      visiting.delete(descriptor);
      prepared.set(descriptor, entry);
      return entry;
    };
    const entries = specifiers.map((specifier): PreparedImport => ({ specifier, descriptor: visit(this.resolve(specifier), 0).module.descriptor }));
    return {
      entry: prepared.get(entries[0]!.descriptor)!.module,
      modules: [...prepared.values()].map((entry) => entry.module),
      entries,
      requirements: [...requirements.values()],
    };
  }

  private isTrustedAgentEntrySymlink(filePath: string, agentRoot: string): boolean {
    try {
      if (!lstatSync(filePath).isSymbolicLink()) return false;
    } catch {
      return false;
    }
    return canonicalExisting(path.dirname(filePath)) === agentRoot;
  }

  private registerResolved(
    name: string,
    kind: ModuleSourceKind,
    resolved: string,
    visible: boolean,
    origin: ModuleOrigin,
  ): ModuleDescriptor {
    this.validateRegularFile(resolved, name);
    const existing = this.#modules.get(name);
    if (existing !== undefined && existing.filePath !== resolved) {
      throw new ModuleLoadError('module_name_conflict', `Module name ${name} is already registered as a ${existing.kind} module.`, { moduleId: name });
    }
    if (existing !== undefined) return existing;
    // Directory registration is sorted. The first entry in a linked repository
    // fixes the virtual prefix of shared dependencies independently of import order.
    const key = `${kind}\0${origin.root}`;
    let group = this.#byRoot.get(key);
    if (!group) {
      group = { origin, files: new Map() };
      this.#byRoot.set(key, group);
    }
    const byPath = group.files.get(resolved);
    if (byPath !== undefined) return byPath;
    // Prompt and loadout only need names. Read a preset header at most once
    // per registry, when a script actually requests discovery metadata.
    let summary: string | null | undefined;
    const descriptor: ModuleDescriptor = {
      id: name,
      kind,
      origin: group.origin,
      filePath: resolved,
      get description() {
        if (kind === 'workspace') return undefined;
        if (summary === undefined) summary = extractModuleDescription(resolved) ?? null;
        return summary ?? undefined;
      },
    };
    this.#modules.set(name, descriptor);
    group.files.set(resolved, descriptor);
    if (visible) this.#visible.add(name);
    return descriptor;
  }

  private readSource(descriptor: ModuleDescriptor): string {
    try {
      if (statSync(descriptor.filePath).size > MODULE_LIMITS.maxBytesPerModule) {
        throw new ModuleLoadError('module_source_invalid', `Module ${descriptor.id} exceeds ${MODULE_LIMITS.maxBytesPerModule} bytes.`, { moduleId: descriptor.id });
      }
      const source = readFileSync(descriptor.filePath, 'utf8');
      if (Buffer.byteLength(source, 'utf8') > MODULE_LIMITS.maxBytesPerModule) {
        throw new ModuleLoadError('module_source_invalid', `Module ${descriptor.id} exceeds ${MODULE_LIMITS.maxBytesPerModule} bytes.`, { moduleId: descriptor.id });
      }
      return source;
    }
    catch (error) {
      if (error instanceof ModuleLoadError) throw error;
      throw new ModuleLoadError('module_not_found', `Cannot read module ${descriptor.id}${errorCodeSuffix(error)}.`, { moduleId: descriptor.id });
    }
  }

  private validateRegularFile(filePath: string, specifier: string): void {
    if (!hasAllowedExtension(filePath)) throw new ModuleLoadError('module_path_invalid', `Module must use .js or .mjs: ${specifier}`, { moduleId: specifier });
    let stat;
    try { stat = lstatSync(filePath); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new ModuleLoadError('module_not_found', `Module does not exist: ${specifier}`, { moduleId: specifier });
      throw new ModuleLoadError('module_not_found', `Cannot access module ${specifier}${errorCodeSuffix(error)}.`, { moduleId: specifier });
    }
    if (!stat.isFile()) throw new ModuleLoadError('module_not_file', `Module is not a regular file: ${specifier}`, { moduleId: specifier });
  }

  private rejectWorkspaceSymlink(filePath: string, specifier: string): void {
    const workspaceRoot = this.#workspaceRoot;
    if (workspaceRoot === undefined) return;
    let current = workspaceRoot;
    const relative = path.relative(workspaceRoot, filePath);
    for (const segment of relative.split(path.sep).filter(Boolean)) {
      current = path.join(current, segment);
      try {
        if (lstatSync(current).isSymbolicLink()) throw new ModuleLoadError('module_path_escape', `Workspace module path contains a symlink: ${specifier}`, { moduleId: specifier });
      } catch (error) {
        if (error instanceof ModuleLoadError) throw error;
      }
    }
  }

  private validateName(name: string): void {
    if (!name || name.startsWith('.') || name.includes('/') || name.includes('\\') || name.includes('\0')) throw new ModuleLoadError('module_path_invalid', 'Invalid module name.');
  }
}
