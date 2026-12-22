import type { PendingNamespace } from '@earendil-works/pi-coding-agent';
import { pendingNamespaceOf, toCodemodeIdentifier } from '@earendil-works/pi-codemode';
import { isNativeDiscoveryTool, pendingServerDenial } from './admission.ts';
import { moduleRequirementRef, type ModuleRequirement } from './module-loader.ts';
import { createCapabilityScopeView } from './scope.ts';
import type { ToolTargetRecord } from './targets.ts';
import { activateToolTargets, type ToolAccessApplyHost, type ToolAccessWriter } from './tool-access.ts';
import { createToolAccessView } from './tool-access-view.ts';
import { mcpServerOf, mcpSurfaceLedger, resolveBaseToolSurface } from './tool-surface.ts';

interface DependencyContext {
  readonly host: ToolAccessApplyHost & ToolAccessWriter;
  readonly branch: readonly unknown[];
  readonly registered: readonly ToolTargetRecord[];
  readonly active: ReadonlySet<string>;
  readonly admits: (name: string) => boolean;
  /** Project the entire proposed batch, without granting access to pending members. */
  readonly preview: (names: ReadonlySet<string>, waiting?: ReadonlyMap<PendingNamespace, ModuleRequirement>) => ReadonlySet<string>;
}

function dependencyAccess({ host, branch, registered }: DependencyContext) {
  const scope = createCapabilityScopeView(host);
  const view = createToolAccessView(host, branch, registered, scope);
  const ledger = mcpSurfaceLedger(host);
  const serverDenial = (server: string, hasMember: boolean) => {
    // A registered member has its own effective blacklist, including any
    // explicit base override. Only probe the ban for an unresolved identity.
    const reason = pendingServerDenial(server, view.blocked, scope);
    if (reason && !(hasMember && reason === 'blacklisted')) return reason;
    return ledger?.servers.get(server)?.enabled === false ? 'MCP server disabled' : undefined;
  };
  const denial = (tool: ToolTargetRecord): string | undefined => {
    const { name } = tool;
    if (view.blocked(name)) return 'blacklisted';
    if (!scope.allows(name)) return 'denied by session scope';
    if (name === 'codemode' || isNativeDiscoveryTool(name) || !resolveBaseToolSurface(tool, ledger).codemode) {
      return 'not callable from Codemode';
    }
    const server = name.startsWith('mcp__') && tool.namespace ? mcpServerOf(tool) : undefined;
    return server === undefined ? undefined : serverDenial(server, true);
  };
  return { ledger, denial, serverDenial };
}

export function dependencyError(requirement: ModuleRequirement, reason: string): Error {
  return new Error(`${requirement.location} @requires ${requirement.ref}: ${reason}.`);
}

