import type { AgentTool } from '@earendil-works/pi-agent-core';
import {
  toCodemodeIdentifier,
  type CodemodeJsonSchema,
  type CodemodeTool,
} from '@earendil-works/pi-codemode';
import type {
  DiscoveryCatalog,
  DiscoveryNamespace,
  DiscoveryTool,
} from '@earendil-works/pi-codemode/discovery';
import type { PendingNamespace, ToolInfo, ToolNamespace } from '@earendil-works/pi-coding-agent';
import { isHarnessTool } from '../harness-tools.ts';
import type { ModuleDescriptor } from './module-loader.ts';
import {
  mcpServerOf,
  mcpServerOrder,
  resolveEffectiveToolSurface,
  type McpSurfaceLedger,
  type ToolSurface,
} from './tool-surface.ts';

type ClaimedResource =
  | {
    readonly kind: 'tool';
    readonly owner: string;
    readonly tool: DiscoveryTool;
  }
  | {
    readonly kind: 'namespace';
    readonly owner: string;
    readonly namespace: ToolNamespace;
    readonly tools: string[];
  }
  | {
    readonly kind: 'module';
    readonly owner: string;
    readonly module: ModuleDescriptor;
  }
  | {
    readonly kind: 'reserved';
    readonly owner: string;
  };

type ClaimedVisibleResource = Exclude<ClaimedResource, { readonly kind: 'reserved' }>;

type CodemodeCatalogNamespace = ToolNamespace & { readonly pending?: boolean };

interface CodemodeCatalogTool {
  readonly name: string;
  readonly tool?: AgentTool;
  readonly namespace?: ToolNamespace;
  readonly promptGuidelines: readonly string[];
  readonly surface: ToolSurface;
  readonly active: boolean;
  readonly discoveryTool: DiscoveryTool;
}

interface CodemodeCatalogSnapshot {
  readonly discoveryCatalog: DiscoveryCatalog;
  readonly claimed: ReadonlyMap<string, ClaimedResource>;
  readonly modules: readonly ModuleDescriptor[];
  readonly permittedPending: readonly PendingNamespace[];
  readonly visibleTools: readonly CodemodeCatalogTool[];
  /** Otherwise callable candidates that lost a tool or namespace claim. */
  readonly shadowedTools: ReadonlySet<string>;
}

interface CodemodeCatalogOptions {
  readonly registered: readonly ToolInfo[];
  /** Executable tools for script execution; omitted for prompt-only catalog projection. */
  readonly tools?: readonly AgentTool[];
  readonly active: ReadonlySet<string>;
  readonly admits: (name: string) => boolean;
  readonly ledger: McpSurfaceLedger | undefined;
  readonly codemodeMode: 'on' | 'only';
  readonly modules: readonly ModuleDescriptor[];
  /** Pending namespaces already filtered by admission and still connecting. */
  readonly pending: readonly PendingNamespace[];
  /** Members of originally permitted pending namespaces admitted once settled. */
  readonly ready?: {
    readonly names: ReadonlySet<string>;
    readonly allows: (name: string, server: string) => boolean;
  };
}

interface CatalogCandidate {
  readonly name: string;
  readonly description: string;
  readonly parameters: unknown;
  readonly outputSchema?: unknown;
  readonly promptGuidelines: readonly string[];
  readonly surface: ToolSurface;
  readonly namespace?: ToolNamespace;
  readonly tool?: AgentTool;
}

const CORE_TOOL_NAMES = new Set(['codemode', 'capability']);

export function resourceNameKeys(name: string): readonly string[] {
  const trimmed = name.trim();
  if (trimmed === '') return [];
  const exactLower = trimmed.toLowerCase();
  const idLower = toCodemodeIdentifier(trimmed).toLowerCase();
  return exactLower === idLower ? [exactLower] : [exactLower, idLower];
}

function isCoreTool(name: string, sourceInfo?: { readonly source?: string }): boolean {
  return sourceInfo?.source === 'builtin' || CORE_TOOL_NAMES.has(name) || isHarnessTool(name);
}

