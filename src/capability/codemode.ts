import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_MAX_LINES, createCodemodeExtension, getAgentDir, type ExtensionAPI, type ExtensionContext, type ExtensionToolContext, type ToolDefinition } from '@earendil-works/pi-coding-agent';
import { CodemodeSandbox, parseCodemodeSource, renderToolSample, type CodemodeErrorKind, type CodemodeTool, type CodemodeJsonSchema, toCodemodeIdentifier } from '@earendil-works/pi-codemode';
import { codemodeSection, discover } from '@earendil-works/pi-codemode/discovery';
import type { AgentTool, AgentToolResult } from '@earendil-works/pi-agent-core';
import type { ClassifierContext, ImagesContext, ModelType, Usage } from '@earendil-works/pi-ai';
import { combineModelUsage } from '../model-usage.ts';
import { DEFAULT_HARNESS_CONFIG, type HarnessConfigProvider } from '../harness-config.ts';
import { promptString } from '../prompt-text.ts';
import { planNoSchema } from './lazy-schemas.ts';
import { effectiveCodemodeMode } from './codemode-mode.ts';
import { createToolAccessView } from './tool-access-view.ts';
import { clipText } from '../text-output.ts';
import { ModuleRegistry, staticModuleSpecifiers } from './module-loader.ts';
import { injectModuleRuntime } from './module-runtime.ts';

const codemodeScope = promptString('native-discovery.json', 'codemodeScope');
const codemodeWorkflowReuse = promptString('native-discovery.json', 'codemodeWorkflowReuse');
const harnessPackageDir = fileURLToPath(new URL('../../', import.meta.url));

export type CodemodeNestedCallStatus = 'ok' | 'error' | 'cancelled';

export interface CodemodeNestedCallDetail {
  readonly id: string;
  readonly name: string;
  readonly args: string;
  readonly status: CodemodeNestedCallStatus;
  readonly durationMs?: number;
  readonly error?: string;
}

/**
 * Raw script error metadata reported by QuickJS / pi-codemode.
 * Note: `kind: "script"` covers both parse failures and runtime throws, so
 * `kind` + `name` never claims a compile-vs-runtime stage distinction.
 */
export interface CodemodeScriptErrorDetail {
  readonly kind: CodemodeErrorKind;
  readonly name?: string;
}

export interface CodemodeToolDetails {
  readonly calls: readonly CodemodeNestedCallDetail[];
  readonly ok: boolean;
  readonly durationMs: number;
  readonly truncated: boolean;
  readonly fullOutputPath?: string;
  readonly error?: CodemodeScriptErrorDetail;
}

const STORE = 'codemode-store';
let workers = 0;
const workerWaiters: (() => void)[] = [];

function workerMaximum(): number {
  const configured = Number(process.env['PI_CODEMODE_MAX_WORKERS']);
  return Number.isSafeInteger(configured) && configured > 0 ? configured : 2;
}

async function reserveWorker(signal: AbortSignal | undefined, deadline: number): Promise<() => void> {
  while (workers >= workerMaximum()) {
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const finish = (error?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', abort);
        const index = workerWaiters.indexOf(wake);
        if (index !== -1) workerWaiters.splice(index, 1);
        if (error) {
          reject(error);
          if (workers < workerMaximum()) workerWaiters[0]?.();
        } else resolve();
      };
      const wake = () => finish();
      const abort = () => finish(new DOMException('Codemode aborted while waiting for a worker.', 'AbortError'));
      const timer = setTimeout(() => finish(new Error('Codemode worker admission timed out.')), Math.max(0, deadline - performance.now()));
      workerWaiters.push(wake);
      signal?.addEventListener('abort', abort, { once: true });
      if (signal?.aborted) abort();
    });
  }
  if (signal?.aborted || performance.now() >= deadline) {
    // Admission was handed to this waiter. If it cannot consume the free slot,
    // pass that wake-up on rather than strand the next waiter until its deadline.
    workerWaiters[0]?.();
    if (signal?.aborted) throw new DOMException('Codemode aborted before starting.', 'AbortError');
    throw new Error('Codemode worker admission timed out.');
  }
  workers++;
  return () => { workers--; workerWaiters[0]?.(); };
}

/** Wait inside Codemode without exposing a general timer/event-loop API. */
function sleepForCodemode(msValue: unknown, signal: AbortSignal | undefined, deadline: number): Promise<void> {
  const ms = typeof msValue === 'number' ? msValue : Number(msValue);
  const maxDelay = 2_147_483_647;
  if (!Number.isFinite(ms) || ms < 0 || ms > maxDelay) throw new Error(`sleep(ms) expects a duration from 0 to ${maxDelay} milliseconds.`);
  return new Promise<void>((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
    let settled = false;
    const abort = () => finish(new DOMException('Codemode sleep was aborted.', 'AbortError'));
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      if (deadlineTimer !== undefined) clearTimeout(deadlineTimer);
      signal?.removeEventListener('abort', abort);
      if (error !== undefined) reject(error);
      else resolve();
    };
    if (signal?.aborted) return abort();
    const remaining = deadline - performance.now();
    if (remaining <= 0) return finish(new Error('Codemode sleep exceeded its deadline.'));
    signal?.addEventListener('abort', abort, { once: true });
    if (remaining < ms) {
      deadlineTimer = setTimeout(() => finish(new Error('Codemode sleep exceeded its deadline.')), remaining);
    } else {
      timer = setTimeout(() => finish(), ms);
    }
  });
}

