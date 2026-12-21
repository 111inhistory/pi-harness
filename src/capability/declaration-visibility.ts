/**
 * The native loadout owns the current declaration mask and can preview
 * which tools would reach Codemode after an explicit lazy selection. Other
 * domains read both through this leaf module to avoid importing the loadout.
 *
 * Pi gives each extension its own API object even when they share one resource
 * loader, so a plain WeakMap is not enough: the capability extension publishes
 * its reader on the shared extension bus, and the RPC/subagent extension reads
 * it from that same bus. A host with no bus has no known declaration projection
 * and callers fall back to the registered exposure.
 */

interface LoadoutReader {
  readonly declared: () => ReadonlySet<string> | readonly string[];
  readonly shadowed?: () => ReadonlySet<string>;
  /** Project an explicit lazy selection before the caller writes its branch record. */
  readonly preview?: (branch: readonly unknown[], selected: readonly string[]) => ReadonlySet<string>;
}

interface VisibilityExchange {
  reader?: LoadoutReader;
}

/** The shared-bus subset this module needs; every ExtensionAPI has it. */
interface VisibilityHost {
  readonly events?:
    | {
        emit(event: string, data?: unknown): unknown;
        on(event: string, handler: (data: unknown) => void): unknown;
      }
    | undefined;
}

const CHANNEL = 'pi-harness:declaration-visibility';
const readers = new WeakMap<object, LoadoutReader>();

/** Publish the live declaration reader owned by the native loadout. */
export function setIndependentDeclarations(
  host: object, declared: LoadoutReader['declared'], projection?: Pick<LoadoutReader, 'preview' | 'shadowed'>,
): void {
  readers.set(host, { declared, ...projection });
  // Another extension reads through its own API object; the bus is the only
  // shared object between them.
  (host as VisibilityHost).events?.on(CHANNEL, (data) => {
    const reader = readers.get(host);
    if (reader !== undefined) (data as VisibilityExchange).reader = reader;
  });
}

function loadoutReader(host: object): LoadoutReader | undefined {
  let reader = readers.get(host);
  if (reader === undefined) {
    const exchange: VisibilityExchange = {};
    (host as VisibilityHost).events?.emit(CHANNEL, exchange);
    reader = exchange.reader;
    if (reader !== undefined) readers.set(host, reader);
  }
  return reader;
}

/** The current independent declarations, or null without a native loadout. */
export function independentDeclarations(host: object): ReadonlySet<string> | null {
  const value = loadoutReader(host)?.declared();
  if (value === undefined) return null;
  return value instanceof Set ? value : new Set(value);
}

export function shadowedCodemodeTools(host: object): ReadonlySet<string> | undefined {
  return loadoutReader(host)?.shadowed?.();
}

export function previewCodemodeSelection(
  host: object, branch: readonly unknown[], selected: readonly string[],
): ReadonlySet<string> | undefined {
  return loadoutReader(host)?.preview?.(branch, selected);
}
