import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export type ToolDiscoveryMode = 'native' | 'namespace' | 'search' | 'hidden';
export type ToolSchemaProjection = 'inline' | 'on-demand';
export type RawMcpExposure = 'direct' | 'codemode' | 'deferred' | 'hidden';

export interface ToolSurface {
  readonly direct: boolean;
  readonly codemode: boolean;
  readonly discovery: ToolDiscoveryMode;
  readonly schema: ToolSchemaProjection;
}

export interface McpServerSurfaceConfig {
  readonly name: string;
  readonly exposure: RawMcpExposure;
  readonly toolExposure?: Readonly<Record<string, RawMcpExposure>>;
  readonly enabled?: boolean;
  /** Deterministic 0-based order from config/registration (not network connect order). */
  readonly order: number;
}

export interface McpServerConfigInput {
  readonly name: string;
  readonly config: {
    readonly exposure?: string | undefined;
    readonly toolExposure?: Readonly<Record<string, string>> | undefined;
    readonly enabled?: boolean | undefined;
  };
}

export interface McpServerExposurePatch {
  readonly enabled?: boolean | undefined;
  readonly exposure?: string | undefined;
  readonly toolExposure?: Readonly<Record<string, string>> | undefined;
}

export interface SurfaceToolInput {
  readonly name: string;
  readonly exposure?: string | undefined;
  readonly namespace?: {
    readonly name: string;
    readonly aliases?: readonly string[] | undefined;
  } | undefined;
}

export interface EffectiveToolSurfaceOptions {
  readonly ledger?: McpSurfaceLedger | undefined;
  readonly codemodeActive: boolean;
  readonly codemodeMode?: string | undefined;
  readonly schemaWithheld?: boolean | undefined;
  readonly shadowed?: boolean;
}

/**
 * Per-host ledger preserving raw MCP exposure and deterministic server order
 * before Pi normalizes `codemode` tools to `exposure: 'deferred'`.
 */
export interface McpSurfaceLedger {
  readonly servers: Map<string, McpServerSurfaceConfig>;
  readonly byNamespace: Map<string, McpServerSurfaceConfig>;
  /** Registered tool name -> original MCP tool name captured at registration. */
  readonly rawToolNames: Map<string, string>;
}

interface LedgerExchange {
  ledger?: McpSurfaceLedger;
}

interface SurfaceBusHost {
  readonly events?:
    | {
        emit(event: string, data?: unknown): unknown;
        on(event: string, handler: (data: unknown) => void): unknown;
      }
    | undefined;
}

const LEDGER_CHANNEL = 'pi-harness:mcp-surface-ledger';
const ledgers = new WeakMap<object, McpSurfaceLedger>();
const subscribed = new WeakSet<object>();

const SERVER_NAME_PATTERN = /^[A-Za-z0-9_-]+$/;
const OVERRIDE_KEYS = new Set(['enabled', 'exposure', 'toolExposure']);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Normalize an MCP server name into Pi's canonical `mcp__<sanitized>` namespace.
 * Replaces non-alphanumeric/underscore characters (including `-`) with `_`.
 */
export function normalizeMcpNamespace(server: string): string {
  return `mcp__${server.replace(/[^A-Za-z0-9_]/g, '_')}`;
}

function normalizeRawMcpExposure(value: unknown): RawMcpExposure | undefined {
  if (value === 'codemode-deferred') return 'codemode';
  if (value === 'direct' || value === 'codemode' || value === 'deferred' || value === 'hidden') {
    return value;
  }
  return undefined;
}

function normalizeToolExposureMap(
  raw: Readonly<Record<string, unknown>> | undefined,
): Readonly<Record<string, RawMcpExposure>> | undefined {
  if (!isRecord(raw)) return undefined;
  const entries: [string, RawMcpExposure][] = [];
  for (const [pattern, exposure] of Object.entries(raw)) {
    const normalized = normalizeRawMcpExposure(exposure);
    if (normalized !== undefined) entries.push([pattern, normalized]);
  }
  return entries.length === 0 ? undefined : Object.fromEntries(entries);
}

function toolPatternRegExp(pattern: string): RegExp {
  const source = pattern
    .split('*')
    .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&'))
    .join('.*');
  return new RegExp(`^${source}$`);
}

export function createMcpSurfaceLedger(): McpSurfaceLedger {
  return {
    servers: new Map(),
    byNamespace: new Map(),
    rawToolNames: new Map(),
  };
}

/**
 * Publish a host's MCP surface ledger on both the per-object WeakMap and the
 * shared extension event bus so sibling ExtensionAPI objects in one session
 * read the same raw exposure facts.
 */
