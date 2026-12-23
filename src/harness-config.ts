/** Resolve external Harness settings once per root, then share typed values. */
import path from 'node:path';
import { getAgentDir, type ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { configLifecycleFor, createSyncSlotToken, type ConfigContext } from './config-lifecycle.ts';
import { configPaths, readConfigDocument, requireConfigVersion, type ConfigLocation, type ConfigScope } from './config-storage.ts';
import type { BudgetProfile } from './subagent/job-budget.ts';
import { promptString } from './prompt-text.ts';

export interface RoutingRetryConfig {
  readonly maxAttempts: number;
  readonly baseDelayMs: number;
  readonly maxDelayMs: number;
  readonly jitterRatio: number;
}
export interface ConfiguredModelRef {
  readonly provider: string;
  readonly id: string;
}
export interface CapabilitySearchLimits {
  readonly tools: number;
  readonly mcp: number;
  readonly skills: number;
  readonly skillBodies: number;
  readonly requestTokens: number;
  readonly descriptionChars: number;
  readonly skillBodyChars: number;
}
export interface HarnessConfig {
  readonly classifier: { readonly models: readonly ConfiguredModelRef[] };
  readonly image: { readonly models: readonly ConfiguredModelRef[] };
  readonly hooks: { readonly timeoutMs: number };
  readonly subagent: {
    readonly maxDepth: number;
    /**
     * Live batches among one parent's direct children. A batch counts once
     * while any of its members is live.
     */
    readonly maxActiveBatches: number;
    /** Live direct children of one parent, every kind together. */
    readonly maxActiveSubagents: number;
    /** The Inherited subset of {@link maxActiveSubagents}. */
    readonly maxActiveInheritedSubagents: number;
    readonly budgetsByDepth: Readonly<Record<number, BudgetProfile>>;
    readonly inheritedToolWaitMs: number;
    readonly routingRetry: RoutingRetryConfig;
    /** Resolved text, after applying global and trusted-project patches. */
    readonly prompts: { readonly common: string; readonly inherited: string };
  };
  readonly capability: {
    readonly noSelectionLimit: number;
    readonly pruneOnCompaction: boolean;
    /**
     * Blacklist patterns (exact names, a trailing `*` prefix, or
     * `mcp://server` / `namespace://name`) applied as the `startup` source.
     * At a chain root, an explicit base/Preset selection can override the local
     * startup ban while keeping the stored record; in child sessions the same
     * patterns act as an ancestor fence that no child base or Preset can lift.
     * Ordinary activation and discovery always respect active bans. An explicit
     * branch `blacklist remove` can override the matching target for the session.
     */
    readonly blacklist: readonly string[];
    /**
     * Explicit server, namespace or exact tool refs whose schemas are projected
     * lazily while Codemode is available, in either execution mode. Member
     * names stay visible; parameter and return schemas move behind Codemode's
     * `api()` / `describe()`. Default `[]` keeps every native declaration unchanged.
     */
    readonly lazySchemas: readonly string[];
    readonly budget: BudgetProfile;
    readonly search: {
      readonly bm25: { readonly k: number; readonly b: number; readonly d: number };
      readonly limits: CapabilitySearchLimits;
    };
  };
  readonly codemode: {
    readonly memoryLimitBytes: number;
    readonly defaultMaxOutputTokens: number;
  };
  readonly shell: {
    readonly autoBackgroundAfterMs: number;
    /**
     * Longest a shell call keeps waiting for a terminal state before handing the
     * running job back as a background job. `timeout` still bounds total runtime;
     * this only decides when the tool call itself returns.
     */
    readonly maxForegroundWaitMs: number;
    readonly preflight: boolean;
    readonly approval: {
      readonly enabled: boolean;
      readonly mode: 'ask' | 'auto' | 'yolo';
      readonly command: readonly string[];
      readonly ruleFiles: readonly string[];
      readonly commandTimeoutMs: number;
      readonly manualTimeoutMs: number;
      readonly notificationUrl: string;
      readonly reviewer: {
        readonly enabled: boolean;
        readonly provider: string;
        readonly model: string;
        readonly timeoutMs: number;
      };
    };
  };
  readonly btw: {
    /** Fewest rows the docked `/btw` panel may occupy; a shorter terminal refuses to open. */
    readonly panelMinRows: number;
  };
}

export const DEFAULT_HARNESS_CONFIG: HarnessConfig = {
  classifier: { models: [] },
  image: { models: [] },
  hooks: { timeoutMs: 5000 },
  subagent: {
    maxDepth: 2,
    // Prior aggregate allowance of four Fresh plus three Inherited children
    // keeps its slot count: seven direct children of one parent.
    maxActiveBatches: 4,
    maxActiveSubagents: 7,
    maxActiveInheritedSubagents: 3,
    budgetsByDepth: {
      1: { modelCalls: { soft: 160, hard: 200 }, activeTimeMs: { soft: 5_400_000, hard: 7_200_000 }, lifetimeMs: 86_400_000 },
      2: { modelCalls: { soft: 80, hard: 100 }, activeTimeMs: { soft: 2_700_000, hard: 3_600_000 }, lifetimeMs: 43_200_000 },
    },
    inheritedToolWaitMs: 10_000,
    routingRetry: { maxAttempts: 3, baseDelayMs: 500, maxDelayMs: 8_000, jitterRatio: 0.25 },
    prompts: { common: '', inherited: promptString('subagent-turns.json', 'inheritedContext') },
  },
  capability: {
    noSelectionLimit: 3,
    pruneOnCompaction: true,
    blacklist: [],
    lazySchemas: [],
    budget: { modelCalls: { soft: 16, hard: 20 }, activeTimeMs: { soft: 180_000, hard: 360_000 }, lifetimeMs: 600_000 },
    search: {
      bm25: { k: 0.9, b: 0.9, d: 0 },
      limits: { tools: 8, mcp: 8, skills: 6, skillBodies: 6, requestTokens: 128, descriptionChars: 240, skillBodyChars: 60_000 },
    },
  },
  codemode: { memoryLimitBytes: 256 * 1024 * 1024, defaultMaxOutputTokens: 10_000 },
  shell: {
    autoBackgroundAfterMs: 60_000,
    maxForegroundWaitMs: 180_000,
    preflight: true,
    approval: {
      enabled: false, mode: 'auto', command: [], ruleFiles: [], commandTimeoutMs: 10_000, manualTimeoutMs: 30_000,
      notificationUrl: '',
      reviewer: { enabled: true, provider: 'openai-codex', model: 'codex-auto-review', timeoutMs: 90_000 },
    },
  },
  btw: { panelMinRows: 8 },
};

export class HarnessConfigError extends Error {
  readonly source: string;
  readonly field: string;
  constructor(source: string, field: string, reason: string) {
    super(`${source}: ${field || 'config'} ${reason}`);
    this.name = 'HarnessConfigError';
    this.source = source;
    this.field = field;
  }
}

function object(value: unknown, source: string, field: string): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new HarnessConfigError(source, field, 'must be an object.');
  }
  return value as Record<string, unknown>;
}

