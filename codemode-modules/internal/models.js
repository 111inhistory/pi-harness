'use strict';

function record(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function nonempty(value) {
  return typeof value === 'string' && value.trim() !== '';
}

function options(value = {}, allowed, label) {
  if (!record(value)) throw new Error(`${label} must be an object.`);
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) throw new Error(`${label} does not accept ${key}.`);
  }
  return value;
}

function imageBlock(value, label) {
  if (value?.type !== 'image' || !nonempty(value.data) || !nonempty(value.mimeType)) {
    throw new Error(`${label} must be an image block { type: "image", data, mimeType }.`);
  }
  return { type: 'image', data: value.data, mimeType: value.mimeType };
}

function imageList(value = [], label) {
  if (!Array.isArray(value)) throw new Error(`${label} must be an array of image blocks.`);
  return Array.from(value, (item, index) => imageBlock(item, `${label}[${index}]`));
}

async function candidates(type) {
  const key = type + '.models';
  const stored = load(key);
  const list = stored === undefined ? await models.getDefaults(type) : stored;
  const source = stored === undefined ? key : `load("${key}")`;
  if (!Array.isArray(list)) throw new Error(`${source} must be an array of { provider, id } identities.`);
  if (!list.length) {
    const hint = stored === undefined ? `Set ${key} in global harness.json` : `Clear the branch override with store("${key}", undefined)`;
    throw new Error(`No ${type} model candidates. ${hint} or store("${key}", [{ provider: "...", id: "..." }]).`);
  }
  for (const [index, item] of list.entries()) {
    if (!record(item) || Object.keys(item).length !== 2 || !nonempty(item.provider) || !nonempty(item.id)) {
      throw new Error(`${source}[${index}] must contain only a non-empty provider and id.`);
    }
  }
  return list;
}

// Only skip known incompatibilities before dispatch. Provider errors can be
// ambiguous, including whether an earlier generation was already billed.
async function run(type, images, dispatch) {
  const available = new Map();
  const skipped = [];
  for (const { provider, id } of await candidates(type)) {
    const name = provider + '/' + id;
    if (!available.has(provider)) {
      const list = await models.getAvailableOfType(type, provider);
      available.set(provider, new Map(list.filter(m => m.provider === provider).map(m => [m.id, m])));
    }
    const model = available.get(provider).get(id);
    if (!model) {
      skipped.push(name + ': not available in the current catalog or missing credentials');
      continue;
    }
    if (images.length && (!Array.isArray(model.input) || !model.input.includes('image'))) {
      skipped.push(name + ': does not support image input');
      continue;
    }
    let result;
    try {
      result = await dispatch({ provider, id });
    } catch (error) {
      if (error.name === 'AbortError') throw error;
      throw new Error(`${type} model ${name} call failed: ${error.message}`);
    }
    if (result.stopReason === 'stop') return { name, result };
    if (result.stopReason === 'aborted') {
      const error = new Error(`${type} model ${name} was aborted.`);
      error.name = 'AbortError';
      throw error;
    }
    throw new Error(`${type} model ${name} failed: ${result.errorMessage || result.stopReason}`);
  }
  throw new Error(`No available ${type} model. ${skipped.join('; ')}`);
}

module.exports = { record, nonempty, options, imageBlock, imageList, run };
