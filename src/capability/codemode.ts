import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_MAX_LINES,
  getAgentDir,
  type ExtensionAPI,
  type ExtensionContext,
  type ExtensionToolContext,
  type PendingNamespace,
  type ToolInfo,
} from '@earendil-works/pi-coding-agent';
import {
  CODEMODE_SOURCE_GRAMMAR,
  CodemodeSandbox,
  describeToolOutput,
  findToolNamed,
  parseCodemodeSource,
  pendingNamespaceOf,
  toCodemodeIdentifier,
  renderToolSample,
  type CodemodeErrorKind,
  type CodemodeJsonSchema,
  type CodemodeTool,
} from '@earendil-works/pi-codemode';
import {
  CODEMODE_DESCRIPTION,
  codemodeSection,
  discover,
  namedNamespaces,
  type DiscoveryCatalog,
} from '@earendil-works/pi-codemode/discovery';
import type { AgentTool, AgentToolResult } from '@earendil-works/pi-agent-core';
import type { ClassifierContext, ImagesContext, ModelType, Usage } from '@earendil-works/pi-ai';
import { combineModelUsage } from '../model-usage.ts';
import { displayImages, saveImage } from './codemode-images.ts';
import { DEFAULT_HARNESS_CONFIG, type HarnessConfig, type HarnessConfigProvider } from '../harness-config.ts';
import { promptString } from '../prompt-text.ts';
import { planNoSchema } from './lazy-schemas.ts';
import { effectiveCodemodeMode } from './codemode-mode.ts';
import { createToolAccessView } from './tool-access-view.ts';
import {
  mcpSurfaceLedger,
  resolveEffectiveToolSurface,
} from './tool-surface.ts';
import { clipText } from '../text-output.ts';
import { ModuleRegistry, staticModuleSpecifiers, type ModuleDescriptor, type ModuleRequirement } from './module-loader.ts';
import { injectModuleRuntime } from './module-runtime.ts';
import { activateModuleDependencies, dependencyError, inactiveDependencyHint, planModuleDependencies } from './module-dependencies.ts';
import {
  buildCodemodeCatalog,
  declaration,
  filterPendingNamespaces,
  lookupClaimed,
  promptCodemodeCatalog,
  resourceNameKeys,
} from './codemode-catalog.ts';
import {
  CODEMODE_PARAMETERS,
  codemodeRenderers,
  type CodemodeProgressCall,
  type CodemodeRenderableDetails,
} from './codemode-renderer.ts';

const codemodeScope = promptString('native-discovery.json', 'codemodeScope');
const codemodeModels = promptString('native-discovery.json', 'codemodeModels');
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

export interface CapabilityCodemodePort {
  readonly declaredTools: () => ReadonlySet<string>;
  readonly shadowedTools: () => ReadonlySet<string>;
  readonly previewLazyTools: (
    active: ReadonlySet<string>, admits: (name: string) => boolean, pendingAllowed: (server: string) => boolean,
  ) => ReadonlySet<string>;
  readonly isActiveCodemodeCall: (toolCallId: string | undefined) => boolean;
}

const STORE = 'codemode-store';
const PENDING_WAIT_MS = 60_000;
const MISSING_TOOL_LIST = 10;

let workers = 0;
const workerWaiters: (() => void)[] = [];

function workerMaximum(): number {
  const configured = Number(process.env['PI_CODEMODE_MAX_WORKERS']);
  return Number.isSafeInteger(configured) && configured > 0 ? configured : 2;
}

async function reserveWorker(
  signal: AbortSignal | undefined,
  generationSignal: AbortSignal,
  deadline: number,
): Promise<() => void> {
  while (workers >= workerMaximum()) {
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const finish = (error?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', abort);
        generationSignal.removeEventListener('abort', abort);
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
      generationSignal.addEventListener('abort', abort, { once: true });
      if (signal?.aborted || generationSignal.aborted) abort();
    });
  }
  if (signal?.aborted || generationSignal.aborted || performance.now() >= deadline) {
    // Admission was handed to this waiter. If it cannot consume the free slot,
    // pass that wake-up on rather than strand the next waiter until its deadline.
    workerWaiters[0]?.();
    if (signal?.aborted || generationSignal.aborted) throw new DOMException('Codemode aborted before starting.', 'AbortError');
    throw new Error('Codemode worker admission timed out.');
  }
  workers++;
  return () => { workers--; workerWaiters[0]?.(); };
}

/** Wait inside Codemode without exposing a general timer/event-loop API. */
function sleepForCodemode(
  msValue: unknown,
  signal: AbortSignal | undefined,
  execSignal: AbortSignal,
  deadline: number,
): Promise<void> {
  const ms = typeof msValue === 'number' ? msValue : Number(msValue);
  const maxDelay = 2_147_483_647;
  if (!Number.isFinite(ms) || ms < 0 || ms > maxDelay) {
    throw new Error(`sleep(ms) expects a duration from 0 to ${maxDelay} milliseconds.`);
  }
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
      execSignal.removeEventListener('abort', abort);
      if (error !== undefined) reject(error);
      else resolve();
    };
    if (signal?.aborted || execSignal.aborted) return abort();
    const remaining = deadline - performance.now();
    if (remaining <= 0) return finish(new Error('Codemode sleep exceeded its deadline.'));
    signal?.addEventListener('abort', abort, { once: true });
    execSignal.addEventListener('abort', abort, { once: true });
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