function promptPatch(base: string, value: unknown, source: string, field: string): string {
  const patch = object(value, source, field);
  for (const key of Object.keys(patch)) {
    if (key !== 'replace' && key !== 'append') throw new HarnessConfigError(source, `${field}.${key}`, 'is unknown.');
    if (typeof patch[key] !== 'string') throw new HarnessConfigError(source, `${field}.${key}`, 'must be a string.');
  }
  const text = typeof patch.replace === 'string' ? patch.replace : base;
  const append = typeof patch.append === 'string' ? patch.append : '';
  return append === '' ? text : text === '' ? append : `${text}\n\n${append}`;
}

function numberValue(value: unknown, source: string, field: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new HarnessConfigError(source, field, 'must be a finite number.');
  if (field.startsWith('capability.search.bm25.')) {
    if (value < 0 || (field.endsWith('.b') && value > 1)) throw new HarnessConfigError(source, field, 'is outside the BM25 range.');
  } else if (field === 'subagent.routingRetry.jitterRatio') {
    if (value < 0 || value > 1) throw new HarnessConfigError(source, field, 'must be between 0 and 1.');
  } else if (!Number.isSafeInteger(value) || value < 1) {
    throw new HarnessConfigError(source, field, 'must be a positive safe integer.');
  }
  return value;
}

