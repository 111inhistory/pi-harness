/**
 * No-schema projection refs and planning for Capability.
 *
 * A user may withhold parameter and return schemas from the model while Codemode
 * is available. The model still sees member names and can read one
 * interface through Codemode's `api()` / `describe()`. Three inputs
 * request that projection:
 *
 * - configured `capability.lazySchemas` refs, a default policy: whole MCP
 *   servers, whole namespaces, or one exact tool through `tool://<name>`;
 * - an explicit target-local selection modifier (`tool_a[lazy]` /
 *   `tool_a[no-lazy]`, or a container default for its selected members) stored
 *   by the tool-access records, replayed by its owner and supplied here as a
 *   per-tool mode;
 * - pure module activation provenance, which defaults an otherwise unmodified
 *   tool to lazy without recording an explicit branch schema mode.
 *
 * This module owns the single projection calculation. It never caches, never
 * writes authority state, and never decides registration, membership or
 * permission; the Codemode loadout and the result projection only consume its
 * answer for the current operation.
 *
 * Refs reuse the shared capability identity scheme: `mcp://<server>` (an exact
 * member ref narrows to its server), `namespace://<name>`, and
 * `tool://<exact name>`. Unknown schemes are ignored so a stray value can never
 * match unrelated tools, matching the load-time rule that only rejects empty
 * entries.
 */

/** The namespace metadata a tool carries, as group matching needs it. */
export interface LazySchemaNamespace {
  readonly name: string;
  readonly aliases?: readonly string[] | undefined;
}

/** Parsed lazy refs. `empty` short-circuits every match. */
export interface LazySchemaRefs {
  readonly mcpServers: ReadonlySet<string>;
  readonly namespaces: ReadonlySet<string>;
  /** Exact tool names requested through `tool://<name>`. */
  readonly tools: ReadonlySet<string>;
  /** Retained valid refs, in config order. */
  readonly refs: readonly string[];
  readonly empty: boolean;
}

const MCP_SCHEME = 'mcp://';
const NAMESPACE_SCHEME = 'namespace://';
const TOOL_SCHEME = 'tool://';

function decode(raw: string): string | null {
  try {
    return decodeURIComponent(raw);
  } catch {
    return null;
  }
}

/** Parse the configured refs once per operation; invalid entries are skipped. */
export function parseLazySchemaRefs(refs: readonly string[] | undefined): LazySchemaRefs {
  const mcpServers = new Set<string>();
  const namespaces = new Set<string>();
  const tools = new Set<string>();
  const kept: string[] = [];
  for (const raw of refs ?? []) {
    const trimmed = raw.trim();
    if (trimmed === '') continue;
    if (trimmed.startsWith(MCP_SCHEME)) {
      const rest = decode(trimmed.slice(MCP_SCHEME.length));
      if (rest === null) continue;
      const server = rest.split('/', 1)[0] ?? '';
      if (server === '') continue;
      mcpServers.add(server);
      kept.push(trimmed);
    } else if (trimmed.startsWith(NAMESPACE_SCHEME)) {
      const name = decode(trimmed.slice(NAMESPACE_SCHEME.length));
      if (name === null || name === '') continue;
      namespaces.add(name);
      kept.push(trimmed);
    } else if (trimmed.startsWith(TOOL_SCHEME)) {
      const name = decode(trimmed.slice(TOOL_SCHEME.length));
      if (name === null || name === '') continue;
      tools.add(name);
      kept.push(trimmed);
    }
  }
  return {
    mcpServers,
    namespaces,
    tools,
    refs: kept,
    empty: mcpServers.size === 0 && namespaces.size === 0 && tools.size === 0,
  };
}

/**
 * Whether one tool's owning group is a configured lazy group, or the exact tool
 * itself is named by a `tool://` ref.
 *
 * MCP membership follows the same server matching used for enablement: the
 * namespace name (`mcp__<server>`), its aliases, or the tool prefix, so a
 * project that set a bare server alias still matches. A namespace ref matches
 * the namespace name or any alias.
 */