function readStore(ctx: ExtensionToolContext): Record<string, unknown> {
  const store: Record<string, unknown> = Object.create(null);
  for (const entry of ctx.sessionManager.getBranch()) {
    if (entry.type !== 'custom' || entry.customType !== STORE) continue;
    const data = entry.data as { set?: Record<string, unknown>; delete?: string[] } | undefined;
    if (!data || typeof data !== 'object') continue;
    for (const [key, value] of Object.entries(data.set ?? {})) store[key] = value;
    for (const key of data.delete ?? []) delete store[key];
  }
  return store;
}

function textOf(value: AgentToolResult<unknown>): string {
  return value.content.filter((part) => part.type === 'text').map((part) => part.text).join('\n');
}

function declaration(tool: AgentTool, guidelines: readonly string[] = []): Omit<CodemodeTool, 'execute'> {
  return { name: tool.name, description: [tool.description, ...guidelines].join('\n'), inputSchema: tool.parameters as unknown as CodemodeJsonSchema,
    outputSchema: (tool.outputSchema as unknown as CodemodeJsonSchema | undefined) ?? { type: 'string' } };
}

function argsOf(value: unknown): unknown[] {
  if (!Array.isArray(value)) throw new Error('Expected function arguments.');
  return value;
}

function modelType(value: unknown): ModelType {
  if (value === 'chat' || value === 'classifier' || value === 'image') return value;
  throw new Error('Model type must be chat, classifier or image.');
}

function modelInfo<T extends object>(model: T): Omit<T, 'headers'> {
  const { headers: _privateHeaders, ...info } = model as T & { headers?: unknown };
  return info;
}

/** Reuse native model execution; resolve only catalog identities, never caller URLs/headers. */
function modelGlobals(ctx: ExtensionToolContext, addUsage: (usage: Usage | undefined) => void): CodemodeTool[] {
  const registry = ctx.modelRegistry;
  let active = 0;
  const waiting: (() => void)[] = [];
  const admit = async () => {
    if (active < 4) { active++; return; }
    await new Promise<void>((resolve) => waiting.push(resolve));
  };
  const release = () => { const next = waiting.shift(); if (next) next(); else active--; };
  return [
    { name: 'models.getModelsOfType', spread: true, execute(value) {
      const [type, provider] = argsOf(value);
      return registry.getModelsOfType(modelType(type), typeof provider === 'string' ? provider : undefined).map(modelInfo);
    } },
    { name: 'models.getAvailableOfType', spread: true, async execute(value, { signal }) {
      const [type, provider] = argsOf(value);
      return (await registry.getAvailableOfType(modelType(type), typeof provider === 'string' ? provider : undefined, { signal })).map(modelInfo);
    } },
    { name: 'models.getModelOfType', spread: true, execute(value) {
      const [type, provider, id] = argsOf(value);
      if (typeof provider !== 'string' || typeof id !== 'string') throw new Error('Expected model provider and id.');
      const model = registry.getModelOfType(modelType(type), provider, id);
      return model ? modelInfo(model) : undefined;
    } },
    ...(['classifier', 'image'] as const).map((type): CodemodeTool => ({
      name: type === 'classifier' ? 'models.classify' : 'models.generateImages', spread: true,
      async execute(value, { signal }) {
        const [input, context, options] = argsOf(value);
        if (!input || typeof input !== 'object') throw new Error('Expected a model catalog identity.');
        const { provider, id } = input as { provider?: unknown; id?: unknown };
        if (typeof provider !== 'string' || typeof id !== 'string') throw new Error('Expected model provider and id.');
        if (!context || typeof context !== 'object') throw new Error('Expected a model context.');
        await admit();
        try {
          if (signal.aborted) throw new DOMException('Codemode model call was aborted.', 'AbortError');
          const sessionId = ctx.sessionManager.getSessionId();
          const requestOptions = { signal, ...(sessionId ? { sessionId } : {}) };
          if (type === 'classifier') {
            const model = registry.getModelOfType('classifier', provider, id);
            if (!model) throw new Error('Classifier is not in the model catalog.');
            const result = await registry.classify(model, context as ClassifierContext, requestOptions);
            addUsage(result.usage);
            return result;
          }
          const model = registry.getModelOfType('image', provider, id);
          if (!model) throw new Error('Image model is not in the model catalog.');
          // Expose the image controls without forwarding credentials or transport options.
          const imageOptions: { aspectRatio?: string; size?: string } = {};
          if (options != null) {
            if (typeof options !== 'object' || Array.isArray(options)) {
              throw new Error('models.generateImages() expects an options object.');
            }
            for (const [key, value] of Object.entries(options)) {
              if (key !== 'aspectRatio' && key !== 'size') {
                throw new Error(`models.generateImages() does not accept options.${key}.`);
              }
              if (typeof value !== 'string' || value.trim().length === 0) {
                throw new Error(`models.generateImages() options.${key} must be a non-empty string.`);
              }
              imageOptions[key] = value.trim();
            }
          }
          const result = await registry.generateImages(model, context as ImagesContext, {
            ...requestOptions,
            ...imageOptions,
          });
          addUsage(result.usage);
          return result;
        } finally { release(); }
      },
    })),
  ];
}