function requireNewBudget(value: unknown, source: string, field: string): void {
  const profile = object(value, source, field);
  for (const key of ['modelCalls', 'activeTimeMs', 'lifetimeMs']) {
    if (!Object.hasOwn(profile, key)) throw new HarnessConfigError(source, `${field}.${key}`, 'is required for a new depth.');
  }
  for (const key of ['modelCalls', 'activeTimeMs']) {
    const limit = object(profile[key], source, `${field}.${key}`);
    for (const bound of ['soft', 'hard']) {
      if (!Object.hasOwn(limit, bound)) throw new HarnessConfigError(source, `${field}.${key}.${bound}`, 'is required for a new depth.');
    }
  }
}

/** Last layer that wrote each numeric field, for relation error messages. */
type FieldOrigins = Map<string, number>;
const GLOBAL_ONLY_FIELDS = new Set([
  'classifier', 'image', 'shell.approval', 'btw', 'codemode', 'capability.search',
  'subagent.routingRetry', 'subagent.inheritedToolWaitMs',
]);

/** The default shape is also the field schema; special nodes are explicit. */
function mergeNode(base: object, value: unknown, source: string, field: string, origins: FieldOrigins, layer: number, scope: ConfigScope): Record<string, unknown> {
  const patch = object(value, source, field);
  const merged: Record<string, unknown> = { ...base };
  for (const [key, item] of Object.entries(patch)) {
    const child = field === '' ? key : `${field}.${key}`;
    if (scope === 'project' && GLOBAL_ONLY_FIELDS.has(child)) {
      throw new HarnessConfigError(source, child, 'is only allowed in global configuration.');
    }
    if (child === 'shell.approval.mode') {
      if (item !== 'ask' && item !== 'auto' && item !== 'yolo') throw new HarnessConfigError(source, child, 'must be ask, auto, or yolo.');
      merged[key] = item;
    } else if (child === 'shell.approval.command') {
      if (!Array.isArray(item) || item.some(entry => typeof entry !== 'string' || entry.trim() === '')) {
        throw new HarnessConfigError(source, child, 'must be an array of non-empty strings.');
      }
      merged[key] = [...item];
    } else if (child === 'shell.approval.ruleFiles') {
      if (!Array.isArray(item) || item.some(entry => typeof entry !== 'string' || entry.trim() === '')) {
        throw new HarnessConfigError(source, child, 'must be an array of non-empty strings.');
      }
      const dir = path.dirname(source);
      merged[key] = item.map(entry => path.isAbsolute(entry) ? entry : path.resolve(dir, entry));
    } else if (child === 'shell.approval.notificationUrl') {
      if (typeof item !== 'string') throw new HarnessConfigError(source, child, 'must be an HTTP(S) URL or an empty string.');
      if (item !== '') {
        let url: URL;
        try { url = new URL(item); }
        catch { throw new HarnessConfigError(source, child, 'must be an HTTP(S) URL or an empty string.'); }
        if (url.protocol !== 'http:' && url.protocol !== 'https:') {
          throw new HarnessConfigError(source, child, 'must be an HTTP(S) URL or an empty string.');
        }
      }
      merged[key] = item;
    } else if (child === 'shell.approval.reviewer.provider' || child === 'shell.approval.reviewer.model') {
      if (typeof item !== 'string' || item.trim() === '') throw new HarnessConfigError(source, child, 'must be a non-empty string.');
      merged[key] = item;
    } else if (child === 'classifier.models' || child === 'image.models') {
      if (!Array.isArray(item)) throw new HarnessConfigError(source, child, 'must be an array of model identities.');
      merged[key] = item.map((entry, index): ConfiguredModelRef => {
        const location = `${child}.${index}`;
        const model = object(entry, source, location);
        const { provider, id } = model;
        if (Object.keys(model).some(name => name !== 'provider' && name !== 'id')
            || typeof provider !== 'string' || provider.trim() === ''
            || typeof id !== 'string' || id.trim() === '') {
          throw new HarnessConfigError(source, location, 'must contain only a non-empty provider and id.');
        }
        return { provider, id };
      });
    } else if (child === 'capability.blacklist') {
      if (!Array.isArray(item) || item.some((entry) => typeof entry !== 'string' || entry.trim() === '')) {
        throw new HarnessConfigError(source, child, 'must be an array of non-empty tool name patterns.');
      }
      merged[key] = scope === 'project' ? [...new Set([...(merged[key] as readonly string[]), ...item])] : [...item];
      origins.set(child, layer);
    } else if (child === 'capability.lazySchemas') {
      // Whole-list replacement: the project layer overrides, never appends to, the
      // global list, so a group cannot stay lazy through a forgotten inherited ref.
      if (!Array.isArray(item) || item.some((entry) => typeof entry !== 'string' || entry.trim() === '')) {
        throw new HarnessConfigError(source, child, 'must be an array of non-empty MCP or namespace refs.');
      }
      merged[key] = [...item];
      origins.set(child, layer);
    } else if (field === 'subagent.budgetsByDepth') {
      const depth = /^[1-9][0-9]*$/.test(key) ? Number(key) : Number.NaN;
      if (!Number.isSafeInteger(depth)) throw new HarnessConfigError(source, child, 'must name a positive integer depth.');
      const previous = merged[key];
      if (previous === undefined) requireNewBudget(item, source, child);
      const profile = previous === undefined ? DEFAULT_HARNESS_CONFIG.subagent.budgetsByDepth[1]! : object(previous, source, child);
      merged[key] = mergeNode(profile, item, source, child, origins, layer, scope);
    } else if (!Object.hasOwn(merged, key)) {
      throw new HarnessConfigError(source, child, 'is unknown.');
    } else {
      const previous = merged[key];
      if (field === 'subagent.prompts') merged[key] = promptPatch(previous as string, item, source, child);
      else if (typeof previous === 'number') {
        merged[key] = numberValue(item, source, child);
        origins.set(child, layer);
      } else if (typeof previous === 'boolean') {
        if (typeof item !== 'boolean') throw new HarnessConfigError(source, child, 'must be a boolean.');
        merged[key] = item;
        origins.set(child, layer);
      } else merged[key] = mergeNode(previous as object, item, source, child, origins, layer, scope);
    }
  }
  return merged;
}

