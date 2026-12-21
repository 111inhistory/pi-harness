import type { ModulePlan } from './module-loader.ts';

function lineCount(text: string): number {
  let count = 1;
  for (const _match of text.matchAll(/\r\n|[\n\r\u2028\u2029]/g)) count++;
  return count;
}

/**
 * Pi 1.10's QuickJS labels all eval frames <input>, ignoring sourceURL. Give
 * each factory a disjoint line range, even for identical function bodies.
 * Sorting shortest first minimizes total padding; generate it only at lazy
 * compilation, never in the serialized plan. The hoisted loader goes after
 * the script so its original line numbers and options directive stay intact.
 */
export function injectModuleRuntime(code: string, plan: ModulePlan): string {
  let prefix = 0;
  const modules = plan.modules
    .map(({ descriptor, source }) => ({
      id: descriptor.id,
      virtualId: `harness-module:${descriptor.id}`,
      source: `(function(module,exports,importModule){\n${source}\n})`,
      lines: lineCount(source),
    }))
    .sort((a, b) => a.lines - b.lines)
    .map((module) => {
      const entry = { ...module, prefix };
      prefix += module.lines;
      return entry;
    });
  const resolutions = [
    ...plan.entries.map((entry) => [`\0${entry.specifier}`, entry.descriptor.id]),
    ...plan.modules.flatMap((module) => module.imports.map((entry) =>
      [`${module.descriptor.id}\0${entry.specifier}`, entry.descriptor.id],
    )),
  ];
  return code + String.raw`
function importModule(specifier) {
  if (!importModule.load) {
    const modules = ${JSON.stringify(modules)};
    const byId = new Map(modules.map(module => [module.id, module]));
    const resolutions = new Map(${JSON.stringify(resolutions)});
    const cache = new Map();
    const factories = new Map();
    const functionSource = Function.prototype.toString;
    let compiling;

    // Syntax errors have no function and are captured during eval. Runtime
    // frames also need a source check: user eval and Function share <input>.
    const locate = (frame, line) => {
      const fn = frame.getFunction();
      if (fn === null) return compiling;
      const module = modules.find(m => line > m.prefix + 1 && line <= m.prefix + 1 + m.lines);
      if (module && factories.has(module.id) && module.source.includes(functionSource.call(fn))) return module;
    };
    Error.prepareStackTrace = (_error, frames) => {
      const lines = [];
      for (const frame of frames) {
        const name = frame.getFunctionName() || '<anonymous>';
        if (frame.isNative()) {
          lines.push('    at ' + name + ' (native)');
          continue;
        }
        let file = frame.getFileName();
        let line = frame.getLineNumber();
        if (file === 'codemode.js' && line > ${lineCount(code)}) continue;
        const module = file === '<input>' && locate(frame, line);
        if (module) {
          file = module.virtualId;
          line = Math.min(module.lines, Math.max(1, line - module.prefix - 1));
        }
        const location = file + ':' + line + ':' + frame.getColumnNumber();
        lines.push('    at ' + (frame.getFunction() === null ? location : name + ' (' + location + ')'));
      }
      return lines.join('\n');
    };

    const load = (parent, specifier) => {
      const id = resolutions.get(parent + '\0' + specifier);
      const module = byId.get(id);
      if (!module) throw new Error('Unknown module: ' + specifier);
      if (cache.has(id)) return cache.get(id).exports;
      if (!factories.has(id)) {
        compiling = module;
        try {
          factories.set(id, (0, eval)('\n'.repeat(module.prefix) + module.source));
        } finally {
          compiling = undefined;
        }
      }
      const record = { exports: {} };
      cache.set(id, record);
      try {
        factories.get(id)(record, record.exports, child => load(id, child));
      } catch (error) {
        cache.delete(id);
        throw error;
      }
      return record.exports;
    };
    importModule.load = load;
  }
  return importModule.load('', specifier);
}
`;
}
