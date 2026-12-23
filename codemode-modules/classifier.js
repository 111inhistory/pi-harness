/**
 * `const { judge, choose, score } = importModule("classifier")`
 * `judge(question, state, {criteria?: {true,false}, images?}?)` → {probability}
 * `choose(question, state, {label: description}, {images?}?)` → {choice, probabilities, confidence}
 * `score(question, state, [low,...,high], {images?}?)` → {score, confidence}
 * Store: `classifier.models` overrides global [{provider,id}]; [] disables.
 */
'use strict';

const { record, nonempty, options, imageList, run } = importModule('./internal/models.js');

async function ask(type, instructions, state, criteria, images) {
  if (!nonempty(instructions)) throw new Error('Classifier question must be a non-empty string.');
  if (!record(state)) throw new Error('Classifier state must be an object.');
  const context = { state, questions: { answer: { type, instructions, criteria } } };
  if (images.length) context.images = images;
  const { result, name } = await run('classifier', images, model => models.classify(model, context));
  const answer = result.answers?.answer;
  if (answer?.type !== type) throw new Error(`Classifier model ${name} returned no ${type} answer.`);
  return answer;
}

async function judge(question, state, opts) {
  const { criteria = { true: 'The condition holds.', false: 'The condition does not hold.' }, images } =
    options(opts, ['images', 'criteria'], 'judge() options');
  if (!record(criteria) || Object.keys(criteria).length !== 2 || !nonempty(criteria.true) || !nonempty(criteria.false)) {
    throw new Error('judge() options.criteria must be an object with true and false criteria.');
  }
  return ask('bool', question, state, criteria, imageList(images, 'judge() options.images'));
}

async function choose(question, state, criteria, opts) {
  const { images } = options(opts, ['images'], 'choose() options');
  if (!record(criteria) || !Object.keys(criteria).length
      || !Object.entries(criteria).every(([label, description]) => nonempty(label) && nonempty(description))) {
    throw new Error('choose() criteria must be a non-empty object mapping labels to descriptions.');
  }
  return ask('choice', question, state, criteria, imageList(images, 'choose() options.images'));
}

async function score(question, state, criteria, opts) {
  const { images } = options(opts, ['images'], 'score() options');
  if (!Array.isArray(criteria) || !criteria.length || !Array.from(criteria).every(nonempty)) {
    throw new Error('score() criteria must be a non-empty array of criteria ordered from low to high.');
  }
  return ask('score', question, state, criteria, imageList(images, 'score() options.images'));
}

module.exports = { judge, choose, score };
