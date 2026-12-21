import type { ModulePlan, PreparedModule } from './module-loader.ts';

/**
 * Appends a lazy QuickJS module loader after the user program. Function
 * declarations are hoisted, so the main program keeps its original source
 * line numbers while module factories are compiled only when imported.
 */
export function injectModuleRuntime(code: string, plan: ModulePlan): string {
  const factories = plan.modules.map((module) => `${JSON.stringify(module.descriptor.id)}:${JSON.stringify(module.factorySource)}`).join(',');
  const resolutions = [
    ...plan.entries.map((entry) => `${JSON.stringify(`\u0000${entry.specifier}`)}:${JSON.stringify(entry.descriptor.id)}`),
    ...plan.modules.flatMap((module) => module.imports.map((entry) =>
      `${JSON.stringify(`${module.descriptor.id}\u0000${entry.specifier}`)}:${JSON.stringify(entry.descriptor.id)}`,
    )),
  ].join(',');
  const runtime = `\nfunction importModule(specifier){\n` +
    `const state=importModule.__harnessState||(importModule.__harnessState={factories:Object.assign(Object.create(null),{${factories}}),resolutions:Object.assign(Object.create(null),{${resolutions}}),cache:Object.create(null),compiled:Object.create(null)});\n` +
    `const rewrite=(error,id)=>{if(error&&typeof error.stack==='string')error.stack=error.stack.replace(/<input>:(\\d+)(?::(\\d+))?/g,(_,line,column)=>'harness-module:'+id+':'+Math.max(1,Number(line)-2)+(column===undefined?'':':'+column));return error;};\n` +
    `const decorate=(value,id,seen)=>{if(typeof value==='function'){return function(){try{const result=value.apply(this,arguments);return result&&typeof result.then==='function'?result.catch((error)=>{throw rewrite(error,id);}):result;}catch(error){throw rewrite(error,id);}};}if(value&&typeof value==='object'&&!seen.has(value)){seen.add(value);for(const key of Object.keys(value))value[key]=decorate(value[key],id,seen);}return value;};\n` +
    `const load=(id)=>{const cached=state.cache[id];if(cached!==undefined)return cached.exports;if(!Object.hasOwn(state.factories,id))throw new Error('Unknown module: '+id);const source=state.factories[id];const factory=state.compiled[id]||(state.compiled[id]=(0,eval)(source));const record={exports:{}};state.cache[id]=record;factory(record,record.exports,(child)=>{const key=id+'\\u0000'+child;const childId=Object.hasOwn(state.resolutions,key)?state.resolutions[key]:child;return load(childId);});record.exports=decorate(record.exports,id,new Set());return record.exports;};\n` +
    `const key='\\u0000'+specifier;const id=Object.hasOwn(state.resolutions,key)?state.resolutions[key]:specifier;return load(id);\n` +
    `}\n`;
  return `${code}${runtime}`;
}

/** Returns the prepared modules injected by the host. */
export function preparedFactorySources(plan: ModulePlan): readonly PreparedModule[] {
  return plan.modules;
}