/**
 * Layers compose before they are judged: a global value may be completed by a
 * trusted project value. Relations are therefore checked once on the final
 * snapshot, and each violation is attributed to the last layer that touched
 * either side of the relation.
 */
function validateRelations(config: HarnessConfig, origins: FieldOrigins, sources: readonly string[]): void {
  const layerOf = (field: string): number => origins.get(field) ?? -1;
  const fail = (fields: readonly string[], field: string, reason: string): never => {
    const layer = Math.max(...fields.map(layerOf));
    throw new HarnessConfigError(layer < 0 ? sources.at(-1) ?? '' : sources[layer]!, field, reason);
  };
  const budget = (profile: BudgetProfile, field: string): void => {
    for (const key of ['modelCalls', 'activeTimeMs'] as const) {
      if (profile[key].soft > profile[key].hard) {
        fail([`${field}.${key}.hard`, `${field}.${key}.soft`], `${field}.${key}.hard`, 'must be at least soft.');
      }
    }
  };
  budget(config.capability.budget, 'capability.budget');
  for (const [depth, profile] of Object.entries(config.subagent.budgetsByDepth)) {
    budget(profile, `subagent.budgetsByDepth.${depth}`);
  }
  for (let depth = 1; depth <= config.subagent.maxDepth; depth++) {
    if (!config.subagent.budgetsByDepth[depth]) {
      fail(['subagent.maxDepth'], `subagent.budgetsByDepth.${depth}`, 'is required by subagent.maxDepth.');
    }
  }
  const shell = config.shell;
  if (shell.autoBackgroundAfterMs > shell.maxForegroundWaitMs) {
    fail(['shell.autoBackgroundAfterMs', 'shell.maxForegroundWaitMs'], 'shell.autoBackgroundAfterMs', 'must not exceed maxForegroundWaitMs.');
  }
  const retry = config.subagent.routingRetry;
  if (retry.maxDelayMs < retry.baseDelayMs) {
    fail(['subagent.routingRetry.maxDelayMs', 'subagent.routingRetry.baseDelayMs'], 'subagent.routingRetry.maxDelayMs', 'must be at least baseDelayMs.');
  }
}

