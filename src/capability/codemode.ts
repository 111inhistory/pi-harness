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
  type ToolNamespace,
} from '@earendil-works/pi-coding-agent';
import {
  CODEMODE_SOURCE_GRAMMAR,
  CodemodeSandbox,
  describeToolOutput,
  findToolNamed,
  parseCodemodeSource,
  pendingNamespaceOf,
  renderToolSample,
  toCodemodeIdentifier,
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
  type DiscoveryNamespace,
  type DiscoveryTool,
} from '@earendil-works/pi-codemode/discovery';
import type { AgentTool, AgentToolResult } from '@earendil-works/pi-agent-core';
import type { ClassifierContext, ImagesContext, ModelType, Usage } from '@earendil-works/pi-ai';
import { combineModelUsage } from '../model-usage.ts';
import { DEFAULT_HARNESS_CONFIG, type HarnessConfigProvider } from '../harness-config.ts';
import { promptString } from '../prompt-text.ts';
import { planNoSchema } from './lazy-schemas.ts';
import { effectiveCodemodeMode } from './codemode-mode.ts';
import { createToolAccessView } from './tool-access-view.ts';
import {
  mcpServerOrder,
  mcpSurfaceLedger,
  resolveEffectiveToolSurface,
  type McpSurfaceLedger,
} from './tool-surface.ts';
import { clipText } from '../text-output.ts';
import { ModuleRegistry, staticModuleSpecifiers, type ModuleDescriptor } from './module-loader.ts';
import { injectModuleRuntime } from './module-runtime.ts';
import {
  CODEMODE_PARAMETERS,
  codemodeRenderers,
  type CodemodeProgressCall,
  type CodemodeRenderableDetails,
} from './codemode-renderer.ts';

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

