import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import MiniSearch from 'minisearch';

const [input, packageDirectory] = process.argv.slice(2);
const { documents, cases } = JSON.parse(readFileSync(input, 'utf8'));
const segmenter = new Intl.Segmenter('zh', { granularity: 'word' });
const segments = text => [...segmenter.segment(text)].filter(part => part.isWordLike).map(part => part.segment);
const stop = new Set('的 了 吗 呢 吧 啊 和 与 及 或 而 就 又 都 还 也 再 一下 一个 这个 那个 这些 那些 我 你 他 它 我们 你们 是 把 被 在 给 从 对 到 有 为 让 用 说 看 请 能 可以 the a an of to in on and or is are was be for by with this that it i you we please can could would'.split(' '));
const keep = term => !stop.has(term.toLowerCase());
const compact = text => segments(text).filter(keep);
function withBigrams(text) {
  const words = compact(text);
  for (const run of text.matchAll(/\p{Script=Han}+/gu)) {
    const chars = [...run[0]];
    for (let i = 1; i < chars.length; i++) {
      const pair = chars.slice(i - 1, i + 1).join('');
      if (keep(pair)) words.push(pair);
    }
  }
  return [...new Set(words)];
}
const plain = MiniSearch.getDefault('tokenize');
const variants = { native: plain, 'intl-word': segments, 'intl-stop': compact, 'intl-stop-cjk-bigram': withBigrams };
if (packageDirectory) {
  const require = createRequire(resolve(packageDirectory, 'package.json'));
  const { Segment, useDefault } = require('segmentit');
  const segment = useDefault(new Segment());
  variants.segmentit = text => segment.doSegment(text, { stripStopword: true, stripPunctuation: true }).map(token => token.w);
  const { createTokenizer } = require('@orama/tokenizers/mandarin');
  const { stopwords: chinese } = require('@orama/stopwords/mandarin');
  const { stopwords: english } = require('@orama/stopwords/english');
  const orama = await createTokenizer({ stopWords: [...chinese, ...english] });
  variants['orama-mandarin'] = text => orama.tokenize(text, 'mandarin');
}
const includeBodies = process.env.TOKENIZER_SKILL_BODY === '1';
const grouped = Map.groupBy(documents, doc => doc.id);
const docs = [...grouped].map(([id, chunks]) => {
  const { kind, metadata } = chunks[0];
  if (!includeBodies || kind !== 'skill') return { id, text: metadata };
  const prefix = `${metadata}\n\n`;
  const parts = chunks.map(chunk => {
    if (!chunk.text.startsWith(prefix)) throw new Error(`Missing Skill metadata prefix: ${id}`);
    return chunk.text.slice(prefix.length);
  });
  const body = parts.reduce((text, part, i) => {
    if (i === 0) return part;
    if (!text.endsWith(part.slice(0, 160))) throw new Error(`Missing Skill chunk overlap: ${id}`);
    return text + part.slice(160);
  }, '');
  return { id, text: prefix + body };
});
const settings = JSON.parse(process.env.TOKENIZER_BM25 ?? '[{"k":0.9,"b":0.9,"d":0.5}]');
for (const bm25 of settings) for (const [variant, tokenize] of Object.entries(variants)) {
  const index = new MiniSearch({ fields: ['text'], tokenize, searchOptions: { bm25 } });
  index.addAll(docs);
  const rows = cases.map(sample => {
    const terms = tokenize(sample.query);
    const bounded = terms.slice(0, 128);
    const hits = bounded.length ? index.search(sample.query, { tokenize: () => bounded }) : [];
    const rank = sample.expected ? hits.findIndex(hit => hit.id === sample.expected) + 1 : null;
    return { id: sample.id, kind: sample.kind, terms, rank, top: hits.slice(0, 5).map(hit => ({ id: hit.id, score: +hit.score.toFixed(3) })) };
  });
  const score = subset => ({ positive: subset.filter(row => row.rank !== null).length,
    at1: subset.filter(row => row.rank === 1).length, at5: subset.filter(row => row.rank > 0 && row.rank <= 5).length,
    negatives: subset.filter(row => row.rank === null).length, negativeWithHit: subset.filter(row => row.rank === null && row.top.length).length });
  console.log(JSON.stringify({ variant, bm25, includeBodies, overall: score(rows), byKind: Object.fromEntries([...new Set(rows.map(row => row.kind))]
    .map(kind => [kind, score(rows.filter(row => row.kind === kind))])), rows }));
}