export function publishMcpSurfaceLedger(host: object, ledger: McpSurfaceLedger): void {
  ledgers.set(host, ledger);
  if (!subscribed.has(host)) {
    subscribed.add(host);
    (host as SurfaceBusHost).events?.on(LEDGER_CHANNEL, (data) => {
      const published = ledgers.get(host);
      if (published !== undefined) (data as LedgerExchange).ledger = published;
    });
  }
}

export function mcpSurfaceLedger(host: object | undefined): McpSurfaceLedger | undefined {
  if (host === undefined) return undefined;
  let ledger = ledgers.get(host);
  if (ledger === undefined) {
    const exchange: LedgerExchange = {};
    (host as SurfaceBusHost).events?.emit(LEDGER_CHANNEL, exchange);
    ledger = exchange.ledger;
    if (ledger !== undefined) ledgers.set(host, ledger);
  }
  return ledger;
}

function isSurfaceConfig(entry: McpServerConfigInput | McpServerSurfaceConfig): entry is McpServerSurfaceConfig {
  return 'order' in entry && typeof entry.order === 'number' && !('config' in entry);
}

function toSurfaceConfig(
  entry: McpServerConfigInput | McpServerSurfaceConfig,
  order: number,
): McpServerSurfaceConfig {
  if (isSurfaceConfig(entry)) {
    return {
      ...entry,
      order,
    };
  }
  const exposure = normalizeRawMcpExposure(entry.config.exposure) ?? 'codemode';
  const toolExposure = normalizeToolExposureMap(entry.config.toolExposure);
  return {
    name: entry.name,
    exposure,
    ...(toolExposure === undefined ? {} : { toolExposure }),
    ...(entry.config.enabled === undefined ? {} : { enabled: entry.config.enabled }),
    order,
  };
}

function rebuildNamespaceIndex(ledger: McpSurfaceLedger): void {
  ledger.byNamespace.clear();
  for (const server of ledger.servers.values()) {
    ledger.byNamespace.set(normalizeMcpNamespace(server.name), server);
  }
}

/** Merge config-file servers with extension-registered servers; config wins on namespace clash. */
export function mergeMcpSurfaceServers(
  configured: readonly McpServerConfigInput[],
  extensionServers: readonly McpServerConfigInput[],
): McpServerConfigInput[] {
  const configuredNamespaces = new Set(configured.map((entry) => normalizeMcpNamespace(entry.name)));
  const merged: McpServerConfigInput[] = [...configured];
  for (const ext of extensionServers) {
    if (configuredNamespaces.has(normalizeMcpNamespace(ext.name))) continue;
    merged.push(ext);
  }
  return merged;
}

/** Replace the ledger contents using the provided deterministic server order. */
export function recordMcpConfigServers(
  ledger: McpSurfaceLedger,
  servers: readonly (McpServerConfigInput | McpServerSurfaceConfig)[],
): void {
  ledger.servers.clear();
  ledger.byNamespace.clear();
  for (let index = 0; index < servers.length; index += 1) {
    const normalized = toSurfaceConfig(servers[index]!, index);
    ledger.servers.set(normalized.name, normalized);
    ledger.byNamespace.set(normalizeMcpNamespace(normalized.name), normalized);
  }
}

/**
 * Pi 1.10's MCP adapter labels tools `server/originalName`. Only the server
 * name excludes slashes. ToolInfo later omits the label, and a sanitized or
 * hashed tool ID cannot recover the original name for exposure matching.
 */
export function recordMcpToolRegistration(
  ledger: McpSurfaceLedger,
  tool: { readonly name: string; readonly label: string },
): void {
  const slash = tool.label.indexOf('/');
  if (slash <= 0 || slash === tool.label.length - 1) return;
  ledger.rawToolNames.set(tool.name, tool.label.slice(slash + 1));
}

/** Apply an in-session config patch (such as `/mcp` exposure or enable changes) to the ledger. */
export function updateMcpServerExposure(
  ledger: McpSurfaceLedger,
  serverName: string,
  patch: McpServerExposurePatch,
): void {
  const existing = ledger.servers.get(serverName);
  const exposure = patch.exposure !== undefined
    ? (normalizeRawMcpExposure(patch.exposure) ?? existing?.exposure ?? 'codemode')
    : (existing?.exposure ?? 'codemode');
  const toolExposure = patch.toolExposure !== undefined
    ? normalizeToolExposureMap(patch.toolExposure)
    : existing?.toolExposure;
  const enabled = patch.enabled !== undefined ? patch.enabled : existing?.enabled;
  if (existing === undefined && patch.exposure === undefined && patch.toolExposure === undefined && patch.enabled === undefined) {
    return;
  }
  const updated: McpServerSurfaceConfig = {
    name: serverName,
    exposure,
    ...(toolExposure === undefined ? {} : { toolExposure }),
    ...(enabled === undefined ? {} : { enabled }),
    order: existing?.order ?? ledger.servers.size,
  };
  ledger.servers.set(serverName, updated);
  rebuildNamespaceIndex(ledger);
}