export interface CapabilityCodemodePort {
  readonly declaredTools: () => ReadonlySet<string>;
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

function declaration(tool: AgentTool, guidelines: readonly string[] = []): Omit<CodemodeTool, 'execute'> {
  return {
    name: tool.name,
    description: [tool.description, ...guidelines].join('\n'),
    inputSchema: tool.parameters as unknown as CodemodeJsonSchema,
    outputSchema: (tool.outputSchema as unknown as CodemodeJsonSchema | undefined) ?? { type: 'string' },
  };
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
  const base = `${CODEMODE_DESCRIPTION}\n\`models\`: classifiers and image generation via \`models.getAvailableOfType()\`, \`models.classify()\`, \`models.generateImages()\`.`;
  return `${base}\n${codemodeScope}\n${codemodeWorkflowReuse}`
    .split('\n')
    .filter((line) => !/\bsearchTools\b/.test(line))
    .join('\n');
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
 * `describe()`. One plain line keeps that catalog small; the parameter schema
 * and prompt guidelines stay in the full declaration.
 */
function summary(tool: AgentTool): string {
  const line = (tool.description ?? '').split(/\r?\n/).map((part) => part.trim()).find((part) => part !== '') ?? '';
  return line.length > 200 ? `${line.slice(0, 199)}…` : line;
}

function resourceNameKeys(name: string): readonly string[] {
  const trimmed = name.trim();
  if (trimmed === '') return [];
  const exactLower = trimmed.toLowerCase();
  const idLower = toCodemodeIdentifier(trimmed).toLowerCase();
  return exactLower === idLower ? [exactLower] : [exactLower, idLower];
}

function mcpServerNameOf(
  name: string,
  namespace?: { readonly name: string; readonly aliases?: readonly string[] },
): string {
  if (namespace?.aliases?.[0]) return namespace.aliases[0];
  if (namespace?.name.startsWith('mcp__')) return namespace.name.slice('mcp__'.length);
  if (name.startsWith('mcp__')) {
    const rest = name.slice('mcp__'.length);
    const sep = rest.indexOf('__');
    return sep > 0 ? rest.slice(0, sep) : rest;
  }
  return namespace?.name ?? name;
}

function isCoreTool(name: string, sourceInfo?: { readonly source?: string }): boolean {
  return sourceInfo?.source === 'builtin' || name === 'codemode' || name === 'capability';
}

function filterPendingNamespaces(
  pendingList: readonly PendingNamespace[],
  permits: (name: string) => boolean,
  pendingAllowed: (server: string) => boolean,
): readonly PendingNamespace[] {
  return pendingList.filter((pending) => {
    const names = [pending.namespace.name, ...(pending.namespace.aliases ?? [])];
    if (pending.namespace.name.startsWith('mcp__')) {
      return pendingAllowed(mcpServerNameOf(pending.namespace.name, pending.namespace));
    }
    return names.some((name) => permits(name));
  });
}

function scopedCodemodeSection(
  pi: ExtensionAPI,
  permits: (name: string) => boolean,
  active: ReadonlySet<string>,
  mode: 'on' | 'only',
  withheld: ReadonlySet<string>,
  ledger: McpSurfaceLedger | undefined,
  pendingAllowed: (server: string) => boolean,
): string | undefined {
  const registered = pi.getAllTools();
  const surfaces = new Map(registered.map((tool) => [
    tool.name,
    resolveEffectiveToolSurface(tool, {
      ledger,
      codemodeActive: true,
      codemodeMode: mode,
      schemaWithheld: withheld.has(tool.name),
    }),
  ]));
  const tools = registered.filter((tool) => {
    if (tool.name === 'codemode') return false;
    const surface = surfaces.get(tool.name)!;
    if (!surface.codemode) return false;
    if (!permits(tool.name) && !withheld.has(tool.name)) return false;
    return surface.discovery === 'namespace'
      || surface.discovery === 'search'
      || (surface.discovery === 'native' && !surface.direct && active.has(tool.name));
  });

  // Deterministic name reservation for sections.codemode: core -> extension -> MCP (config order).
  const claimed = new Set<string>();
  for (const tool of registered.filter((entry) => isCoreTool(entry.name, entry.sourceInfo)).sort((a, b) => a.name.localeCompare(b.name))) {
    for (const key of resourceNameKeys(tool.name)) claimed.add(key);
  }
  const admittedTools: typeof tools = [];
  const namespaces = new Map<string, DiscoveryNamespace>();
  const rejectedNamespaces = new Set<string>();
  const claimNamespace = (ns: ToolNamespace, pending = false): boolean => {
    if (namespaces.has(ns.name)) return true;
    if (rejectedNamespaces.has(ns.name)) return false;
    const keys = [ns.name, ...(ns.aliases ?? [])].flatMap(resourceNameKeys);
    if (keys.some((key) => claimed.has(key))) {
      rejectedNamespaces.add(ns.name);
      return false;
    }
    for (const key of keys) claimed.add(key);
    namespaces.set(ns.name, pending ? { ...ns, pending: true } : ns);
    return true;
  };

  const orderedTools = [...tools].sort((a, b) => {
    const aMcp = a.name.startsWith('mcp__');
    const bMcp = b.name.startsWith('mcp__');
    if (aMcp !== bMcp) return aMcp ? 1 : -1;
    if (!aMcp) return a.name.localeCompare(b.name);
    const aOrder = mcpServerOrder(ledger, mcpServerNameOf(a.name, a.namespace));
    const bOrder = mcpServerOrder(ledger, mcpServerNameOf(b.name, b.namespace));
    if (aOrder !== bOrder) return aOrder - bOrder;
    return a.name.localeCompare(b.name);
  });

  const pendingList = filterPendingNamespaces(pi.getPendingNamespaces?.() ?? [], permits, pendingAllowed);
  const mcpPending = pendingList
    .filter((entry) => entry.namespace.name.startsWith('mcp__'))
    .sort((a, b) => {
      const aSrv = mcpServerNameOf(a.namespace.name, a.namespace);
      const bSrv = mcpServerNameOf(b.namespace.name, b.namespace);
      const orderDiff = mcpServerOrder(ledger, aSrv) - mcpServerOrder(ledger, bSrv);
      return orderDiff !== 0 ? orderDiff : a.namespace.name.localeCompare(b.namespace.name);
    });
  const nonMcpPending = pendingList
    .filter((entry) => !entry.namespace.name.startsWith('mcp__'))
    .sort((a, b) => a.namespace.name.localeCompare(b.namespace.name));

  // Extension tools & non-MCP pending first, then MCP tools + MCP pending interleaved by config order.
  for (const tool of orderedTools.filter((entry) => !entry.name.startsWith('mcp__'))) {
    if (tool.namespace && !claimNamespace(tool.namespace)) continue;
    admittedTools.push(tool);
  }
  for (const pending of nonMcpPending) {
    claimNamespace(pending.namespace, true);
  }

  type McpItem =
    | { readonly kind: 'pending'; readonly order: number; readonly sortKey: string; readonly pending: PendingNamespace }
    | { readonly kind: 'tool'; readonly order: number; readonly sortKey: string; readonly tool: (typeof tools)[number] };
  const mcpItems: McpItem[] = [
    ...mcpPending.map((pending): McpItem => ({
      kind: 'pending',
      order: mcpServerOrder(ledger, mcpServerNameOf(pending.namespace.name, pending.namespace)),
      sortKey: pending.namespace.name,
      pending,
    })),
    ...orderedTools.filter((entry) => entry.name.startsWith('mcp__')).map((tool): McpItem => ({
      kind: 'tool',
      order: mcpServerOrder(ledger, mcpServerNameOf(tool.name, tool.namespace)),
      sortKey: tool.name,
      tool,
    })),
  ].sort((a, b) => (a.order !== b.order ? a.order - b.order : a.sortKey.localeCompare(b.sortKey)));

  for (const item of mcpItems) {
    if (item.kind === 'pending') {
      claimNamespace(item.pending.namespace, true);
    } else {
      if (item.tool.namespace && !claimNamespace(item.tool.namespace)) continue;
      admittedTools.push(item.tool);
    }
  }

  const guidelines = new Map(admittedTools.map((tool) => [tool.name, tool.promptGuidelines ?? []]));
  const catalog = admittedTools.map((tool) => ({
    name: tool.name,
    description: [tool.description, ...(guidelines.get(tool.name) ?? [])].join('\n'),
    inputSchema: tool.parameters as unknown as CodemodeJsonSchema,
    outputSchema: (tool.outputSchema ?? { type: 'string' }) as unknown as CodemodeJsonSchema,
    ...(tool.namespace === undefined ? {} : { namespace: tool.namespace.name }),
  }));
  const inline = new Set(
    admittedTools
      .filter((tool) => {
        const surface = surfaces.get(tool.name)!;
        return surface.discovery === 'native' && !surface.direct && active.has(tool.name);
      })
      .map((tool) => tool.name),
  );
  const section = codemodeSection(
    { tools: catalog, namespaces: [...namespaces.values()] },
    Number.MAX_SAFE_INTEGER,
    inline,
  );
  return section === undefined ? undefined : withoutWithheldDeclarations(section, withheld, guidelines);
}

type ClaimedResource =
  | { readonly kind: 'tool'; readonly owner: string; readonly visible: boolean; readonly tool: AgentTool; readonly declaration: string }
  | { readonly kind: 'namespace'; readonly owner: string; readonly visible: boolean; readonly namespace: ToolNamespace; readonly tools: string[] }
  | { readonly kind: 'module'; readonly owner: string; readonly visible: boolean; readonly module: ModuleDescriptor };

interface UnifiedCatalogSnapshot {
  readonly discoveryCatalog: DiscoveryCatalog;
  readonly claimed: ReadonlyMap<string, ClaimedResource>;
  readonly modules: readonly ModuleDescriptor[];
  readonly permittedPending: readonly PendingNamespace[];
}

function buildUnifiedCatalog(options: {
  readonly allRegistered: readonly ToolInfo[];
  readonly ctxTools: readonly AgentTool[];
  readonly active: ReadonlySet<string>;
  readonly admits: (name: string) => boolean;
  readonly pendingAllowed: (server: string) => boolean;
  readonly pendingToolAllowed: (name: string, server: string) => boolean;
  readonly ledger: McpSurfaceLedger | undefined;
  readonly codemodeMode: 'on' | 'only';
  readonly modules: readonly ModuleDescriptor[];
  readonly pendingList: readonly PendingNamespace[];
  readonly settledPendingNames: ReadonlySet<string>;
}): UnifiedCatalogSnapshot {
  const registeredByName = new Map(options.allRegistered.map((entry) => [entry.name, entry]));
  const ctxToolsByName = new Map(options.ctxTools.map((entry) => [entry.name, entry]));

  // Include ctx.tools (and any newly arrived tools under settled permitted pending namespaces).
  const candidateTools = new Map<string, { readonly tool: AgentTool; readonly info?: ToolInfo | undefined }>();
  for (const tool of options.ctxTools) {
    candidateTools.set(tool.name, { tool, info: registeredByName.get(tool.name) });
  }

  const claimed = new Map<string, ClaimedResource>();
  const rejectedNamespaces = new Set<string>();
  const registeredNamespaces = new Map<string, { readonly namespace: ToolNamespace; readonly tools: string[] }>();
  const catalogTools: DiscoveryTool[] = [];
  const admittedModules: ModuleDescriptor[] = [];
  const permittedPending: PendingNamespace[] = [];

  const canClaimAll = (keys: readonly string[]): boolean => keys.every((key) => !claimed.has(key));

  const tryClaimNamespace = (ns: ToolNamespace, pending = false): boolean => {
    if (registeredNamespaces.has(ns.name)) return true;
    if (rejectedNamespaces.has(ns.name)) return false;
    const keys = [ns.name, ...(ns.aliases ?? [])].flatMap(resourceNameKeys);
    if (!canClaimAll(keys)) {
      rejectedNamespaces.add(ns.name);
      return false;
    }
    const entry: ClaimedResource = {
      kind: 'namespace',
      owner: ns.name,
      visible: true,
      namespace: pending ? { ...ns, pending: true } as ToolNamespace : ns,
      tools: [],
    };
    registeredNamespaces.set(ns.name, { namespace: entry.namespace, tools: entry.tools });
    for (const key of keys) claimed.set(key, entry);
    return true;
  };

  const isToolCallable = (tool: AgentTool, info: ToolInfo | undefined): boolean => {
    if (tool.name === 'codemode') return false;
    const surface = resolveEffectiveToolSurface(
      info ?? { name: tool.name, exposure: 'direct' },
      { ledger: options.ledger, codemodeActive: options.active.has('codemode'), codemodeMode: options.codemodeMode },
    );
    if (!surface.codemode) return false;
    const nsName = info?.namespace?.name;
    const fromSettledPending = nsName !== undefined && options.settledPendingNames.has(nsName);
    if (!options.active.has(tool.name) && !fromSettledPending) return false;
    if (options.admits(tool.name)) return true;
    return fromSettledPending && tool.name.startsWith('mcp__')
      && options.pendingToolAllowed(tool.name, mcpServerNameOf(tool.name, info?.namespace));
  };

  const tryClaimTool = (tool: AgentTool, info: ToolInfo | undefined, visible: boolean): void => {
    const ns = info?.namespace;
    let nsName: string | undefined;
    if (ns && visible) {
      if (!tryClaimNamespace(ns)) return;
      nsName = ns.name;
    }
    const keys = resourceNameKeys(tool.name);
    if (!canClaimAll(keys)) return;
    const guidelines = info?.promptGuidelines ?? [];
    const decl = declaration(tool, guidelines);
    const entry: ClaimedResource = {
      kind: 'tool',
      owner: tool.name,
      visible,
      tool,
      declaration: renderToolSample(decl),
    };
    for (const key of keys) claimed.set(key, entry);
    if (visible) {
      catalogTools.push({
        name: tool.name,
        description: decl.description ?? '',
        ...(decl.inputSchema === undefined ? {} : { inputSchema: decl.inputSchema }),
        ...(decl.outputSchema === undefined ? {} : { outputSchema: decl.outputSchema }),
        ...(nsName === undefined ? {} : { namespace: nsName }),
      });
      if (nsName !== undefined) {
        registeredNamespaces.get(nsName)?.tools.push(tool.name);
      }
    }
  };

  // 1. Harness core tools (always claim names; visible only if callable).
  const coreNames = new Set<string>(['codemode', 'capability']);
  for (const reg of options.allRegistered) {
    if (isCoreTool(reg.name, reg.sourceInfo)) coreNames.add(reg.name);
  }
  for (const name of [...coreNames].sort((a, b) => a.localeCompare(b))) {
    const candidate = candidateTools.get(name);
    const reg = registeredByName.get(name);
    const callable = candidate !== undefined && isToolCallable(candidate.tool, candidate.info);
    if (candidate !== undefined) {
      tryClaimTool(candidate.tool, candidate.info, callable);
    } else {
      const sentinel: AgentTool = {
        name,
        label: name,
        description: reg?.description ?? name,
        parameters: (reg?.parameters ?? { type: 'object', properties: {} }) as AgentTool['parameters'],
        execute: async () => ({ content: [], details: undefined }),
      };
      tryClaimTool(sentinel, reg, false);
    }
  }

  // 2. Package preset modules, then 3. agentDir modules.
  const claimModule = (mod: ModuleDescriptor): void => {
    const keys = resourceNameKeys(mod.id);
    if (!canClaimAll(keys)) return;
    const entry: ClaimedResource = { kind: 'module', owner: mod.id, visible: true, module: mod };
    for (const key of keys) claimed.set(key, entry);
    admittedModules.push(mod);
  };
  for (const mod of options.modules.filter((m) => m.kind === 'package').sort((a, b) => a.id.localeCompare(b.id))) {
    claimModule(mod);
  }
  for (const mod of options.modules.filter((m) => m.kind === 'agent').sort((a, b) => a.id.localeCompare(b.id))) {
    claimModule(mod);
  }

  // 4. Extension tools & non-MCP pending namespaces (sorted by name).
  const extensionTools = [...candidateTools.values()]
    .filter(({ tool, info }) => !coreNames.has(tool.name) && !tool.name.startsWith('mcp__') && isToolCallable(tool, info))
    .sort((a, b) => a.tool.name.localeCompare(b.tool.name));
  for (const { tool, info } of extensionTools) {
    tryClaimTool(tool, info, true);
  }
  const activePendingList = options.pendingList.filter(
    (pending) => !options.settledPendingNames.has(pending.namespace.name),
  );
  const filteredPending = filterPendingNamespaces(activePendingList, options.admits, options.pendingAllowed);
  for (const pending of filteredPending.filter((p) => !p.namespace.name.startsWith('mcp__')).sort((a, b) => a.namespace.name.localeCompare(b.namespace.name))) {
    if (tryClaimNamespace(pending.namespace, true)) permittedPending.push(pending);
  }

  // 5. MCP namespaces & MCP tools (sorted by deterministic config order, then name).
  type McpEntry =
    | { readonly kind: 'pending'; readonly order: number; readonly sortKey: string; readonly pending: PendingNamespace }
    | { readonly kind: 'tool'; readonly order: number; readonly sortKey: string; readonly tool: AgentTool; readonly info: ToolInfo | undefined };
  const mcpEntries: McpEntry[] = [
    ...filteredPending
      .filter((p) => p.namespace.name.startsWith('mcp__'))
      .map((pending): McpEntry => ({
        kind: 'pending',
        order: mcpServerOrder(options.ledger, mcpServerNameOf(pending.namespace.name, pending.namespace)),
        sortKey: pending.namespace.name,
        pending,
      })),
    ...[...candidateTools.values()]
      .filter(({ tool, info }) => !coreNames.has(tool.name) && tool.name.startsWith('mcp__') && isToolCallable(tool, info))
      .map(({ tool, info }): McpEntry => ({
        kind: 'tool',
        order: mcpServerOrder(options.ledger, mcpServerNameOf(tool.name, info?.namespace)),
        sortKey: tool.name,
        tool,
        info,
      })),
  ].sort((a, b) => (a.order !== b.order ? a.order - b.order : a.sortKey.localeCompare(b.sortKey)));

  for (const entry of mcpEntries) {
    if (entry.kind === 'pending') {
      if (tryClaimNamespace(entry.pending.namespace, true)) permittedPending.push(entry.pending);
    } else {
      tryClaimTool(entry.tool, entry.info, true);
    }
  }

  const namespaces: DiscoveryNamespace[] = [...registeredNamespaces.values()].map(({ namespace }) => namespace);
  return {
    discoveryCatalog: { tools: catalogTools, namespaces },
    claimed,
    modules: admittedModules,
    permittedPending,
  };
}

function lookupClaimed(claimed: ReadonlyMap<string, ClaimedResource>, name: string): ClaimedResource | undefined {
  for (const key of resourceNameKeys(name)) {
    const found = claimed.get(key);
    if (found?.visible) return found;
  }
  return undefined;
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
): Promise<void> {
  if (entries.length === 0) return;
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
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, waitMs);
      }),
    ]);
    await Promise.race([waitPromise, abortPromise]);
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

  const computeWithheld = (
    branch: readonly unknown[] | null,
    active: ReadonlySet<string>,
    tools: readonly { readonly name: string; readonly exposure?: string | undefined; readonly namespace?: { readonly name: string; readonly aliases?: readonly string[] } | undefined }[],
  ): ReadonlySet<string> => {
    const config = currentContext ? configFor(currentContext) : DEFAULT_HARNESS_CONFIG;
    const view = createToolAccessView(pi, branch, tools);
    const plan = planNoSchema({
      host: pi,
      branch,
      refs: config.capability.lazySchemas,
      selection: { mode: view.schemaMode },
      tools,
    });
    return new Set([...plan.withheld].filter((name) => active.has(name)));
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
      const lazy = computeWithheld(branch, active, catalog);
      const codemodeActive = active.has('codemode');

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
        const active = new Set(pi.getActiveTools());
        const admits = permitsFor(ctx);
        const pendingAllowed = pendingAllowedFor(ctx);
        const ledger = mcpSurfaceLedger(pi);
        const branch = ctx.sessionManager.getBranch();
        const codemodeMode = effectiveCodemodeMode(branch, pi.getSettings?.()?.codemode?.mode);
        const allRegistered = pi.getAllTools();
        const registeredByName = new Map(allRegistered.map((entry) => [entry.name, entry]));
        const surfaceOfTool = (tool: { readonly name: string }) => resolveEffectiveToolSurface(
          registeredByName.get(tool.name) ?? { name: tool.name, exposure: 'direct' },
          { ledger, codemodeActive: active.has('codemode'), codemodeMode },
        );

        const tools = ctx.tools.filter((tool) =>
          tool.name !== 'codemode'
          && active.has(tool.name)
          && admits(tool.name)
          && surfaceOfTool(tool).codemode === true,
        );
        const summaries = new Map(tools.map((tool) => [tool.name, summary(tool)]));

        const coreBlocked = new Set<string>(['codemode', 'capability']);
        for (const reg of allRegistered) {
          if (isCoreTool(reg.name, reg.sourceInfo)) {
            coreBlocked.add(reg.name);
            for (const key of resourceNameKeys(reg.name)) coreBlocked.add(key);
          }
        }

        const needsWorkspaceCwd = moduleSpecifiers.some((specifier) => specifier.startsWith('.'));
        if (needsWorkspaceCwd && (typeof ctx.cwd !== 'string' || ctx.cwd.length === 0)) {
          throw new Error('Codemode workspace modules require a session cwd.');
        }

        const agentModules = path.join(getAgentDir(), 'codemode-modules');
        const packageModules = path.join(harnessPackageDir, 'codemode-modules');
        const moduleRegistry = new ModuleRegistry({
          ...(typeof ctx.cwd === 'string' && ctx.cwd.length > 0 ? { workspaceRoot: ctx.cwd, cwd: ctx.cwd } : {}),
          agentDir: agentModules,
          packageDir: packageModules,
        });
        moduleRegistry.registerDirectory(packageModules, 'package', coreBlocked, { onConflict: 'skip' });
        const agentBlocked = new Set<string>(coreBlocked);
        for (const mod of moduleRegistry.list()) {
          agentBlocked.add(mod.id);
          for (const key of resourceNameKeys(mod.id)) agentBlocked.add(key);
        }
        moduleRegistry.registerDirectory(agentModules, 'agent', agentBlocked, { onConflict: 'skip' });

        const script = moduleSpecifiers.length === 0
          ? parsed.code
          : injectModuleRuntime(parsed.code, moduleRegistry.prepareMany(moduleSpecifiers));

        const initialPending = pi.getPendingNamespaces?.() ?? [];
        const settledPendingNames = new Set<string>();
        const buildSnapshot = () => buildUnifiedCatalog({
          allRegistered: pi.getAllTools(),
          ctxTools: ctx.tools,
          active: new Set(pi.getActiveTools()),
          admits: permitsFor(ctx),
          pendingAllowed: pendingAllowedFor(ctx),
          pendingToolAllowed: pendingToolAllowedFor(ctx),
          ledger: mcpSurfaceLedger(pi),
          codemodeMode,
          modules: moduleRegistry.list(),
          pendingList: initialPending,
          settledPendingNames,
        });

        let snapshot = buildSnapshot();
        const permittedPending = snapshot.permittedPending;
        const permittedPendingNames = permittedPending.map((p) => p.namespace.name);
        const pendingOutcomes = new Map<string, { readonly ok: true } | { readonly ok: false; readonly reason: string }>();
        for (const entry of permittedPending) {
          entry.ready.then(
            () => {
              settledPendingNames.add(entry.namespace.name);
              pendingOutcomes.set(entry.namespace.name, { ok: true });
            },
            (error) => {
              settledPendingNames.add(entry.namespace.name);
              pendingOutcomes.set(entry.namespace.name, {
                ok: false,
                reason: error instanceof Error ? error.message : String(error),
              });
            },
          );
        }
        let builtAtSettled = pendingOutcomes.size;
        const currentSnapshot = (): UnifiedCatalogSnapshot => {
          if (builtAtSettled !== pendingOutcomes.size) {
            snapshot = buildSnapshot();
            builtAtSettled = pendingOutcomes.size;
          }
          return snapshot;
        };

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
        const deadline = parsed.options.timeoutMs === undefined ? Infinity : started + parsed.options.timeoutMs;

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

        const pendingUnavailableMessage = (name: string, entry: PendingNamespace): string => {
          const nsName = entry.namespace.name;
          const outcome = pendingOutcomes.get(nsName);
          if (outcome === undefined) {
            return `Tool "${name}" is not available: ${nsName} is still connecting after a minute`;
          }
          if (!outcome.ok) {
            return `Tool "${name}" is not available: ${nsName} failed to connect: ${outcome.reason}`;
          }
          const members = ctx.tools.filter((t) => t.name.startsWith(`${nsName}__`)).map((t) => t.name);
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
            tools: tools.map((tool) => ({
              ...declaration(tool),
              description: summaries.get(tool.name) ?? '',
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
                      return discover(snap.discoveryCatalog, 'api', [argument]);
                    }
                    const query = argument !== null && typeof argument === 'object'
                      ? (argument as { query?: unknown }).query
                      : undefined;
                    if (typeof query === 'string') {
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
                      return { kind: 'tool', name: entry.tool.name, declaration: entry.declaration };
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
              ...modelGlobals(ctx, addUsage),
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
                const candidates = ctx.tools.filter((candidate) => candidate.name.startsWith(`${entry.namespace.name}__`));
                tool = findToolNamed(candidates, name);
                if (!tool) throw new Error(pendingUnavailableMessage(name, entry));
                const reg = pi.getAllTools().find((candidate) => candidate.name === tool!.name);
                const surface = resolveEffectiveToolSurface(
                  reg ?? { name: tool.name, exposure: 'direct' },
                  { ledger: mcpSurfaceLedger(pi), codemodeActive: true, codemodeMode },
                );
                const server = mcpServerNameOf(tool.name, reg?.namespace);
                const admitted = permitsFor(ctx)(tool.name)
                  || (tool.name.startsWith('mcp__') && pendingToolAllowedFor(ctx)(tool.name, server));
                if (!admitted || !surface.codemode) {
                  throw new Error(`Tool "${tool.name}" is not available in this session.`);
                }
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
          if (!result.ok) output.push(`Script error: ${result.error.message}`);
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

          return {
            content: [
              {
                type: 'text' as const,
                text: `Script ${result.ok ? 'completed' : 'failed'}\nWall time ${((performance.now() - started) / 1000).toFixed(3)} seconds\nOutput:\n${text}`,
              },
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
    const catalog = allTools.map((tool) => ({
      name: tool.name,
      exposure: tool.exposure ?? 'direct',
      namespace: tool.namespace,
    }));
    const lazy = computeWithheld(branch, active, catalog);
    const mode = effectiveCodemodeMode(branch, pi.getSettings?.()?.codemode?.mode);
    const ledger = mcpSurfaceLedger(pi);
    const section = scopedCodemodeSection(
      pi,
      permitsDeclarationFor(),
      active,
      mode,
      lazy,
      ledger,
      pendingAllowedFor(ctx),
    );
    if (section === undefined) {
      delete sections['codemode'];
    } else {
      sections['codemode'] = section;
    }
  });

  return {
    declaredTools: () => {
      const active = pi.getActiveTools();
      const activeSet = new Set(active);
      const codemodeActive = activeSet.has('codemode');
      const branch = branchOf();
      const catalog = pi.getAllTools();
      const lazy = computeWithheld(branch, activeSet, catalog);
      const mode = effectiveCodemodeMode(branch, pi.getSettings?.()?.codemode?.mode);
      const ledger = mcpSurfaceLedger(pi);
      const byName = new Map(catalog.map((tool) => [tool.name, tool]));
      return new Set(active.filter((name) => {
        if (lazy.has(name)) return false;
        const registered = byName.get(name);
        if (registered === undefined) {
          return !codemodeActive || !hiddenDeclarations.has(name);
        }
        const surface = resolveEffectiveToolSurface(registered, {
          ledger,
          codemodeActive,
          codemodeMode: mode,
          schemaWithheld: lazy.has(name),
        });
        return surface.direct && (!codemodeActive || !hiddenDeclarations.has(name));
      }));
    },
    isActiveCodemodeCall: (toolCallId: string | undefined): boolean =>
      toolCallId !== undefined && activeCodemodeCalls.has(toolCallId),
  };
}
