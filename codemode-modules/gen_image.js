/**
 * `const { generate } = importModule("gen_image")`
 * `generate(prompt, { images?, aspectRatio?, size? }?)` returns the first image block.
 * `image(block)` displays it; `await saveImage(path, block)` saves it without overwriting.
 * Store: `image.models` overrides global [{provider,id}]; [] disables. `image.options` sets aspectRatio/size defaults; call overrides.
 */
'use strict';

const { nonempty, options, imageBlock, imageList, run } = importModule('./internal/models.js');

function controls(values, label) {
  const result = {};
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined) continue;
    if (!nonempty(value)) throw new Error(`${label}.${key} must be a non-empty string.`);
    result[key] = value.trim();
  }
  return result;
}

async function generate(prompt, opts) {
  if (!nonempty(prompt)) throw new Error('generate() prompt must be a non-empty string.');
  const label = 'generate() options';
  const { images, ...overrides } = options(opts, ['images', 'aspectRatio', 'size'], label);
  const refs = imageList(images, label + '.images');
  const source = 'load("image.options")';
  const defaults = options(load('image.options'), ['aspectRatio', 'size'], source);
  const settings = { ...controls(defaults, source), ...controls(overrides, label) };
  const input = [{ type: 'text', text: prompt }, ...refs];
  const { name, result } = await run('image', refs, model => models.generateImages(model, { input }, settings));
  const first = result.output.find(block => block.type === 'image');
  if (first) return imageBlock(first, 'Image from ' + name);
  const reason = result.output.filter(block => block.type === 'text').map(block => block.text).join('\n');
  throw new Error(`Image model ${name} returned no image. ${reason}`.trimEnd());
}

module.exports = { generate };
