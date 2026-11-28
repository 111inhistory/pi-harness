import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DEFAULT_MAX_LINES, createCodemodeExtension, type ExtensionAPI, type ExtensionContext, type ExtensionToolContext, type ToolDefinition } from '@earendil-works/pi-coding-agent';
import { CodemodeSandbox, parseCodemodeSource, renderToolSample, type CodemodeErrorKind, type CodemodeTool, type CodemodeJsonSchema, toCodemodeIdentifier } from '@earendil-works/pi-codemode';
import type { AgentTool, AgentToolResult } from '@earendil-works/pi-agent-core';
import type { ClassifierContext, ImagesContext, ModelType, Usage } from '@earendil-works/pi-ai';
import { DEFAULT_HARNESS_CONFIG, type HarnessConfigProvider } from '../harness-config.ts';
import { promptString } from '../prompt-text.ts';
import { planNoSchema } from './lazy-schemas.ts';
import { effectiveCodemodeMode } from './codemode-mode.ts';
import { createToolAccessView } from './tool-access-view.ts';
import { clipText } from '../text-output.ts';

const codemodeScope = promptString('native-discovery.json', 'codemodeScope');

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

/**
 * A fixed-shape usage snapshot. Accumulation mutates its numeric fields, so the
 * accumulator owns this copy instead of the producer's result object.
 */
function ownUsage(value: Usage): Usage {
  return { ...value, cost: { ...value.cost } };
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
          if (type === 'classifier') {
            const model = registry.getModelOfType('classifier', provider, id);
            if (!model) throw new Error('Classifier is not in the model catalog.');
            const result = await registry.classify(model, context as ClassifierContext, { signal });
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
            signal,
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
  return description.replace(/^.*searchTools.*$/gm, () => codemodeScope);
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
export function withoutWithheldDeclarations(description: string, withheld: ReadonlySet<string>): string {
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
    const markerIndex = block.indexOf(marker);
    if (markerIndex < 0) { parts.push(block); continue; }
    const fenceStart = markerIndex + marker.length;
    if (!block.startsWith('```ts\n', fenceStart)) { parts.push(block); continue; }
    const fenceEnd = block.indexOf('\n```', fenceStart);
    if (fenceEnd < 0) { parts.push(block); continue; }
    parts.push(block.slice(0, markerIndex) + block.slice(fenceEnd + 4));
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
): () => ReadonlySet<string> {
  let hiddenDeclarations = new Set<string>();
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
          const codemodeDescription = changes?.descriptions?.['codemode'];
          const descriptions = codemodeDescription === undefined
            ? changes?.descriptions
            : { ...changes?.descriptions, codemode: scopeDescription(withoutWithheldDeclarations(codemodeDescription, lazy)) };
          if (changes === undefined && lazy.size === 0) return undefined;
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
          const active = new Set(pi.getActiveTools());
          const admits = permitsFor(ctx);
          const tools = ctx.tools.filter((tool) => tool.name !== 'codemode' && active.has(tool.name) && admits(tool.name));
          const declarations = new Map(tools.map((tool) => [tool.name, renderToolSample(declaration(tool,
            pi.getAllTools().find((entry) => entry.name === tool.name)?.promptGuidelines))]));
          const summaries = new Map(tools.map((tool) => [tool.name, summary(tool)]));
          const calls: { id: string; name: string; args: string; status: 'running' | CodemodeNestedCallStatus; durationMs?: number; error?: string }[] = [];
          const publish = () => onUpdate?.({ content: [], details: { calls: calls.map((call) => ({ ...call })) } });
          let usage: Usage | undefined;
          const addUsage = (next: Usage | undefined) => {
            if (!next) return;
            if (!usage) { usage = ownUsage(next); return; }
            for (const key of ['input', 'output', 'cacheRead', 'cacheWrite', 'totalTokens'] as const) usage[key] += next[key];
            for (const key of ['input', 'output', 'cacheRead', 'cacheWrite', 'total'] as const) usage.cost[key] += next.cost[key];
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
                ...modelGlobals(ctx, addUsage),
              ],
            });
            const result = await sandbox.execute(parsed.code, { ...(signal ? { signal } : {}), store: readStore(ctx) });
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
              ...(usage ? { usage: ownUsage(usage) } : {}),
              ...(result.ok ? {} : { isError: true }),
            };
          } finally {
            try { await sandbox?.close(); } finally { reservation?.(); }
          }
        },
      });
    },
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
    return new Set(active.filter((name) =>
      (!codemodeActive || !hiddenDeclarations.has(name)) && !lazy.has(name)));
  };
}