function validateExposures(entry: Record<string, unknown>): boolean {
  if (entry.exposure !== undefined && normalizeRawMcpExposure(entry.exposure) === undefined) return false;
  if (entry.toolExposure !== undefined) {
    if (!isRecord(entry.toolExposure)) return false;
    for (const value of Object.values(entry.toolExposure)) {
      if (normalizeRawMcpExposure(value) === undefined) return false;
    }
  }
  return true;
}

function readDiskConfigFile(
  filePath: string,
  scope: 'global' | 'project',
  servers: Map<string, McpServerConfigInput>,
): void {
  if (!existsSync(filePath)) return;
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(filePath, 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    return;
  }
  if (!isRecord(parsed) || !isRecord(parsed.mcpServers)) return;
  for (const [name, value] of Object.entries(parsed.mcpServers)) {
    if (!SERVER_NAME_PATTERN.test(name) || !isRecord(value)) continue;
    if (value.enabled !== undefined && typeof value.enabled !== 'boolean') continue;
    if (!validateExposures(value)) continue;

    if (scope === 'project' && value.command === undefined && value.url === undefined && value.type === undefined) {
      const base = servers.get(name);
      if (base === undefined) continue;
      if (Object.keys(value).some((key) => !OVERRIDE_KEYS.has(key))) continue;
      servers.set(name, {
        name,
        config: {
          ...base.config,
          ...(value as McpServerConfigInput['config']),
        },
      });
      continue;
    }

    const hasHttp = typeof value.url === 'string' && (value.type === undefined || value.type === 'http' || value.type === 'streamable-http');
    const hasStdio = typeof value.command === 'string' && (value.type === undefined || value.type === 'stdio');
    if (!hasHttp && !hasStdio) continue;

    const ns = normalizeMcpNamespace(name);
    const clash = [...servers.keys()].some((other) => other !== name && normalizeMcpNamespace(other) === ns);
    if (clash) continue;

    servers.set(name, {
      name,
      config: {
        ...(typeof value.exposure === 'string' ? { exposure: value.exposure } : {}),
        ...(isRecord(value.toolExposure) ? { toolExposure: value.toolExposure as Record<string, string> } : {}),
        ...(typeof value.enabled === 'boolean' ? { enabled: value.enabled } : {}),
      },
    });
  }
}

/**
 * Load raw MCP server exposure config from `agentDir/mcp.json`, trusted
 * `<cwd>/.pi/mcp.json`, and extension-registered servers, preserving config order.
 */
export function loadMcpSurfaceConfigFromDisk(
  agentDir: string,
  cwd: string,
  projectTrusted: boolean,
  extensionServers: readonly McpServerConfigInput[] = [],
): McpServerSurfaceConfig[] {
  const servers = new Map<string, McpServerConfigInput>();
  readDiskConfigFile(join(agentDir, 'mcp.json'), 'global', servers);
  if (projectTrusted) {
    readDiskConfigFile(join(cwd, '.pi', 'mcp.json'), 'project', servers);
  }
  const merged = mergeMcpSurfaceServers([...servers.values()], extensionServers);
  return merged.map((entry, index) => toSurfaceConfig(entry, index));
}

export function mcpServerOf(tool: SurfaceToolInput): string | undefined {
  if (tool.namespace?.aliases?.[0]) return tool.namespace.aliases[0];
  if (tool.namespace?.name.startsWith('mcp__')) return tool.namespace.name.slice('mcp__'.length);
  if (tool.name.startsWith('mcp__')) {
    const rest = tool.name.slice('mcp__'.length);
    const sep = rest.indexOf('__');
    return sep > 0 ? rest.slice(0, sep) : undefined;
  }
  return undefined;
}

function findServerForTool(ledger: McpSurfaceLedger, tool: SurfaceToolInput): McpServerSurfaceConfig | undefined {
  for (const alias of tool.namespace?.aliases ?? []) {
    const direct = ledger.servers.get(alias);
    if (direct !== undefined) return direct;
  }
  if (tool.namespace?.name.startsWith('mcp__')) {
    const byNs = ledger.byNamespace.get(tool.namespace.name)
      ?? ledger.byNamespace.get(normalizeMcpNamespace(tool.namespace.name.slice('mcp__'.length)));
    if (byNs !== undefined) return byNs;
  }
  let matched: McpServerSurfaceConfig | undefined;
  let longestPrefix = -1;
  for (const server of ledger.servers.values()) {
    const prefix = `${normalizeMcpNamespace(server.name)}__`;
    if (tool.name.startsWith(prefix) && prefix.length > longestPrefix) {
      matched = server;
      longestPrefix = prefix.length;
    }
  }
  return matched;
}