export function filterPendingNamespaces(
  pendingList: readonly PendingNamespace[],
  permits: (name: string) => boolean,
  pendingAllowed: (server: string) => boolean,
): readonly PendingNamespace[] {
  return pendingList.filter((pending) => {
    const names = [pending.namespace.name, ...(pending.namespace.aliases ?? [])];
    if (pending.namespace.name.startsWith('mcp__')) {
      const server = mcpServerOf({ name: pending.namespace.name, namespace: pending.namespace });
      return server !== undefined && pendingAllowed(server);
    }
    return names.some((name) => permits(name));
  });
}

export function declaration(
  tool: {
    readonly name: string;
    readonly description: string;
    readonly parameters: unknown;
    readonly outputSchema?: unknown;
  },
  guidelines: readonly string[] = [],
): Omit<CodemodeTool, 'execute'> {
  return {
    name: tool.name,
    description: [tool.description, ...guidelines].join('\n'),
    inputSchema: tool.parameters as unknown as CodemodeJsonSchema,
    outputSchema: (tool.outputSchema as unknown as CodemodeJsonSchema | undefined) ?? { type: 'string' },
  };
}

/**
 * Build one deterministic Codemode catalog for a single operation.
 *
 * The same admission and name/alias priority decisions drive the prompt
 * section, sandbox tools, discovery lookups, pending execution, and preset
 * module shadowing. Higher priority claims names first; lower priority names
 * are rejected instead of renamed.
 */