export interface HarnessConfigLayer { readonly value: unknown; readonly source: string; readonly scope?: ConfigScope }

/** Apply text patches in layer order, rather than merging patch objects. */
export function resolveHarnessConfig(layers: readonly HarnessConfigLayer[] = []): HarnessConfig {
  let config = DEFAULT_HARNESS_CONFIG;
  const origins: FieldOrigins = new Map();
  for (const [index, layer] of layers.entries()) {
    config = mergeNode(config, layer.value, layer.source, '', origins, index, layer.scope ?? 'global') as unknown as HarnessConfig;
  }
  validateRelations(config, origins, layers.map((layer) => layer.source));
  return config;
}

export type LoadHarnessConfigOptions = ConfigLocation;
export const HARNESS_CONFIG_VERSION = 1;

export function harnessConfigBody(value: unknown, source: string): Record<string, unknown> {
  const document = requireConfigVersion(value, HARNESS_CONFIG_VERSION);
  if (document.ok) return document.body;
  if (document.reason === 'not_object') throw new HarnessConfigError(source, '', 'must contain a JSON object.');
  throw new HarnessConfigError(source, 'version', `must be ${document.expected}. Run the offline config v1 migration for unversioned files.`);
}

export function loadHarnessConfig(location: LoadHarnessConfigOptions): HarnessConfig {
  const layers: HarnessConfigLayer[] = [];
  for (const { path: file, scope } of configPaths(location, 'harness.json', 'global-and-project')) {
    const document = readConfigDocument(file, 'json');
    if (document.status === 'missing') continue;
    if (document.status === 'read_error') throw document.error;
    if (document.status === 'parse_error') throw new HarnessConfigError(file, '', 'must contain valid JSON.');
    layers.push({ source: file, scope, value: harnessConfigBody(document.value, file) });
  }
  return resolveHarnessConfig(layers);
}

export type HarnessConfigProvider = (ctx: ConfigContext) => HarnessConfig;
type ConfigHost = Pick<ExtensionAPI, 'on'> & { readonly events?: ExtensionAPI['events'] };
const CONFIG_CHANNEL = 'pi-harness:config-provider';
interface ConfigExchange { provider?: HarnessConfigProvider }
const localProviders = new WeakMap<ConfigHost, HarnessConfigProvider>();

const HARNESS_SLOT = createSyncSlotToken({ name: 'harness.json', load: ctx =>
  loadHarnessConfig({ cwd: ctx.cwd, agentDir: getAgentDir(), projectTrusted: ctx.isProjectTrusted() }),
});

/** One provider per SDK surface; child surfaces receive their root's snapshot. */
export function harnessConfigFor(pi: ConfigHost, fixed?: HarnessConfig): HarnessConfigProvider {
  const local = pi.events === undefined ? localProviders.get(pi) : undefined;
  if (local !== undefined) return local;
  // Entry points have distinct APIs; their resource loader's native bus is shared.
  const exchange: ConfigExchange = {};
  pi.events?.emit(CONFIG_CHANNEL, exchange);
  if (exchange.provider !== undefined) return exchange.provider;
  let provider: HarnessConfigProvider;
  if (fixed !== undefined) provider = () => fixed;
  else {
    const slot = configLifecycleFor(pi).bindSyncSlot(HARNESS_SLOT);
    provider = ctx => slot.read(ctx).value;
  }
  if (pi.events === undefined) localProviders.set(pi, provider);
  pi.events?.on(CONFIG_CHANNEL, data => { (data as ConfigExchange).provider = provider; });
  return provider;
}