/** Resolve every known member before waiting. A pending name is never itself an activation target. */
export function planModuleDependencies(
  context: DependencyContext,
  requirements: readonly ModuleRequirement[],
  pending: readonly PendingNamespace[],
  allowActivation: boolean,
) {
  const { registered, active, admits, preview } = context;
  if (!active.has('codemode') || !admits('codemode')) {
    throw dependencyError(requirements[0]!, 'Codemode is no longer available');
  }
  const { ledger, denial, serverDenial } = dependencyAccess(context);
  const byName = new Map(registered.map((tool) => [tool.name, tool]));
  const servers = new Map<string, ToolTargetRecord[]>();
  const byOriginal = new Map<string, ToolTargetRecord>();
  for (const tool of registered) {
    if (!tool.name.startsWith('mcp__') || !tool.namespace?.name.startsWith('mcp__')) continue;
    const server = mcpServerOf(tool);
    if (server === undefined) continue;
    const members = servers.get(server) ?? [];
    members.push(tool);
    servers.set(server, members);
    const original = ledger?.rawToolNames.get(tool.name);
    if (original !== undefined) byOriginal.set(`${server}\0${original}`, tool);
  }

  const byServer = new Map<string, PendingNamespace>();
  const namespaceServers = new Map<string, string>();
  for (const entry of pending) {
    const { namespace } = entry;
    if (!namespace.name.startsWith('mcp__')) continue;
    const server = mcpServerOf({ name: namespace.name, namespace });
    if (server === undefined) continue;
    byServer.set(server, entry);
    namespaceServers.set(namespace.name, server);
  }
  const namespaces = [...namespaceServers.keys()];
  const waiting = new Map<PendingNamespace, ModuleRequirement>();
  const candidates = new Set<string>();
  const groups = requirements.map((requirement) => {
    const container = requirement.kind === 'mcp' && requirement.member === undefined;
    const members: ToolTargetRecord[] = [];
    if (container) {
      for (const member of servers.get(requirement.server) ?? []) {
        if (!denial(member)) members.push(member);
      }
    } else {
      const tool = requirement.kind === 'tool' ? byName.get(requirement.name)
        : byOriginal.get(`${requirement.server}\0${requirement.member}`);
      // An exact Pi name can be fenced before registration. Never guess a Pi
      // name from an original member: normalization can add a hash suffix.
      const known = tool ?? (requirement.kind === 'tool' ? { name: requirement.name } : undefined);
      const reason = known && denial(known);
      if (reason) throw dependencyError(requirement, reason);
      if (tool) members.push(tool);
    }
    if (!allowActivation && !members.length) {
      throw dependencyError(requirement, 'workspace activation requires a trusted project');
    }
    const server = requirement.kind === 'mcp' ? requirement.server
      : namespaceServers.get(pendingNamespaceOf(requirement.name, namespaces) ?? '');
    if (server !== undefined && !members.length) {
      const reason = serverDenial(server, false);
      if (reason) throw dependencyError(requirement, reason);
    }
    const entry = allowActivation && server !== undefined ? byServer.get(server) : undefined;
    if (entry && !waiting.has(entry)) waiting.set(entry, requirement);
    if (!entry && !container && !members.length) throw dependencyError(requirement, 'tool not registered');
    for (const member of members) candidates.add(member.name);
    return { requirement, members, container, pending: entry !== undefined };
  });
  const visible = preview(candidates, waiting);
  const selected = new Map<string, ModuleRequirement>();
  const targets: string[] = [];
  for (const { requirement, members, container, pending } of groups) {
    let found = false;
    for (const { name } of members) {
      if (!visible.has(name)) continue;
      found = true;
      if (selected.has(name)) continue;
      selected.set(name, requirement);
      if (active.has(name) && admits(name)) continue;
      if (!allowActivation) throw dependencyError(requirement, 'workspace activation requires a trusted project');
      targets.push(name);
    }
    if (found || (pending && (container || !members.length))) continue;
    throw dependencyError(requirement, container ? 'no eligible MCP members' : 'shadowed in Codemode');
  }
  return { waiting, selected, targets };
}

export function activateModuleDependencies(
  context: DependencyContext, plan: ReturnType<typeof planModuleDependencies>, schemaRefs: readonly string[],
): void {
  const { host, branch } = context;
  if (!plan.targets.length) return;
  // Module defaults follow the membership lifetime. Only a user selection
  // writes an explicit [lazy] or [no-lazy] preference.
  const result = activateToolTargets(host, host, branch, plan.targets, { schemaRefs, source: 'module' });
  const failed = result.rejected?.members[0] ?? result.skipped[0]?.target;
  const site = plan.selected.get(failed ?? '') ?? plan.selected.get(plan.targets[0]!)!;
  if (result.rejected) throw dependencyError(site, 'activation rejected');
  if (result.recordError) throw dependencyError(site, 'could not record activation');
  if (result.effectError || result.skipped.length) {
    throw dependencyError(site, 'SDK activation failed; recorded selections are retained');
  }
}

/** Diagnose only a concrete failed lookup. Never expose an inactive catalog to guest code. */
export function inactiveDependencyHint(context: DependencyContext, lookup: string): string | undefined {
  const matches = context.registered.filter(({ name }) => toCodemodeIdentifier(name) === lookup);
  const tool = matches[0];
  if (matches.length !== 1 || !tool || context.active.has(tool.name)) return undefined;
  const { denial, ledger } = dependencyAccess(context);
  if (denial(tool) || !context.preview(new Set([tool.name])).has(tool.name)) return undefined;
  const server = tool.namespace?.name.startsWith('mcp__') ? tool.namespace.aliases?.[0] : undefined;
  const ref = moduleRequirementRef(tool.name, server, ledger?.rawToolNames.get(tool.name));
  return `Tool "${tool.name}" is inactive. Load it through Capability or add @requires ${ref} to the module's JSDoc header.`;
}