export function buildCodemodeCatalog(options: CodemodeCatalogOptions): CodemodeCatalogSnapshot {
  const registeredByName = new Map(options.registered.map((entry) => [entry.name, entry]));
  const candidatesByName = new Map<string, CatalogCandidate>();
  for (const source of options.tools ?? options.registered) {
    const name = source.name;
    const info = registeredByName.get(name);
    const namespace = info?.namespace;
    if (name === 'codemode') continue;
    if (options.ready?.names.has(name)) {
      if (name.startsWith('mcp__')) {
        const server = mcpServerOf({ name, namespace });
        if (server === undefined || !options.ready.allows(name, server)) continue;
      } else if (!options.admits(name)) continue;
    } else if (!options.active.has(name) || !options.admits(name)) continue;

    const surface = resolveEffectiveToolSurface(info ?? { name }, {
      ledger: options.ledger,
      codemodeActive: options.active.has('codemode'),
      codemodeMode: options.codemodeMode,
    });
    if (!surface.codemode) continue;
    candidatesByName.set(name, {
      name, surface,
      description: source.description ?? '',
      parameters: source.parameters,
      outputSchema: source.outputSchema,
      promptGuidelines: info?.promptGuidelines ?? [],
      ...(namespace === undefined ? {} : { namespace }),
      ...('execute' in source ? { tool: source } : {}),
    });
  }

  const claimed = new Map<string, ClaimedResource>();
  const rejectedNamespaces = new Set<string>();
  const registeredNamespaces = new Map<
    string,
    { readonly namespace: CodemodeCatalogNamespace; readonly tools: string[]; readonly tier: number }
  >();
  const visibleTools: CodemodeCatalogTool[] = [];
  const shadowedTools = new Set<string>();
  const admittedModules: ModuleDescriptor[] = [];
  const permittedPending: PendingNamespace[] = [];

  const canClaimAll = (keys: readonly string[]): boolean => keys.every((key) => !claimed.has(key));

  const reserveName = (name: string): void => {
    const keys = resourceNameKeys(name);
    if (!canClaimAll(keys)) return;
    const entry: ClaimedResource = { kind: 'reserved', owner: name };
    for (const key of keys) claimed.set(key, entry);
  };

  const claimNamespace = (
    namespace: ToolNamespace, pending: boolean, tier: number, memberKeys: readonly string[] = [],
  ): boolean => {
    const existing = registeredNamespaces.get(namespace.name);
    if (existing !== undefined) return existing.tier === tier;
    if (rejectedNamespaces.has(namespace.name)) return false;
    const keys = [namespace.name, ...(namespace.aliases ?? [])].flatMap(resourceNameKeys);
    if (!canClaimAll(keys)) {
      rejectedNamespaces.add(namespace.name);
      return false;
    }
    // Do not create an empty namespace for a member colliding with its own container.
    if (keys.some((key) => memberKeys.includes(key))) return false;
    const tools: string[] = [];
    const claimedNamespace: CodemodeCatalogNamespace = pending ? { ...namespace, pending: true } : namespace;
    const entry: ClaimedResource = {
      kind: 'namespace',
      owner: namespace.name,
      namespace: claimedNamespace,
      tools,
    };
    registeredNamespaces.set(namespace.name, { namespace: claimedNamespace, tools, tier });
    for (const key of keys) claimed.set(key, entry);
    return true;
  };

  const tryClaimTool = (candidate: CatalogCandidate, tier: number): void => {
    const toolKeys = resourceNameKeys(candidate.name);
    const namespace = candidate.namespace;
    if (!canClaimAll(toolKeys) || (namespace !== undefined && !claimNamespace(namespace, false, tier, toolKeys))) {
      shadowedTools.add(candidate.name);
      return;
    }
    const decl = declaration(candidate, candidate.promptGuidelines);
    const discoveryTool: DiscoveryTool = {
      name: candidate.name,
      description: decl.description ?? '',
      ...(decl.inputSchema === undefined ? {} : { inputSchema: decl.inputSchema }),
      ...(decl.outputSchema === undefined ? {} : { outputSchema: decl.outputSchema }),
      ...(namespace === undefined ? {} : { namespace: namespace.name }),
    };
    const catalogTool: CodemodeCatalogTool = {
      name: candidate.name,
      ...(candidate.tool === undefined ? {} : { tool: candidate.tool }),
      ...(namespace === undefined ? {} : { namespace }),
      promptGuidelines: candidate.promptGuidelines,
      surface: candidate.surface,
      active: options.active.has(candidate.name),
      discoveryTool,
    };
    const entry: ClaimedResource = {
      kind: 'tool',
      owner: candidate.name,
      tool: discoveryTool,
    };
    for (const key of toolKeys) claimed.set(key, entry);
    visibleTools.push(catalogTool);
    if (namespace !== undefined) registeredNamespaces.get(namespace.name)?.tools.push(candidate.name);
  };

  // 1. Harness core tools always reserve their names, visible only when callable.
  const coreNames = new Set<string>(CORE_TOOL_NAMES);
  for (const registered of options.registered) {
    if (isCoreTool(registered.name, registered.sourceInfo)) coreNames.add(registered.name);
  }
  for (const name of [...coreNames].sort((left, right) => left.localeCompare(right))) {
    const candidate = candidatesByName.get(name);
    if (candidate === undefined) reserveName(name);
    else tryClaimTool(candidate, 0);
  }

  // 2-3. Package preset modules, then agentDir modules.
  const claimModule = (module: ModuleDescriptor): void => {
    const keys = resourceNameKeys(module.id);
    if (!canClaimAll(keys)) return;
    const entry: ClaimedResource = { kind: 'module', owner: module.id, module };
    for (const key of keys) claimed.set(key, entry);
    admittedModules.push(module);
  };
  for (const module of options.modules.filter((entry) => entry.kind === 'package').sort((a, b) => a.id.localeCompare(b.id))) {
    claimModule(module);
  }
  for (const module of options.modules.filter((entry) => entry.kind === 'agent').sort((a, b) => a.id.localeCompare(b.id))) {
    claimModule(module);
  }

  // 4. Extension tools and non-MCP pending namespaces.
  const extensionTools = [...candidatesByName.values()]
    .filter((candidate) => !coreNames.has(candidate.name) && !candidate.name.startsWith('mcp__'))
    .sort((left, right) => left.name.localeCompare(right.name));
  for (const candidate of extensionTools) tryClaimTool(candidate, 3);
  for (const pending of options.pending
    .filter((entry) => !entry.namespace.name.startsWith('mcp__'))
    .sort((left, right) => left.namespace.name.localeCompare(right.namespace.name))) {
    if (claimNamespace(pending.namespace, true, 3)) permittedPending.push(pending);
  }

  // 5. MCP namespaces and tools ordered by deterministic config order, then name.
  type McpEntry =
    | { readonly kind: 'pending'; readonly order: number; readonly sortKey: string; readonly pending: PendingNamespace }
    | { readonly kind: 'tool'; readonly order: number; readonly sortKey: string; readonly candidate: CatalogCandidate };
  const mcpEntries: McpEntry[] = [
    ...options.pending
      .filter((entry) => entry.namespace.name.startsWith('mcp__'))
      .map((pending): McpEntry => ({
        kind: 'pending',
        order: mcpServerOrder(options.ledger, { name: pending.namespace.name, namespace: pending.namespace }),
        sortKey: pending.namespace.name,
        pending,
      })),
    ...[...candidatesByName.values()]
      .filter((candidate) => !coreNames.has(candidate.name) && candidate.name.startsWith('mcp__'))
      .map((candidate): McpEntry => ({
        kind: 'tool',
        order: mcpServerOrder(options.ledger, candidate),
        sortKey: candidate.name,
        candidate,
      })),
  ].sort((left, right) => (left.order !== right.order ? left.order - right.order : left.sortKey.localeCompare(right.sortKey)));

  for (const entry of mcpEntries) {
    if (entry.kind === 'pending') {
      if (claimNamespace(entry.pending.namespace, true, 4)) permittedPending.push(entry.pending);
    } else {
      tryClaimTool(entry.candidate, 4);
    }
  }

  return {
    discoveryCatalog: {
      tools: visibleTools.map((tool) => tool.discoveryTool),
      namespaces: [...registeredNamespaces.values()].map(({ namespace }) => namespace),
    },
    claimed,
    modules: admittedModules,
    permittedPending,
    visibleTools,
    shadowedTools,
  };
}