function scopeDescription(description: string): string {
  const scoped = description.replace(/^.*searchTools.*$/gm, () => codemodeScope);
  return `${scoped}\n${codemodeWorkflowReuse}`;
}

/**
 * Remove the inlined declaration block of each no-schema tool from the Codemode
 * directory, keeping its heading and original description only.
 *
 * The directory is the one catalog a `only`-mode model reads, and a manually
 * activated tool may have no discovery memory. Keeping the name and description
 * there lets the model learn the tool without a second memory ledger. The
 * parameter/output schema is omitted, and the guideline bullets are projected
 * once by the tool guidance path instead of being copied into the directory.
 *
 * Entry boundaries are resolved in one pass: a withheld entry without an inlined
 * declaration (the SDK may omit one under its inline budget) must never consume
 * the following entry's declaration.
 */
export function withoutWithheldDeclarations(
  description: string,
  withheld: ReadonlySet<string>,
  guidelines: ReadonlyMap<string, readonly string[]> = new Map(),
): string {
  if (withheld.size === 0) return description;
  const names = new Set<string>();
  for (const name of withheld) {
    names.add(name);
    names.add(toCodemodeIdentifier(name));
  }
  const starts: number[] = [0];
  for (let index = description.indexOf('\n\n#', 0); index >= 0; index = description.indexOf('\n\n#', index + 3)) {
    const at = index + 2;
    if (description.startsWith('### ', at) || description.startsWith('## ', at)) starts.push(at);
  }
  const marker = '\n\ncodemode tool declaration:\n';
  const parts: string[] = [];
  for (let position = 0; position < starts.length; position += 1) {
    const start = starts[position]!;
    const block = description.slice(start, starts[position + 1] ?? description.length);
    if (!block.startsWith('### ')) { parts.push(block); continue; }
    const lineEnd = block.indexOf('\n');
    const header = lineEnd < 0 ? block : block.slice(0, lineEnd);
    const match = /^### `([^`]+)`(?: \(`([^`]+)`\))?$/.exec(header);
    if (match === null || (!names.has(match[1]!) && !names.has(match[2] ?? ''))) { parts.push(block); continue; }
    const guidance = [...(guidelines.get(match[1]!) ?? []), ...(guidelines.get(match[2] ?? '') ?? [])]
      .map((line) => line.trim()).filter((line) => line.length > 0);
    const withoutGuidance = guidance.length === 0
      ? block
      : block.split('\n').filter((line) => {
        const normalized = line.trim().replace(/^-\s*/, '');
        return !guidance.includes(normalized);
      }).join('\n');
    const markerIndex = withoutGuidance.indexOf(marker);
    if (markerIndex < 0) { parts.push(withoutGuidance); continue; }
    const fenceStart = markerIndex + marker.length;
    if (!withoutGuidance.startsWith('```ts\n', fenceStart)) { parts.push(withoutGuidance); continue; }
    const fenceEnd = withoutGuidance.indexOf('\n```', fenceStart);
    if (fenceEnd < 0) { parts.push(withoutGuidance); continue; }
    parts.push(withoutGuidance.slice(0, markerIndex) + withoutGuidance.slice(fenceEnd + 4));
  }
  return parts.join('');
}

/**
 * The sandbox only reads a tool's name and description: `ALL_TOOLS` lists
 * `{ name, description }` and declarations are rendered host-side for
 * `describeTool`. One plain line keeps that catalog small; the parameter schema
 * and prompt guidelines stay in the full declaration.
 */
function summary(tool: AgentTool): string {
  const line = (tool.description ?? '').split(/\r?\n/).map((part) => part.trim()).find((part) => part !== '') ?? '';
  return line.length > 200 ? `${line.slice(0, 199)}…` : line;
}

/**
 * Pi 1.10 renders the Codemode catalog in a dedicated system-prompt section.
 * Rebuild that section from the harness-filtered catalog so Capability
 * permissions also apply to deferred tools and MCP namespaces.
 */