function argsOf(value: unknown): unknown[] {
  if (!Array.isArray(value)) throw new Error('Expected function arguments.');
  return value;
}

function hasNativeWrite(tools: readonly ToolInfo[]): boolean {
  return tools.some(tool => tool.name === 'write' && tool.sourceInfo?.source === 'builtin');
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
function modelGlobals(ctx: ExtensionToolContext, config: HarnessConfig, addUsage: (usage: Usage | undefined) => void): CodemodeTool[] {
  const registry = ctx.modelRegistry;
  let active = 0;
  const waiting: (() => void)[] = [];
  const admit = async () => {
    if (active < 4) { active++; return; }
    await new Promise<void>((resolve) => waiting.push(resolve));
  };
  const release = () => { const next = waiting.shift(); if (next) next(); else active--; };
  return [
    { name: 'models.getDefaults', spread: true, execute(value) {
      const [type] = argsOf(value);
      if (type !== 'classifier' && type !== 'image') throw new Error('Expected classifier or image.');
      return config[type].models.map(({ provider, id }) => ({ provider, id }));
    } },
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
            for (const [key, val] of Object.entries(options)) {
              if (key !== 'aspectRatio' && key !== 'size') {
                throw new Error(`models.generateImages() does not accept options.${key}.`);
              }
              if (typeof val !== 'string' || val.trim().length === 0) {
                throw new Error(`models.generateImages() options.${key} must be a non-empty string.`);
              }
              imageOptions[key] = val.trim();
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

function buildCodemodeDescription(): string {
  return `${CODEMODE_DESCRIPTION}\n${codemodeModels}\n${codemodeScope}\n${codemodeWorkflowReuse}`
    .split('\n')
    .filter((line) => !/\bsearchTools\b/.test(line))
    .join('\n');
}

/**
 * Remove the inlined declaration block of each no-schema tool from the Codemode
 * directory, keeping its heading and original description only.
 *
 * A manually activated tool may have no discovery memory. Keeping the name
 * and description here lets the model find it in either execution mode. The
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
  // Pi prefixes the first ungrouped heading with one newline, subsequent
  // entries with a blank line. Preserve the prefix outside the entry.
  const starts: number[] = [0];
  if (description.startsWith('\n### ')) starts.push(1);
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
    if (match === null) { parts.push(block); continue; }
    // Pi includes the original name in parentheses when the identifier differs.
    const name = match[2] ?? match[1]!;
    if (!withheld.has(name)) { parts.push(block); continue; }
    const guidance = (guidelines.get(name) ?? [])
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
 * `describe()`. One plain line keeps that catalog small; the parameter schema
 * and prompt guidelines stay in the full declaration.
 */
function summary(tool: AgentTool): string {
  const line = (tool.description ?? '').split(/\r?\n/).map((part) => part.trim()).find((part) => part !== '') ?? '';
  return line.length > 200 ? `${line.slice(0, 199)}…` : line;
}

function preparePresetModules(workspaceCwd?: string): ModuleRegistry {
  const agentModules = path.join(getAgentDir(), 'codemode-modules');
  const packageModules = path.join(harnessPackageDir, 'codemode-modules');
  const moduleRegistry = new ModuleRegistry({
    ...(workspaceCwd === undefined ? {} : { workspaceRoot: workspaceCwd, cwd: workspaceCwd }),
    agentDir: agentModules,
    packageDir: packageModules,
  });
  moduleRegistry.registerDirectory(packageModules, 'package');
  moduleRegistry.registerDirectory(agentModules, 'agent');
  return moduleRegistry;
}

function matchingPendingNames(catalog: DiscoveryCatalog, rawName: string): string[] {
  const exactLower = rawName.trim().toLowerCase();
  const keys = new Set(resourceNameKeys(rawName));
  const wanted: string[] = [];
  for (const ns of catalog.namespaces) {
    if (ns.pending !== true) continue;
    const nsKeys = [ns.name, ...(ns.aliases ?? [])].flatMap(resourceNameKeys);
    const matches = nsKeys.some(
      (key) => keys.has(key)
        || exactLower.startsWith(`${key}.`)
        || [...keys].some((candidate) => candidate.startsWith(`${key}__`)),
    );
    if (matches) wanted.push(ns.name);
  }
  return wanted;
}

async function waitForPendingEntries(
  entries: readonly PendingNamespace[],
  callSignal: AbortSignal | undefined,
  execSignal: AbortSignal,
  deadline: number,
): Promise<readonly PromiseSettledResult<void>[] | undefined> {
  if (entries.length === 0) return [];
  if (callSignal?.aborted || execSignal.aborted) {
    throw new DOMException('Codemode pending wait aborted.', 'AbortError');
  }
  const remaining = deadline - performance.now();
  if (remaining <= 0) {
    throw new Error('Codemode pending namespace wait exceeded deadline.');
  }
  const waitMs = Math.min(PENDING_WAIT_MS, remaining);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  try {
    const abortPromise = new Promise<never>((_resolve, reject) => {
      onAbort = () => reject(new DOMException('Codemode pending wait aborted.', 'AbortError'));
      callSignal?.addEventListener('abort', onAbort, { once: true });
      execSignal.addEventListener('abort', onAbort, { once: true });
    });
    const waitPromise = Promise.race([
      Promise.allSettled(entries.map((entry) => entry.ready)),
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), waitMs);
      }),
    ]);
    return await Promise.race([waitPromise, abortPromise]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (onAbort !== undefined) {
      callSignal?.removeEventListener('abort', onAbort);
      execSignal.removeEventListener('abort', onAbort);
    }
  }
}

/**
 * Harness-owned Codemode host.
 *
 * Registers the `codemode` tool directly via `pi.registerTool`, drives
 * `sections.codemode` and `prepareLoadout` from `ToolSurface`, enforces
 * deterministic resource-name priority across core tools, modules, extension
 * tools and MCP servers, and exposes active invocation tracking + generation
 * fencing so top-level vs nested boundaries are enforceable.
 */
export function installCapabilityCodemode(
  pi: ExtensionAPI,
  permitsFor: (ctx: ExtensionToolContext) => (name: string) => boolean,
  permitsDeclarationFor: () => (name: string) => boolean,
  configFor: HarnessConfigProvider = () => DEFAULT_HARNESS_CONFIG,
  pendingAllowedFor: (ctx: ExtensionContext) => (server: string) => boolean = () => () => true,
  pendingToolAllowedFor: (ctx: ExtensionToolContext) => (name: string, server: string) => boolean = (ctx) => (_name, server) => pendingAllowedFor(ctx)(server),
): CapabilityCodemodePort {
  let hiddenDeclarations = new Set<string>();
  // Keep only names from the current loadout. Calls must not rescan module
  // directories or retain executable tools, module sources or SDK contexts.
  let shadowed: ReadonlySet<string> = new Set();
  let preserveCustomPrompt = false;
  let currentContext: ExtensionContext | undefined;
  let generation = 0;
  const generationAbortControllers = new Set<AbortController>();
  const activeCodemodeCalls = new Set<string>();

  const invalidateGeneration = (): void => {
    generation += 1;
    const error = new DOMException('Codemode session generation changed.', 'AbortError');
    for (const controller of generationAbortControllers) controller.abort(error);
    generationAbortControllers.clear();
  };

  pi.on('session_start', (_event, ctx) => { currentContext = ctx; });
  pi.on('session_before_switch', invalidateGeneration);
  pi.on('session_before_fork', invalidateGeneration);
  pi.on('session_before_tree', invalidateGeneration);
  pi.on('session_shutdown', () => {
    invalidateGeneration();
    currentContext = undefined;
  });

  const branchOf = (): readonly unknown[] | null => {
    const manager = currentContext?.sessionManager;
    return manager === undefined || typeof manager.getBranch !== 'function' ? null : manager.getBranch();
  };

  const sessionCatalog = (
    active: ReadonlySet<string>,
    admits: (name: string) => boolean,
    pendingAllowed: ((server: string) => boolean) | undefined,
    codemodeMode: 'on' | 'only',
    registered = pi.getAllTools(),
  ) => buildCodemodeCatalog({
    registered, active, admits, codemodeMode,
    ledger: mcpSurfaceLedger(pi),
    modules: preparePresetModules().list(),
    pending: pendingAllowed === undefined ? [] : filterPendingNamespaces(
      pi.getPendingNamespaces?.() ?? [], admits, pendingAllowed,
    ),
  });

  const computeWithheld = (
    branch: readonly unknown[] | null,
    codemodeUsable: boolean,
    tools: readonly { readonly name: string; readonly exposure?: string | undefined; readonly namespace?: { readonly name: string; readonly aliases?: readonly string[] } | undefined }[],
    excluded: ReadonlySet<string>,
  ): ReadonlySet<string> => {
    const config = currentContext ? configFor(currentContext) : DEFAULT_HARNESS_CONFIG;
    const view = createToolAccessView(pi, branch, tools);
    const plan = planNoSchema({
      codemodeUsable,
      refs: config.capability.lazySchemas,
      selection: { mode: view.schemaMode, moduleDefault: view.moduleDefault },
      tools,
      shadowed: excluded,
    });
    return plan.withheld;
  };

  pi.registerTool({
    name: 'codemode',
    label: 'codemode',
    exposure: 'model-only',
    defaultActive: false,
    description: buildCodemodeDescription(),
    promptSnippet: 'Run JavaScript that calls other tools',
    promptGuidelines: [
      'Use codemode to batch independent tool calls (Promise.allSettled), chain them, or filter large output, instead of many separate calls.',
    ],
    parameters: CODEMODE_PARAMETERS,
    constrainedSampling: { type: 'grammar', variants: { openai_lark: CODEMODE_SOURCE_GRAMMAR } },
    reachesTools: () => [],
    ...codemodeRenderers,
    prepareLoadout(loadout) {
      const branch = branchOf();
      const active = new Set(loadout.declared.map((tool) => tool.name));
      const admits = permitsDeclarationFor();
      const effectiveMode = effectiveCodemodeMode(branch, pi.getSettings?.()?.codemode?.mode);
      const ledger = mcpSurfaceLedger(pi);
      const catalog = loadout.registered.map((tool) => ({
        name: tool.name,
        exposure: loadout.getExposure(tool.name),
        namespace: loadout.getNamespace(tool.name),
      }));
      // Pi still reports the previous active set inside this hook. Include
      // every incoming declaration, including script-only namespace owners.
      const snapshot = sessionCatalog(active, admits,
        currentContext === undefined ? undefined : pendingAllowedFor(currentContext), effectiveMode);
      const codemodeActive = active.has('codemode');
      const lazy = computeWithheld(branch, codemodeActive && admits('codemode'), catalog, snapshot.shadowedTools);
      const hidden: string[] = [];
      const descriptions: Record<string, string> = {};
      for (const tool of loadout.declared) {
        const surface = resolveEffectiveToolSurface(
          {
            name: tool.name,
            exposure: loadout.getExposure(tool.name),
            namespace: loadout.getNamespace(tool.name),
          },
          {
            ledger,
            codemodeActive,
            codemodeMode: effectiveMode,
            schemaWithheld: lazy.has(tool.name),
            shadowed: snapshot.shadowedTools.has(tool.name),
          },
        );
        if (!surface.direct || surface.schema === 'on-demand') {
          hidden.push(tool.name);
          continue;
        }
        if (effectiveMode !== 'only' && surface.codemode && admits(tool.name)) {
          const output = describeToolOutput(tool.name, (tool.outputSchema ?? { type: 'string' }) as CodemodeJsonSchema);
          if (output !== undefined) {
            descriptions[tool.name] = `${tool.description.trim()}\n\nCodemode: \`tools.${toCodemodeIdentifier(tool.name)}(args)\` resolves to ${output}.`;
          }
        }
      }
      shadowed = snapshot.shadowedTools;
      hiddenDeclarations = new Set(hidden);
      if (hidden.length === 0 && Object.keys(descriptions).length === 0) return undefined;
      return {
        ...(hidden.length === 0 ? {} : { hiddenDeclarations: hidden }),
        ...(Object.keys(descriptions).length === 0 ? {} : { descriptions }),
      };
    },
    async execute(toolCallId, input, signal, onUpdate, ctx): Promise<AgentToolResult<CodemodeRenderableDetails>> {
      const expectedGeneration = generation;
      const generationController = new AbortController();
      generationAbortControllers.add(generationController);
      if (generation !== expectedGeneration) {
        generationController.abort(new DOMException('Codemode session generation changed.', 'AbortError'));
      }
      const execController = new AbortController();
      const onGenAbort = () => execController.abort(generationController.signal.reason);
      generationController.signal.addEventListener('abort', onGenAbort, { once: true });
      let callerListenerAttached = false;
      const onCallerAbort = () => execController.abort(signal?.reason ?? new DOMException('Codemode execution was aborted.', 'AbortError'));

      try {
        const config = configFor(ctx);
        const started = performance.now();
        const parsed = parseCodemodeSource(input.code);
        const moduleSpecifiers = staticModuleSpecifiers(parsed.code);
        const deadline = parsed.options.timeoutMs === undefined ? Infinity : started + parsed.options.timeoutMs;
        const sessionCwd = typeof ctx.cwd === 'string' && ctx.cwd.length > 0 ? ctx.cwd : undefined;
        if (sessionCwd === undefined && moduleSpecifiers.some((specifier) => specifier.startsWith('.'))) {
          throw new Error('Codemode workspace modules require a session cwd.');
        }
        const moduleRegistry = preparePresetModules(sessionCwd);
        const modules = moduleRegistry.list();

        const catalogInputs = () => {
          const active = new Set(pi.getActiveTools());
          const admits = permitsFor(ctx);
          const branch = ctx.sessionManager.getBranch();
          return {
            registered: pi.getAllTools(), active, admits, branch, modules,
            ledger: mcpSurfaceLedger(pi),
            codemodeMode: effectiveCodemodeMode(branch, pi.getSettings?.()?.codemode?.mode),
            pending: filterPendingNamespaces(pi.getPendingNamespaces?.() ?? [], admits, pendingAllowedFor(ctx)),
          };
        };
        // Pi exposes inactive deferred members through ctx.tools even before
        // their pending namespace settles. Keep only active tools in the snapshot.
        const scriptInputs = () => {
          const inputs = catalogInputs();
          return { ...inputs, tools: ctx.tools.filter((tool) => inputs.active.has(tool.name)) };
        };
        const dependencyContext = ({ registered, active, admits, branch, ledger, codemodeMode, pending }: ReturnType<typeof catalogInputs>) => ({
          host: pi, registered, active, admits, branch,
          preview(names: ReadonlySet<string>, waiting?: ReadonlyMap<PendingNamespace, ModuleRequirement>) {
            // The ordinary pending catalog requires a previously loaded container.
            // Preview first selections too, without publishing them to the sandbox.
            const catalog = buildCodemodeCatalog({
              registered, modules, ledger, codemodeMode,
              pending: waiting?.size ? [...new Set([...pending, ...waiting.keys()])] : pending,
              active: new Set([...active, ...names]), admits: (name) => names.has(name) || admits(name),
            });
            if (waiting?.size) {
              const permitted = new Set(catalog.permittedPending);
              for (const [entry, site] of waiting) {
                if (!permitted.has(entry)) throw dependencyError(site, 'MCP namespace shadowed in Codemode');
              }
            }
            return new Set(catalog.visibleTools.map((tool) => tool.name));
          },
        });

        let initial = scriptInputs();
        let snapshot = buildCodemodeCatalog(initial);
        // Named imports must win their claims before their source can request tools.
        moduleRegistry.restrictNamedModules(snapshot.modules);
        const plan = moduleSpecifiers.length ? moduleRegistry.prepareMany(moduleSpecifiers) : undefined;
        if (plan?.requirements.length) {
          const checkCurrent = () => {
            if (generation !== expectedGeneration || signal?.aborted || execController.signal.aborted) {
              throw new DOMException('Codemode module preparation aborted.', 'AbortError');
            }
            if (performance.now() >= deadline) throw new Error('Codemode module preparation exceeded deadline.');
          };
          const workspace = plan.modules.some(({ descriptor }) => descriptor.kind === 'workspace');
          const prepare = (inputs: ReturnType<typeof catalogInputs>, pending: readonly PendingNamespace[]) => {
            checkCurrent();
            const context = dependencyContext(inputs);
            const selection = planModuleDependencies(context, plan.requirements, pending, !workspace || ctx.isProjectTrusted());
            return { context, selection };
          };
          let batch = prepare(initial, pi.getPendingNamespaces?.() ?? []);
          const waiting = [...batch.selection.waiting];
          if (waiting.length) {
            const results = await waitForPendingEntries(waiting.map(([entry]) => entry), signal, execController.signal, deadline);
            checkCurrent();
            if (!results) throw dependencyError(waiting[0]![1], 'MCP readiness timed out');
            const failed = results.findIndex((result) => result.status === 'rejected');
            if (failed >= 0) throw dependencyError(waiting[failed]![1], 'MCP connection failed');
            // A reconnect can replace the attempt. Recheck the live registry,
            // trust, scope and branch without carrying a stale selection forward.
            const settled = new Set(waiting.map(([entry]) => entry));
            const current = (pi.getPendingNamespaces?.() ?? []).filter((entry) => !settled.has(entry));
            batch = prepare(catalogInputs(), current);
            const replacement = batch.selection.waiting.values().next().value;
            if (replacement) throw dependencyError(replacement, 'MCP connection changed during preparation');
          }
          checkCurrent();
          activateModuleDependencies(batch.context, batch.selection, configFor(ctx).capability.lazySchemas);
          initial = scriptInputs();
          snapshot = buildCodemodeCatalog(initial);
          const callable = new Set(snapshot.visibleTools.map(({ name }) => name));
          for (const [name, site] of batch.selection.selected) {
            if (!callable.has(name)) throw dependencyError(site, 'tool unavailable after activation; recorded selections are retained');
          }
        }
        const { active: initialActive, registered: initialRegistered, tools: initialCtxTools } = initial;
        const script = plan ? injectModuleRuntime(parsed.code, plan) : parsed.code;
        const pendingOutcomes = new Map<string, { readonly ok: true } | { readonly ok: false; readonly reason: string }>();
        const permittedPending = snapshot.permittedPending;
        const permittedPendingNames = permittedPending.map((p) => p.namespace.name);
        for (const entry of permittedPending) {
          entry.ready.then(
            () => {
              pendingOutcomes.set(entry.namespace.name, { ok: true });
            },
            (error) => {
              pendingOutcomes.set(entry.namespace.name, {
                ok: false,
                reason: error instanceof Error ? error.message : String(error),
              });
            },
          );
        }
        let builtAtSettled = 0;
        const currentSnapshot = () => {
          if (builtAtSettled !== pendingOutcomes.size) {
            // Read live definitions only for namespaces admitted at script start.
            // Unrelated activations belong to the next call.
            const ready = pi.getAllTools().filter((info) => !initialActive.has(info.name)
              && info.namespace !== undefined && pendingOutcomes.get(info.namespace.name)?.ok === true);
            const readyNames = new Set(ready.map((info) => info.name));
            snapshot = buildCodemodeCatalog({
              ...initial,
              registered: [...initialRegistered, ...ready],
              tools: [...initialCtxTools, ...ctx.tools.filter((tool) => readyNames.has(tool.name))],
              ready: { names: readyNames, allows: pendingToolAllowedFor(ctx) },
              pending: permittedPending.filter((entry) => !pendingOutcomes.has(entry.namespace.name)),
            });
            builtAtSettled = pendingOutcomes.size;
          }
          return snapshot;
        };
        const sandboxTools = snapshot.visibleTools.flatMap((entry) => entry.tool === undefined ? [] : [entry.tool]);
        const startedWithWrite = sandboxTools.some(tool => tool.name === 'write') && hasNativeWrite(initialRegistered);

        const calls: { id: string; name: string; args: string; status: 'running' | CodemodeNestedCallStatus; durationMs?: number; error?: string }[] = [];
        const publish = () => onUpdate?.({
          content: [],
          details: { calls: calls.map((call): CodemodeProgressCall => ({ ...call })) },
        });
        let usage: Usage | undefined;
        const addUsage = (next: Usage | undefined) => {
          if (!next) return;
          usage = combineModelUsage(usage, next);
        };
        const runNestedToolCall = async (
          row: (typeof calls)[number],
          tool: AgentTool,
          args: unknown,
          nestedSignal: AbortSignal,
          callStartedAt: number,
        ): Promise<unknown> => {
          if (generation !== expectedGeneration || execController.signal.aborted) {
            throw new DOMException('Codemode execution was invalidated.', 'AbortError');
          }
          row.name = tool.name;
          try {
            const outcome = await ctx.executeTool(tool.name, args, { signal: nestedSignal });
            row.id = outcome.toolCall.id;
            row.status = outcome.isError ? 'error' : 'ok';
            if (tool.outputSchema && outcome.result.structuredContent !== undefined) return outcome.result.structuredContent;
            const text = textOf(outcome.result);
            if (outcome.isError) throw new Error(text || `Tool ${tool.name} failed.`);
            return text;
          } catch (error) {
            row.status = nestedSignal.aborted || execController.signal.aborted ? 'cancelled' : 'error';
            row.error = (error instanceof Error ? error.message : String(error)).slice(0, 500);
            throw error;
          } finally {
            row.durationMs = performance.now() - callStartedAt;
            publish();
          }
        };

        const pendingUnavailableMessage = (name: string, entry: PendingNamespace, snap: typeof snapshot): string => {
          const nsName = entry.namespace.name;
          const outcome = pendingOutcomes.get(nsName);
          if (outcome === undefined) {
            return `Tool "${name}" is not available: ${nsName} is still connecting after a minute`;
          }
          if (!outcome.ok) {
            return `Tool "${name}" is not available: ${nsName} failed to connect: ${outcome.reason}`;
          }
          const members = snap.visibleTools
            .filter((tool) => tool.tool !== undefined
              && (tool.namespace?.name === nsName || tool.name.startsWith(`${nsName}__`)))
            .map((tool) => tool.name);
          if (members.length === 0) return `Tool "${name}" is not available: ${nsName} has no tools`;
          const listed = members.slice(0, MISSING_TOOL_LIST).join(', ') + (members.length > MISSING_TOOL_LIST ? ', ...' : '');
          return `Tool "${name}" is not available: ${nsName} has no such tool. Its tools: ${listed}`;
        };

        let reservation: (() => void) | undefined = await reserveWorker(
          signal,
          generationController.signal,
          Math.min(deadline, started + 60_000),
        );
        if (signal?.aborted) onCallerAbort();
        else if (signal) {
          signal.addEventListener('abort', onCallerAbort, { once: true });
          callerListenerAttached = true;
        }
        if (generation !== expectedGeneration) onGenAbort();
        let sandbox: CodemodeSandbox | undefined;
        activeCodemodeCalls.add(toolCallId);
        try {
          sandbox = new CodemodeSandbox({
            timeoutMs: Math.max(1, deadline - performance.now()),
            memoryLimitBytes: config.codemode.memoryLimitBytes,
            acquireWorker: () => {
              if (!reservation) throw new Error('Codemode worker reservation was already consumed.');
              const release = reservation;
              reservation = undefined;
              return release;
            },
            tools: sandboxTools.map((tool) => ({
              ...declaration(tool),
              description: summary(tool),
              async execute(args, { signal: nestedSignal }) {
                const callStartedAt = performance.now();
                const row: (typeof calls)[number] = {
                  id: `${toolCallId}/?`,
                  name: tool.name,
                  args: (JSON.stringify(args) ?? 'undefined').slice(0, 200),
                  status: 'running',
                };
                calls.push(row);
                publish();
                return runNestedToolCall(row, tool, args, nestedSignal, callStartedAt);
              },
            })),
            globals: [
              {
                name: 'api',
                spread: true,
                async execute(value, { signal: callSignal }) {
                  const args = argsOf(value);
                  const pendingNames = namedNamespaces(currentSnapshot().discoveryCatalog, 'api', args)
                    .filter((ns) => ns.pending === true)
                    .map((ns) => ns.name);
                  const entries = permittedPending.filter((p) => pendingNames.includes(p.namespace.name));
                  await waitForPendingEntries(entries, callSignal, execController.signal, deadline);
                  if (generation !== expectedGeneration || execController.signal.aborted) {
                    throw new DOMException('Codemode execution was invalidated.', 'AbortError');
                  }
                  const snap = currentSnapshot();
                  const modules = snap.modules;
                  const moduleText = (mod: ModuleDescriptor): string =>
                    `// module (${mod.kind})${mod.description ? ` — ${mod.description}` : ''}\nimportModule(${JSON.stringify(mod.id)})`;
                  const moduleMatches = (query: string): readonly ModuleDescriptor[] => {
                    const normalized = query.toLocaleLowerCase();
                    return modules.filter((mod) =>
                      mod.id.toLocaleLowerCase().includes(normalized)
                      || mod.kind.toLocaleLowerCase().includes(normalized)
                      || (mod.description?.toLocaleLowerCase().includes(normalized) ?? false),
                    );
                  };
                  const results = args.map((argument) => {
                    if (typeof argument === 'string') {
                      const claimed = lookupClaimed(snap.claimed, argument);
                      if (claimed?.kind === 'module') return moduleText(claimed.module);
                      // Pi's fuzzy discovery removes the mcp__ prefix. An exact
                      // catalog match must not also return an unrelated peer.
                      if (claimed?.kind === 'tool') {
                        const namespaces = snap.discoveryCatalog.namespaces.filter((ns) => ns.name === claimed.tool.namespace);
                        return discover({ tools: [claimed.tool], namespaces }, 'api', [claimed.owner]);
                      }
                      return discover(snap.discoveryCatalog, 'api', [argument]);
                    }
                    const query = argument !== null && typeof argument === 'object' && !('namespace' in argument)
                      ? (argument as { query?: unknown }).query
                      : undefined;
                    if (typeof query === 'string' && query.trim() !== '') {
                      const matches = moduleMatches(query);
                      const discovered = discover(snap.discoveryCatalog, 'api', [argument]);
                      if (matches.length === 0) return discovered;
                      const moduleResult = `// module matches for ${JSON.stringify(query)}\n${matches.map(moduleText).join('\n')}`;
                      const discoveredText = String(discovered);
                      return /nothing matches/.test(discoveredText) ? moduleResult : `${discoveredText}\n\n${moduleResult}`;
                    }
                    return discover(snap.discoveryCatalog, 'api', [argument]);
                  });
                  return results.join('\n\n');
                },
              },
              {
                name: 'describe',
                spread: true,
                async execute(value, { signal: callSignal }) {
                  const rawName = argsOf(value)[0];
                  if (typeof rawName !== 'string' || rawName.trim() === '') return undefined;
                  const pendingNames = matchingPendingNames(currentSnapshot().discoveryCatalog, rawName);
                  const entries = permittedPending.filter((p) => pendingNames.includes(p.namespace.name));
                  await waitForPendingEntries(entries, callSignal, execController.signal, deadline);
                  if (generation !== expectedGeneration || execController.signal.aborted) {
                    throw new DOMException('Codemode execution was invalidated.', 'AbortError');
                  }
                  const entry = lookupClaimed(currentSnapshot().claimed, rawName);
                  if (!entry) return undefined;
                  switch (entry.kind) {
                    case 'tool':
                      return { kind: 'tool', name: entry.owner, declaration: renderToolSample(entry.tool) };
                    case 'namespace':
                      return { kind: 'namespace', name: entry.namespace.name, namespace: entry.namespace, tools: [...entry.tools] };
                    case 'module':
                      return {
                        kind: 'module',
                        name: entry.module.id,
                        sourceKind: entry.module.kind,
                        ...(entry.module.description ? { description: entry.module.description } : {}),
                      };
                  }
                },
              },
              {
                name: 'sleep',
                spread: true,
                async execute(value, { signal: sleepSignal }) {
                  const [ms] = argsOf(value);
                  await sleepForCodemode(ms, sleepSignal, execController.signal, deadline);
                  return undefined;
                },
              },
              {
                name: 'saveImage',
                spread: true,
                execute(value, { signal: saveSignal }) {
                  execController.signal.throwIfAborted();
                  if (performance.now() >= deadline) throw new Error('saveImage() exceeded the script deadline.');
                  // This is a host operation, not a nested text write. Never derive
                  // local filesystem authority from a replacement tool named write.
                  if (!startedWithWrite || !pi.getActiveTools().includes('write') || !hasNativeWrite(pi.getAllTools())
                      || !ctx.tools.some(tool => tool.name === 'write') || !permitsFor(ctx)('write')) {
                    throw new Error('saveImage() requires the built-in write tool to be available to this script.');
                  }
                  if (sessionCwd === undefined) throw new Error('saveImage() requires a session cwd.');
                  const [target, block] = argsOf(value);
                  return saveImage(sessionCwd, target, block, saveSignal);
                },
              },
              ...modelGlobals(ctx, config, addUsage),
            ],
          });

          const result = await sandbox.execute(script, {
            signal: execController.signal,
            store: readStore(ctx),
            pendingNamespaces: permittedPendingNames,
            executePending: async (name, args, { signal: callSignal }) => {
              const pendingName = pendingNamespaceOf(name, permittedPendingNames);
              const entry = pendingName === undefined
                ? undefined
                : permittedPending.find((candidate) => candidate.namespace.name === pendingName);
              const callStartedAt = performance.now();
              const row: (typeof calls)[number] = {
                id: `${toolCallId}/?`,
                name,
                args: (JSON.stringify(args) ?? 'undefined').slice(0, 200),
                status: 'running',
              };
              calls.push(row);
              publish();
              let tool: AgentTool | undefined;
              try {
                if (entry === undefined) throw new Error(`Tool "${name}" is not available.`);
                await waitForPendingEntries([entry], callSignal, execController.signal, deadline);
                if (generation !== expectedGeneration || execController.signal.aborted) {
                  throw new DOMException('Codemode execution was invalidated.', 'AbortError');
                }
                const snap = currentSnapshot();
                const candidates = snap.visibleTools.flatMap((candidate) =>
                  candidate.tool !== undefined
                  && (candidate.namespace?.name === entry.namespace.name || candidate.name.startsWith(`${entry.namespace.name}__`))
                    ? [candidate.tool]
                    : []);
                tool = findToolNamed(candidates, name);
                if (!tool) throw new Error(pendingUnavailableMessage(name, entry, snap));
              } catch (error) {
                row.durationMs = performance.now() - callStartedAt;
                row.status = callSignal.aborted || execController.signal.aborted ? 'cancelled' : 'error';
                row.error = (error instanceof Error ? error.message : String(error)).slice(0, 500);
                publish();
                throw error;
              }
              return runNestedToolCall(row, tool, args, callSignal, callStartedAt);
            },
          });

          if (
            result.ok
            && generation === expectedGeneration
            && !execController.signal.aborted
            && (Object.keys(result.storeWrites.set).length > 0 || result.storeWrites.delete.length > 0)
          ) {
            pi.appendEntry(STORE, result.storeWrites);
          }

          const output = result.output.filter((item) => item.type === 'text').map((item) => item.text);
          if (result.ok && result.value !== undefined) {
            output.push(typeof result.value === 'string' ? result.value : JSON.stringify(result.value));
          }
          if (!result.ok) {
            const { kind, message, stack } = result.error;
            output.push(`Script error: ${message}`);
            if (plan && kind === 'script' && stack?.includes('harness-module:') && generation === expectedGeneration && !execController.signal.aborted) {
              const lookup = /^tools\.([\w$.]+) does not exist\./.exec(message)?.[1];
              if (lookup) {
                const hint = inactiveDependencyHint(dependencyContext(catalogInputs()), lookup.replaceAll('.', '__'));
                if (hint) output.push(hint);
              }
            }
            // Pi prefixes guest stacks with the error name and message. Only
            // expose guest frames, never host sandbox diagnostics.
            if (kind === 'script' && stack) {
              const frames = stack.split('\n').filter((line) => /^\s+at /.test(line));
              if (frames.length > 0) output.push(frames.join('\n'));
            }
          }
          let text = output.join('\n');
          const maxOutputTokens = parsed.options.maxOutputTokens ?? config.codemode.defaultMaxOutputTokens;
          const maxBytes = Math.min(Number.MAX_SAFE_INTEGER, Math.max(1, maxOutputTokens * 4));
          const clipped = clipText(text, { maxLines: DEFAULT_MAX_LINES, maxBytes }, 'head-tail');
          let fullOutputPath: string | undefined;
          if (clipped.truncated) {
            fullOutputPath = path.join(await mkdtemp(path.join(tmpdir(), 'pi-codemode-')), 'output.txt');
            await writeFile(fullOutputPath, text, { mode: 0o600 });
            text = `${clipped.text}\n\n[Full output: ${fullOutputPath}]`;
          }

          // Keep the path next to its image, outside the clipped script text.
          const images = await displayImages(result.output.filter(item => item.type === 'image'), execController.signal);
          return {
            content: [
              {
                type: 'text' as const,
                text: `Script ${result.ok ? 'completed' : 'failed'}\nWall time ${((performance.now() - started) / 1000).toFixed(3)} seconds\nOutput:\n${text}`,
              },
              ...images,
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
            ...(usage ? { usage } : {}),
            ...(result.ok ? {} : { isError: true }),
          };
        } finally {
          activeCodemodeCalls.delete(toolCallId);
          try { await sandbox?.close(); } finally { reservation?.(); }
        }
      } finally {
        if (callerListenerAttached) signal?.removeEventListener('abort', onCallerAbort);
        generationController.signal.removeEventListener('abort', onGenAbort);
        generationAbortControllers.delete(generationController);
      }
    },
  });

  pi.on('before_agent_start', (event, ctx) => {
    currentContext = ctx;
    preserveCustomPrompt = event.systemPromptOptions.customPrompt !== undefined
      || event.systemPromptOptions.forceSystemPrompt !== undefined;
    if (preserveCustomPrompt) return;

    const sections = (event.systemPromptOptions.sections ??= {}) as Record<string, string | undefined>;
    const active = new Set(pi.getActiveTools());
    if (!active.has('codemode')) {
      delete sections['codemode'];
      return;
    }

    const branch = branchOf();
    const allTools = pi.getAllTools();
    const mode = effectiveCodemodeMode(branch, pi.getSettings?.()?.codemode?.mode);
    const admits = permitsDeclarationFor();
    const snapshot = sessionCatalog(active, admits, pendingAllowedFor(ctx), mode, allTools);
    // Guidance is assembled before Pi reapplies the loadout for this request.
    shadowed = snapshot.shadowedTools;
    const lazy = computeWithheld(branch, admits('codemode'), allTools, shadowed);
    const promptCatalog = promptCodemodeCatalog(snapshot, lazy);
    const rendered = codemodeSection(promptCatalog.catalog, Number.MAX_SAFE_INTEGER, promptCatalog.inline);
    const section = rendered === undefined
      ? undefined
      : withoutWithheldDeclarations(rendered, lazy, promptCatalog.guidelines);
    if (section === undefined) {
      delete sections['codemode'];
    } else {
      sections['codemode'] = section;
    }
  });

  return {
    shadowedTools: () => shadowed,
    previewLazyTools: (active, admits, pendingAllowed) => {
      const mode = effectiveCodemodeMode(branchOf(), pi.getSettings?.()?.codemode?.mode);
      const snapshot = sessionCatalog(active, admits, pendingAllowed, mode);
      return new Set(snapshot.visibleTools.map((tool) => tool.name));
    },
    declaredTools: () => {
      const active = pi.getActiveTools();
      const codemodeActive = active.includes('codemode');
      const branch = branchOf();
      const catalog = pi.getAllTools();
      const lazy = computeWithheld(branch, codemodeActive && permitsDeclarationFor()('codemode'), catalog, shadowed);
      const mode = effectiveCodemodeMode(branch, pi.getSettings?.()?.codemode?.mode);
      const ledger = mcpSurfaceLedger(pi);
      const byName = new Map(catalog.map((tool) => [tool.name, tool]));
      return new Set(active.filter((name) => {
        const registered = byName.get(name);
        if (registered === undefined) {
          return !codemodeActive || !hiddenDeclarations.has(name);
        }
        const surface = resolveEffectiveToolSurface(registered, {
          ledger,
          codemodeActive,
          codemodeMode: mode,
          schemaWithheld: lazy.has(name),
          shadowed: codemodeActive && shadowed.has(name),
        });
        return surface.direct && surface.schema === 'inline';
      }));
    },
    isActiveCodemodeCall: (toolCallId: string | undefined): boolean =>
      toolCallId !== undefined && activeCodemodeCalls.has(toolCallId),
  };
}