/**
 * Project the shared catalog into the prompt-facing Codemode section.
 *
 * A dual-entry tool needs a directory entry whenever its native declaration
 * is absent, whether due to execution mode or a lazy schema.
 * Pending namespaces remain listed as connecting even before tools exist.
 */
export function promptCodemodeCatalog(snapshot: CodemodeCatalogSnapshot, withheld: ReadonlySet<string>): {
  readonly catalog: DiscoveryCatalog;
  readonly inline: ReadonlySet<string>;
  readonly guidelines: ReadonlyMap<string, readonly string[]>;
} {
  const tools = snapshot.visibleTools.filter((tool) =>
    tool.surface.discovery === 'namespace'
    || tool.surface.discovery === 'search'
    || (tool.active && (!tool.surface.direct || withheld.has(tool.name))));
  const namespaceNames = new Set(tools.flatMap((tool) => tool.namespace === undefined ? [] : [tool.namespace.name]));
  const namespaces: DiscoveryNamespace[] = snapshot.discoveryCatalog.namespaces.filter(
    (namespace) => namespace.pending === true || namespaceNames.has(namespace.name),
  );
  return {
    catalog: { tools: tools.map((tool) => tool.discoveryTool), namespaces },
    inline: new Set(tools
      .filter((tool) => tool.surface.discovery === 'native' && !tool.surface.direct && tool.active)
      .map((tool) => tool.name)),
    guidelines: new Map(tools.map((tool) => [tool.name, tool.promptGuidelines])),
  };
}

export function lookupClaimed(
  claimed: ReadonlyMap<string, ClaimedResource>,
  name: string,
): ClaimedVisibleResource | undefined {
  for (const key of resourceNameKeys(name)) {
    const found = claimed.get(key);
    if (found !== undefined && found.kind !== 'reserved') return found;
  }
  return undefined;
}