export function matchesLazySchemaRef(
  refs: LazySchemaRefs,
  toolName: string,
  namespace: LazySchemaNamespace | undefined,
): boolean {
  if (refs.empty) return false;
  if (refs.tools.has(toolName)) return true;
  if (namespace === undefined) return false;
  const nsName = namespace.name;
  const aliases = namespace.aliases ?? [];
  if (refs.namespaces.has(nsName) || aliases.some((alias) => refs.namespaces.has(alias))) return true;
  for (const server of refs.mcpServers) {
    if (nsName === server || nsName === `mcp__${server}` || aliases.includes(server)) return true;
    if (nsName.startsWith('mcp__') && toolName.startsWith(`mcp__${server}__`)) return true;
  }
  return false;
}

/** The registry facts one projection pass needs. */
export interface NoSchemaTool {
  readonly name: string;
  readonly exposure?: string | undefined;
  readonly namespace?: LazySchemaNamespace | undefined;
}

/** The recorded per-tool selection mode; `null` means no explicit record. */
export type ToolSchemaMode = 'no-schema' | 'schema';

/**
 * The branch selection input. A function instead of a materialized set keeps one
 * replay/view per operation and avoids carrying wide mutable snapshots through
 * unrelated callers.
 */
export interface NoSchemaSelection {
  readonly mode: (name: string) => ToolSchemaMode | null;
  /** True only when module activation is the tool's sole membership source. */
  readonly moduleDefault?: ((name: string) => boolean) | undefined;
}

/** Why a requested no-schema tool is not withheld right now. */
export type NoSchemaInactiveReason = 'codemode_unavailable' | 'model_only' | 'shadowed';

/**
 * One operation's no-schema projection.
 *
 * `requested` accounts for explicit preferences, configuration and module
 * defaults. Only `withheld` may be used to hide declarations. `inactive`
 * records why a requested tool still needs its schema.
 */
export interface NoSchemaPlan {
  readonly active: boolean;
  /** Raw config matches, even when overridden by a branch selection. */
  readonly configured: ReadonlySet<string>;
  readonly requested: ReadonlySet<string>;
  readonly withheld: ReadonlySet<string>;
  readonly inactive: ReadonlyMap<string, NoSchemaInactiveReason>;
}

export interface NoSchemaPlanInput {
  /** The caller owns activation and admission for its loadout or selection. */
  readonly codemodeUsable: boolean;
  readonly refs: readonly string[];
  readonly selection: NoSchemaSelection;
  /** One registry snapshot for this operation; the caller already has it. */
  readonly tools: readonly NoSchemaTool[];
  readonly shadowed?: ReadonlySet<string> | undefined;
}

/**
 * Compute the one no-schema projection for an operation.
 *
 * A `[no-lazy]` selection overrides a configured default for that exact tool.
 * Model-only tools are never withheld: they cannot be called through Codemode,
 * and hiding their declaration would strand them. The caller supplies a
 * snapshot; execution mode governs call routing, not schema visibility.
 */
export function planNoSchema(input: NoSchemaPlanInput): NoSchemaPlan {
  const refs = parseLazySchemaRefs(input.refs);
  const configured = new Set<string>();
  const requested = new Set<string>();
  const withheld = new Set<string>();
  const inactive = new Map<string, NoSchemaInactiveReason>();
  for (const tool of input.tools) {
    const mode = input.selection.mode(tool.name);
    const matched = matchesLazySchemaRef(refs, tool.name, tool.namespace);
    if (matched) configured.add(tool.name);
    const moduleDefault = mode === null && input.selection.moduleDefault?.(tool.name) === true;
    if (mode === 'schema' || (mode === null && !matched && !moduleDefault)) continue;
    requested.add(tool.name);
    if (tool.name === 'codemode' || tool.exposure === 'model-only') {
      inactive.set(tool.name, 'model_only');
      continue;
    }
    if (!input.codemodeUsable) {
      inactive.set(tool.name, 'codemode_unavailable');
      continue;
    }
    if (input.shadowed?.has(tool.name)) {
      inactive.set(tool.name, 'shadowed');
      continue;
    }
    withheld.add(tool.name);
  }
  return { active: input.codemodeUsable, configured, requested, withheld, inactive };
}