function scopedCodemodeSection(
  pi: ExtensionAPI,
  registered: readonly {
    readonly name: string;
    readonly description: string;
    readonly parameters: unknown;
    readonly outputSchema?: unknown;
  }[],
  permits: (name: string) => boolean,
  active: ReadonlySet<string>,
  mode: 'on' | 'only',
  withheld: ReadonlySet<string>,
  exposureOf: (name: string) => string = (name) => pi.getAllTools().find((entry) => entry.name === name)?.exposure ?? 'direct',
  namespaceOf: (name: string) => { readonly name: string; readonly description?: string; readonly aliases?: readonly string[] } | undefined =
    (name) => pi.getAllTools().find((entry) => entry.name === name)?.namespace,
  guidelinesOf: (name: string) => readonly string[] = (name) => pi.getAllTools().find((entry) => entry.name === name)?.promptGuidelines ?? [],
  pendingAllowed: (server: string) => boolean = (_server: string) => true,
): string | undefined {
  const exposures = new Map(registered.map((tool) => [tool.name, exposureOf(tool.name)]));
  const namespaces = new Map(registered.flatMap((tool) => {
    const namespace = namespaceOf(tool.name);
    return namespace === undefined ? [] : [[tool.name, namespace] as const];
  }));
  const guidelines = new Map(registered.map((tool) => [tool.name, guidelinesOf(tool.name)]));
  const tools = registered.filter((tool) => {
    const exposure = exposures.get(tool.name) ?? 'direct';
    // A lazy tool is intentionally withheld from the native declaration, but
    // its name and prose remain in the Codemode directory as the query hint.
    if (!permits(tool.name) && !withheld.has(tool.name)) return false;
    return exposure === 'codemode' || exposure === 'deferred'
      || (mode === 'only' && exposure === 'direct' && active.has(tool.name));
  });
  const catalog = tools.map((tool) => ({
    name: tool.name,
    description: [tool.description, ...(guidelines.get(tool.name) ?? [])].join('\n'),
    inputSchema: tool.parameters as unknown as CodemodeJsonSchema,
    outputSchema: (tool.outputSchema ?? { type: 'string' }) as unknown as CodemodeJsonSchema,
    ...(namespaces.get(tool.name) === undefined ? {} : { namespace: namespaces.get(tool.name)!.name }),
  }));
  const inline = new Set(tools.filter((tool) => {
    const exposure = exposures.get(tool.name) ?? 'direct';
    return mode === 'only' && exposure === 'direct' && active.has(tool.name);
  }).map((tool) => tool.name));
  const pendingNamespaces = (pi.getPendingNamespaces?.() ?? []).filter((pending) => {
    const names = [pending.namespace.name, ...(pending.namespace.aliases ?? [])];
    if (pending.namespace.name.startsWith('mcp__')) {
      const server = pending.namespace.aliases?.[0] ?? pending.namespace.name.slice('mcp__'.length);
      return pendingAllowed(server);
    }
    return names.some((name) => permits(name));
  });
  const section = codemodeSection(
    { tools: catalog, namespaces: [...new Map([
      ...tools.flatMap((tool) => {
      const namespace = namespaces.get(tool.name);
      return namespace ? [[namespace.name, namespace] as const] : [];
      }),
      ...pendingNamespaces.map((pending) => [pending.namespace.name, { ...pending.namespace, pending: true }] as const),
    ]).values()] },
    // The harness needs the names and prose for every admitted member so a
    // no-schema entry can remain discoverable after its declaration is removed.
    Number.MAX_SAFE_INTEGER,
    inline,
  );
  return section === undefined ? undefined : withoutWithheldDeclarations(section, withheld,
    guidelines);
}

/**
 * Keep Pi's Codemode declaration/loadout/renderers, but use its public sandbox
 * with an explicit global list. The built-in executor always installs searchTools;
 * this adapter never registers it. ALL_TOOLS and description helpers see only the
 * current active, permitted tools, not Pi's complete deferred registry.
 *
 * Both admission ports return one per-name predicate per operation, so the
 * caller resolves its view once and the loops below reuse it.
 */