/** Pi's raw tool exposure order: exact override, ordered wildcards, server default. */
function configuredMcpToolExposure(
  server: McpServerSurfaceConfig,
  rawToolName: string | undefined,
): RawMcpExposure {
  const overrides = server.toolExposure;
  if (overrides !== undefined && rawToolName !== undefined) {
    // Own keys only: Object.prototype names are valid MCP tool names.
    const exact = Object.hasOwn(overrides, rawToolName) ? overrides[rawToolName] : undefined;
    if (exact !== undefined) return exact;
    for (const [pattern, exposure] of Object.entries(overrides)) {
      if (pattern.includes('*') && toolPatternRegExp(pattern).test(rawToolName)) return exposure;
    }
  }
  return server.exposure ?? 'codemode';
}

/**
 * Resolve the raw configured exposure (`direct` / `codemode` / `deferred` / `hidden`)
 * for an MCP tool before Pi's `toToolExposure()` erased `codemode` into `deferred`.
 * Matching uses the original tool name captured at registration, in Pi's order:
 * exact override, ordered wildcards, then the server default.
 */
export function rawMcpToolExposure(
  ledger: McpSurfaceLedger | undefined,
  tool: SurfaceToolInput,
): RawMcpExposure | undefined {
  if (ledger === undefined || !tool.name.startsWith('mcp__')) return undefined;
  const server = findServerForTool(ledger, tool);
  if (server === undefined) return undefined;
  return configuredMcpToolExposure(server, ledger.rawToolNames.get(tool.name));
}

export function mcpServerOrder(ledger: McpSurfaceLedger | undefined, tool: SurfaceToolInput): number {
  return ledger === undefined ? Infinity : (findServerForTool(ledger, tool)?.order ?? Infinity);
}

/**
 * Derive the base tool surface from Pi's registered tool metadata plus the
 * Harness raw MCP exposure ledger. Never guesses `codemode-only` from Pi's
 * `'deferred'` alone.
 */
export function resolveBaseToolSurface(
  tool: SurfaceToolInput,
  ledger?: McpSurfaceLedger,
): ToolSurface {
  if (tool.exposure === 'hidden') {
    return { direct: false, codemode: false, discovery: 'hidden', schema: 'inline' };
  }
  if (tool.exposure === 'model-only') {
    return { direct: true, codemode: false, discovery: 'native', schema: 'inline' };
  }
  if (tool.exposure === 'codemode') {
    return { direct: false, codemode: true, discovery: 'namespace', schema: 'inline' };
  }
  if (tool.exposure === 'deferred') {
    const raw = rawMcpToolExposure(ledger, tool);
    if (raw === 'codemode') {
      return { direct: false, codemode: true, discovery: 'namespace', schema: 'inline' };
    }
    if (raw === 'hidden') {
      return { direct: false, codemode: false, discovery: 'hidden', schema: 'inline' };
    }
    if (raw === 'direct') {
      return { direct: true, codemode: true, discovery: 'native', schema: 'inline' };
    }
    return { direct: true, codemode: true, discovery: 'search', schema: 'inline' };
  }
  return { direct: true, codemode: true, discovery: 'native', schema: 'inline' };
}

/**
 * Derive the effective tool surface under the active Codemode mode and lazy
 * schema projection. Only `native` dual-entry (`both`) tools are projected to
 * `codemode-only` by `codemode.mode === 'only'`.
 */
export function resolveEffectiveToolSurface(
  tool: SurfaceToolInput,
  options: EffectiveToolSurfaceOptions,
): ToolSurface {
  const base = resolveBaseToolSurface(tool, options.ledger);
  // A catalog collision removes only the script route. It never grants a
  // native route to a script-only tool or withholds a surviving declaration.
  if (options.shadowed) return { ...base, codemode: false };
  const schema: ToolSchemaProjection = options.schemaWithheld && base.codemode ? 'on-demand' : 'inline';
  if (options.codemodeActive && options.codemodeMode === 'only'
    && base.direct && base.codemode && base.discovery === 'native'
    && tool.name !== 'capability') {
    return { direct: false, codemode: true, discovery: base.discovery, schema };
  }
  return schema === base.schema ? base : { ...base, schema };
}

export function isCodemodeOnlySurface(surface: ToolSurface): boolean {
  return !surface.direct && surface.codemode;
}