export function installCapabilityCodemode(
  pi: ExtensionAPI,
  permitsFor: (ctx: ExtensionToolContext) => (name: string) => boolean,
  permitsDeclarationFor: () => (name: string) => boolean,
  configFor: HarnessConfigProvider = () => DEFAULT_HARNESS_CONFIG,
  pendingAllowedFor: (ctx: ExtensionContext) => (server: string) => boolean = () => () => true,
): () => ReadonlySet<string> {
  let hiddenDeclarations = new Set<string>();
  let preserveCustomPrompt = false;
  // Lazy-schema projection needs the effective harness config, which is loaded
  // from a context. Track the current one so prepareLoadout can read the refs
  // without an extra parameter on this entry point.
  let currentContext: ExtensionContext | undefined;
  pi.on('session_start', (_event, ctx) => { currentContext = ctx; });
  pi.on('before_agent_start', (_event, ctx) => { currentContext = ctx; });
  const branchOf = (): readonly unknown[] | null => {
    const manager = currentContext?.sessionManager;
    return manager === undefined || typeof manager.getBranch !== 'function' ? null : manager.getBranch();
  };
  // The effective mode is the preset's recorded branch override when present,
  // otherwise the Settings value. Passing it to the native Codemode tool makes
  // `only` mode (and therefore the lazy projection) take effect from the next
  // loadout after a preset applies one, without a public settings write.
  const modeOptions = {
    get mode(): 'on' | 'only' | undefined {
      if (currentContext === undefined) return undefined;
      return effectiveCodemodeMode(branchOf(), pi.getSettings?.()?.codemode?.mode);
    },
  };
  createCodemodeExtension(modeOptions as unknown as Parameters<typeof createCodemodeExtension>[0])({
    ...pi,
    registerTool(definition) {
      // This factory registers one known tool; erase the API's unrelated generic
      // registrations without casting executable results or tool contexts.
      const native = definition as ToolDefinition;
      pi.registerTool({
        ...native,
        description: scopeDescription(native.description),
        prepareLoadout(loadout) {
          // `loadout.declared` is the loadout being prepared; `getActiveTools()`
          // still reports the previous set while this hook runs.
          const active = new Set(loadout.declared.map((tool) => tool.name));
          const admits = permitsDeclarationFor();
          // No-schema projection: one plan per loadout combines configured refs
          // with the branch's recorded per-tool modes. Withheld tools keep their
          // name and description in the Codemode directory only; they lose the
          // inlined declaration, their native declaration and the directory copy
          // of their guidelines (projected once by the tool guidance path). The
          // sandbox still declares them, so describeTool/executeTool keep working.
          const branch = branchOf();
          const config = currentContext ? configFor(currentContext) : DEFAULT_HARNESS_CONFIG;
          const catalog = loadout.registered.map((tool) => ({
            name: tool.name, exposure: loadout.getExposure(tool.name), namespace: loadout.getNamespace(tool.name),
          }));
          const view = createToolAccessView(pi, branch, catalog);
          const plan = planNoSchema({ host: pi, branch, refs: config.capability.lazySchemas,
            selection: { mode: view.schemaMode }, tools: catalog });
          const lazy = new Set([...plan.withheld].filter((name) => active.has(name)));
          // Withheld entries keep their name and description in the directory,
          // but their guidelines are projected once by the tool guidance path.
          // Omitting the bullets here preserves the original description text
          // instead of duplicating the guidance in two prompt sections.
          const scoped = {
            ...loadout,
            callable: loadout.callable.filter((tool) => active.has(tool.name) && admits(tool.name)),
            getPromptGuidelines: (name: string) => (lazy.has(name) ? [] : loadout.getPromptGuidelines(name)),
          };
          const changes = native.prepareLoadout?.(scoped);
          hiddenDeclarations = new Set([...(changes?.hiddenDeclarations ?? []), ...lazy]);
          const section = scopedCodemodeSection(pi, loadout.registered, admits, active,
            effectiveCodemodeMode(branch, pi.getSettings?.()?.codemode?.mode) ?? 'on', lazy,
            loadout.getExposure, loadout.getNamespace, loadout.getPromptGuidelines,
            currentContext === undefined ? () => false : pendingAllowedFor(currentContext));
          const descriptions = {
            ...(changes?.descriptions ?? {}),
            ...(section === undefined ? {} : {
              codemode: withoutWithheldDeclarations(`${native.description}\n\n${section}`, lazy),
            }),
          };
          if (changes === undefined && lazy.size === 0 && section === undefined) return undefined;
          return { ...(changes ?? {}), hiddenDeclarations: [...hiddenDeclarations], ...(descriptions === undefined ? {} : { descriptions }) };
        },
        // Pi uses this from the MCP `tool_call` handler to wait for the servers a call
        // may reach. A script's sandbox sees the already-active local catalog, so
        // neither listing (ALL_TOOLS, describeTool, describeNamespace) nor a lookup
        // needs an outer wait, and claiming every active tool would stall on unrelated
        // MCP servers. Nested calls still wait natively for their own server: the
        // sandbox executes them through `ctx.executeTool`, whose `tool_call` event is
        // handled by the MCP extension for the tool's owner before it runs.
        reachesTools: () => [],
        async execute(toolCallId, input, signal, onUpdate, ctx) {
          const config = configFor(ctx);
          const started = performance.now();
          const parsed = parseCodemodeSource((input as { code: string }).code);
          const moduleSpecifiers = staticModuleSpecifiers(parsed.code);
          const active = new Set(pi.getActiveTools());
          const admits = permitsFor(ctx);
          const tools = ctx.tools.filter((tool) => tool.name !== 'codemode' && active.has(tool.name) && admits(tool.name));
          const declarations = new Map(tools.map((tool) => [tool.name, renderToolSample(declaration(tool,
            pi.getAllTools().find((entry) => entry.name === tool.name)?.promptGuidelines))]));
          const summaries = new Map(tools.map((tool) => [tool.name, summary(tool)]));
          const agentModules = path.join(getAgentDir(), 'codemode-modules');
          const reservedNames = new Set<string>(tools.map((tool) => tool.name));
          reservedNames.add('codemode');
          for (const tool of tools) {
            const namespace = pi.getAllTools().find((entry) => entry.name === tool.name)?.namespace;
            if (namespace) {
              reservedNames.add(namespace.name);
              for (const alias of namespace.aliases ?? []) reservedNames.add(alias);
            }
          }
          const needsWorkspaceCwd = moduleSpecifiers.some((specifier) => specifier.startsWith('.'));
          if (needsWorkspaceCwd && (typeof ctx.cwd !== 'string' || ctx.cwd.length === 0)) {
            throw new Error('Codemode workspace modules require a session cwd.');
          }
          const packageModules = path.join(harnessPackageDir, 'codemode-modules');
          const moduleRegistry = new ModuleRegistry({
            ...(typeof ctx.cwd === 'string' && ctx.cwd.length > 0 ? { workspaceRoot: ctx.cwd, cwd: ctx.cwd } : {}),
            agentDir: agentModules,
            packageDir: packageModules,
          });
          moduleRegistry.registerDirectory(packageModules, 'package', reservedNames);
          moduleRegistry.registerDirectory(agentModules, 'agent', new Set([...reservedNames, ...moduleRegistry.list().map((module) => module.id)]));
          const script = moduleSpecifiers.length === 0
            ? parsed.code
            : injectModuleRuntime(parsed.code, moduleRegistry.prepareMany(moduleSpecifiers));
          const discoveryCatalog = {
            tools: tools.map((tool) => ({
              name: tool.name,
              description: tool.description,
              inputSchema: tool.parameters as unknown as CodemodeJsonSchema,
              outputSchema: (tool.outputSchema ?? { type: 'string' }) as unknown as CodemodeJsonSchema,
              ...(pi.getAllTools().find((entry) => entry.name === tool.name)?.namespace === undefined ? {} : {
                namespace: pi.getAllTools().find((entry) => entry.name === tool.name)!.namespace!.name,
              }),
            })),
            namespaces: [...new Map(tools.flatMap((tool) => {
              const namespace = pi.getAllTools().find((entry) => entry.name === tool.name)?.namespace;
              return namespace === undefined ? [] : [[namespace.name, namespace] as const];
            })).values()],
          };
          const calls: { id: string; name: string; args: string; status: 'running' | CodemodeNestedCallStatus; durationMs?: number; error?: string }[] = [];
          const publish = () => onUpdate?.({ content: [], details: { calls: calls.map((call) => ({ ...call })) } });
          let usage: Usage | undefined;
          const addUsage = (next: Usage | undefined) => {
            if (!next) return;
            usage = combineModelUsage(usage, next);
          };
          const deadline = parsed.options.timeoutMs === undefined ? Infinity : started + parsed.options.timeoutMs;
          let reservation: (() => void) | undefined = await reserveWorker(signal, Math.min(deadline, started + 60000));
          let sandbox: CodemodeSandbox | undefined;
          try {
            sandbox = new CodemodeSandbox({
              timeoutMs: Math.max(1, deadline - performance.now()),
              memoryLimitBytes: config.codemode.memoryLimitBytes,
              acquireWorker: () => {
                if (!reservation) throw new Error('Codemode worker reservation was already consumed.');
                const release = reservation; reservation = undefined; return release;
              },
              tools: tools.map((tool) => ({
                ...declaration(tool),
                description: summaries.get(tool.name) ?? '',
                async execute(args, { signal: nestedSignal }) {
                  const row = { id: `${toolCallId}/?`, name: tool.name, args: (JSON.stringify(args) ?? 'undefined').slice(0, 200), status: 'running' } as (typeof calls)[number];
                  calls.push(row); publish();
                  const start = performance.now();
                  try {
                    const outcome = await ctx.executeTool(tool.name, args, { signal: nestedSignal });
                    row.id = outcome.toolCall.id;
                    row.status = outcome.isError ? 'error' : 'ok';
                    if (tool.outputSchema && outcome.result.structuredContent !== undefined) return outcome.result.structuredContent;
                    const text = textOf(outcome.result);
                    if (outcome.isError) throw new Error(text || `Tool ${tool.name} failed.`);
                    return text;
                  } catch (error) {
                    row.status = nestedSignal.aborted ? 'cancelled' : 'error';
                    row.error = (error instanceof Error ? error.message : String(error)).slice(0, 500);
                    throw error;
                  } finally { row.durationMs = performance.now() - start; publish(); }
                },
              })),
              globals: [
                { name: 'api', spread: true, execute(value) {
                  const args = argsOf(value);
                  const modules = moduleRegistry.list();
                  const moduleText = (module: (typeof modules)[number]): string =>
                    `// module (${module.kind})\nimportModule(${JSON.stringify(module.id)})`;
                  const moduleMatches = (query: string): readonly (typeof modules)[number][] => {
                    const normalized = query.toLocaleLowerCase();
                    return modules.filter((module) => module.id.toLocaleLowerCase().includes(normalized)
                      || module.kind.toLocaleLowerCase().includes(normalized));
                  };
                  const results = args.map((argument) => {
                    if (typeof argument === 'string') {
                      const module = modules.find((entry) => entry.id === argument);
                      return module === undefined ? discover(discoveryCatalog, 'api', [argument]) : moduleText(module);
                    }
                    const query = argument !== null && typeof argument === 'object'
                      ? (argument as { query?: unknown }).query : undefined;
                    if (typeof query === 'string') {
                      const matches = moduleMatches(query);
                      const discovered = discover(discoveryCatalog, 'api', [argument]);
                      if (matches.length === 0) return discovered;
                      const moduleResult = `// module matches for ${JSON.stringify(query)}\n${matches.map(moduleText).join('\n')}`;
                      const discoveredText = String(discovered);
                      return /nothing matches/.test(discoveredText) ? moduleResult : `${discoveredText}\n\n${moduleResult}`;
                    }
                    return discover(discoveryCatalog, 'api', [argument]);
                  });
                  return results.join('\n\n');
                } },
                { name: 'describeTool', spread: true, execute(value) {
                  const name = String(argsOf(value)[0]);
                  const tool = tools.find((entry) => entry.name === name || toCodemodeIdentifier(entry.name) === name);
                  return tool ? declarations.get(tool.name) : undefined;
                } },
                // Names and namespace metadata only; member schemas stay in describeTool.
                { name: 'describeNamespace', spread: true, execute(value) {
                  const name = String(argsOf(value)[0]);
                  const members = tools.filter((tool) => {
                    const ns = pi.getAllTools().find((entry) => entry.name === tool.name)?.namespace;
                    return ns && [ns.name, ...(ns.aliases ?? [])].some((alias) => alias === name || toCodemodeIdentifier(alias) === toCodemodeIdentifier(name));
                  });
                  if (!members.length) return undefined;
                  const ns = pi.getAllTools().find((entry) => entry.name === members[0]!.name)?.namespace;
                  return { ...ns, tools: members.map((tool) => tool.name) };
                } },
                { name: 'describe', spread: true, execute(value) {
                  const name = String(argsOf(value)[0]);
                  const tool = tools.find((entry) => entry.name === name || toCodemodeIdentifier(entry.name) === name);
                  if (tool) return { kind: 'tool', name: tool.name, declaration: declarations.get(tool.name) };
                  const members = tools.filter((entry) => {
                    const ns = pi.getAllTools().find((candidate) => candidate.name === entry.name)?.namespace;
                    return ns && [ns.name, ...(ns.aliases ?? [])].some((alias) => alias === name || toCodemodeIdentifier(alias) === toCodemodeIdentifier(name));
                  });
                  if (members.length) {
                    const namespace = pi.getAllTools().find((entry) => entry.name === members[0]!.name)?.namespace;
                    return { kind: 'namespace', name: namespace?.name ?? name, namespace, tools: members.map((entry) => entry.name) };
                  }
                  const module = moduleRegistry.list().find((entry) => entry.id === name);
                  return module ? { kind: 'module', name: module.id, sourceKind: module.kind } : undefined;
                } },
                { name: 'sleep', spread: true, async execute(value, { signal: sleepSignal }) {
                  const [ms] = argsOf(value);
                  await sleepForCodemode(ms, sleepSignal, deadline);
                  return undefined;
                } },
                ...modelGlobals(ctx, addUsage),
              ],
            });
            const result = await sandbox.execute(script, { ...(signal ? { signal } : {}), store: readStore(ctx) });
            if (result.ok && (Object.keys(result.storeWrites.set).length || result.storeWrites.delete.length)) pi.appendEntry(STORE, result.storeWrites);
            const output = result.output.filter((item) => item.type === 'text').map((item) => item.text);
            if (result.ok && result.value !== undefined) output.push(typeof result.value === 'string' ? result.value : JSON.stringify(result.value));
            if (!result.ok) output.push(`Script error: ${result.error.message}`);
            let text = output.join('\n');
            // Keep the historical four-bytes-per-token estimate, but apply it as a
            // UTF-8 byte budget together with Pi's line budget.
            const maxOutputTokens = parsed.options.maxOutputTokens ?? config.codemode.defaultMaxOutputTokens;
            const maxBytes = Math.min(Number.MAX_SAFE_INTEGER, Math.max(1, maxOutputTokens * 4));
            const clipped = clipText(text, { maxLines: DEFAULT_MAX_LINES, maxBytes }, 'head-tail');
            let fullOutputPath: string | undefined;
            if (clipped.truncated) {
              fullOutputPath = path.join(await mkdtemp(path.join(tmpdir(), 'pi-codemode-')), 'output.txt');
              await writeFile(fullOutputPath, text, { mode: 0o600 });
              text = `${clipped.text}\n\n[Full output: ${fullOutputPath}]`;
            }
            return {
              content: [
                { type: 'text' as const, text: `Script ${result.ok ? 'completed' : 'failed'}\nWall time ${((performance.now() - started) / 1000).toFixed(3)} seconds\nOutput:\n${text}` },
                ...result.output.filter((item) => item.type === 'image').map(({ type, data, mimeType }) => ({ type, data, mimeType })),
              ],
              details: {
                calls: calls.map((call): CodemodeNestedCallDetail => ({
                  id: call.id,
                  name: call.name,
                  args: call.args,
                  status: call.status === 'running' ? 'cancelled' : call.status,
                  ...(call.durationMs === undefined ? {} : { durationMs: call.durationMs }),
                  ...(call.error === undefined ? {} : { error: call.error }),
                })),
                ok: result.ok,
                durationMs: Math.max(0, Math.round(performance.now() - started)),
                truncated: clipped.truncated,
                ...(fullOutputPath ? { fullOutputPath } : {}),
                ...(!result.ok
                  ? { error: { kind: result.error.kind, ...(result.error.name ? { name: result.error.name } : {}) } }
                  : {}),
              } satisfies CodemodeToolDetails,
              // The published result takes its own fixed-shape snapshot: a model
              // call that settles after the script cannot keep adding into it.
              ...(usage ? { usage } : {}),
              ...(result.ok ? {} : { isError: true }),
            };
          } finally {
            try { await sandbox?.close(); } finally { reservation?.(); }
          }
        },
      });
    },
  });
  pi.on('before_agent_start', (event, ctx) => {
    currentContext = ctx;
    preserveCustomPrompt = event.systemPromptOptions.customPrompt !== undefined
      || event.systemPromptOptions.forceSystemPrompt !== undefined;
    const branch = branchOf();
    const config = configFor(ctx);
    const catalog = pi.getAllTools().map((tool) => ({
      name: tool.name, exposure: tool.exposure ?? 'direct', namespace: tool.namespace,
    }));
    const view = createToolAccessView(pi, branch, catalog);
    const plan = planNoSchema({ host: pi, branch, refs: config.capability.lazySchemas,
      selection: { mode: view.schemaMode }, tools: catalog });
    const active = new Set(pi.getActiveTools());
    const lazy = new Set([...plan.withheld].filter((name) => active.has(name)));
    if (lazy.size === 0) return;
    // The native Pi 1.10 handler writes this section after this extension's
    // handler. Intercept that assignment so the SDK-owned catalog remains the
    // source of truth while lazy schemas are projected out of the declaration
    // block. This also preserves pending and namespace formatting from Pi.
    const sections = event.systemPromptOptions.sections as Record<string, string | undefined>;
    let value = sections.codemode;
    Object.defineProperty(sections, 'codemode', {
      configurable: true,
      enumerable: true,
      get: () => value,
      set: (next: string | undefined) => {
        value = typeof next === 'string' ? withoutWithheldDeclarations(next, lazy,
          new Map(pi.getAllTools().map((tool) => [tool.name, tool.promptGuidelines ?? []]))) : next;
      },
    });
    if (value !== undefined) value = withoutWithheldDeclarations(value, lazy,
      new Map(pi.getAllTools().map((tool) => [tool.name, tool.promptGuidelines ?? []])));
  });
  pi.on('context_with_system', (event, ctx) => {
    currentContext = ctx;
    if (preserveCustomPrompt) return;
    const branch = branchOf();
    const config = configFor(ctx);
    const catalog = pi.getAllTools().map((tool) => ({
      name: tool.name, exposure: tool.exposure ?? 'direct', namespace: tool.namespace,
    }));
    const view = createToolAccessView(pi, branch, catalog);
    const plan = planNoSchema({ host: pi, branch, refs: config.capability.lazySchemas,
      selection: { mode: view.schemaMode }, tools: catalog });
    const active = new Set(pi.getActiveTools());
    if (!active.has('codemode')) return;
    const lazy = new Set([...plan.withheld].filter((name) => active.has(name)));
    const hasCodemodeSection = event.messages.some((message) =>
      message.role === 'system' && 'sections' in message && typeof message.sections?.codemode === 'string');
    if (!hasCodemodeSection) return;
    const admits = permitsDeclarationFor();
    const hasActiveDirectTool = [...active].some((name) => name !== 'codemode'
      && (pi.getAllTools().find((tool) => tool.name === name)?.exposure ?? 'direct') === 'direct'
      && admits(name));
    if (lazy.size === 0 && !hasActiveDirectTool) return;
    const section = scopedCodemodeSection(pi, pi.getAllTools(), admits, active,
      effectiveCodemodeMode(branch, pi.getSettings?.()?.codemode?.mode) ?? 'on', lazy,
      (name) => pi.getAllTools().find((tool) => tool.name === name)?.exposure ?? 'direct',
      (name) => pi.getAllTools().find((tool) => tool.name === name)?.namespace,
      (name) => pi.getAllTools().find((tool) => tool.name === name)?.promptGuidelines ?? [],
      currentContext === undefined ? () => false : pendingAllowedFor(currentContext));
    if (section === undefined) return;
    const messages = event.messages.map((message) => {
      if (message.role !== 'system' || !('sections' in message) || !message.sections) return message;
      return { ...message, sections: { ...message.sections, codemode: section } };
    });
    return { messages };
  });
  // An active codemode/deferred tool can still have a direct declaration.
  // Reuse the native loadout's actual mask, not the global mode setting. While
  // lazy schemas are active a matched group is withheld from the declaration
  // even before the next loadout is prepared, so its interface comes only from
  // Codemode's describeTool; model-only members are excluded because they cannot
  // be called from a script and hiding them would strand their entry.
  return () => {
    const active = pi.getActiveTools();
    const codemodeActive = active.includes('codemode');
    const cfg = currentContext ? configFor(currentContext) : DEFAULT_HARNESS_CONFIG;
    const branch = branchOf();
    const catalog = pi.getAllTools();
    const view = createToolAccessView(pi, branch, catalog);
    const plan = planNoSchema({ host: pi, branch, refs: cfg.capability.lazySchemas,
      selection: { mode: view.schemaMode }, tools: catalog });
    const lazy = new Set(active.filter((name) => plan.withheld.has(name)));
    const mode = effectiveCodemodeMode(branch, pi.getSettings?.()?.codemode?.mode) ?? 'on';
    return new Set(active.filter((name) => {
      const registered = pi.getAllTools().find((tool) => tool.name === name);
      const hiddenByOnlyMode = registered !== undefined && codemodeActive && mode === 'only' && registered.exposure === 'direct';
      return !hiddenByOnlyMode && (!codemodeActive || !hiddenDeclarations.has(name)) && !lazy.has(name);
    }));
  };
}
