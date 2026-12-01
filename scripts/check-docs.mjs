import { execFileSync } from 'node:child_process';
import { readdir, readFile, stat } from 'node:fs/promises';
import { join, dirname, resolve } from 'node:path';

/**
 * Self-check script for documentation assets:
 * 1. Link integrity: ensures all internal relative Markdown links and #anchors point to existing targets.
 * 2. Technical language: verifies writing guidelines from docs/dev/writing-guide.md:
 *    - code fence balance (unclosed ``` blocks)
 *    - avoided packaging verbs (e.g. "进行检查") and vague conditions (e.g. "基本上", "适当")
 *    - mixed half-width punctuation after Chinese characters
 * 3. Optional prose audit: npm run check:docs -- --audit [file ...]
 *    Reports review candidates without failing the check.
 */

const rootDocs = [
  'AGENTS.md',
  'LESSONS.md',
  'README.md',
  'prompts/README.md',
];

const docDirs = [
  'docs',
];

async function collectMarkdownFiles(dir) {
  try {
    const entries = await readdir(dir, { withFileTypes: true });
    const files = [];
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        files.push(...await collectMarkdownFiles(full));
      } else if (entry.name.endsWith('.md')) {
        files.push(full);
      }
    }
    return files;
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
}

const stagedAudit = process.argv.includes('--audit-staged', 2);
const audit = stagedAudit || process.argv.includes('--audit', 2);
const args = process.argv.slice(2).filter(arg => arg !== '--audit' && arg !== '--audit-staged');
let mdFiles = [];

if (stagedAudit) {
  const paths = execFileSync('git', ['diff', '--cached', '--name-only', '--diff-filter=ACMRT', '-z'], { encoding: 'utf8' });
  mdFiles = paths.split('\0').filter(path => path.endsWith('.md'));
} else if (args.length > 0) {
  mdFiles = args;
} else {
  const dirFiles = (await Promise.all(docDirs.map(collectMarkdownFiles))).flat();
  mdFiles = [...rootDocs, ...dirFiles].sort();
}

const linkErrors = [];
const languageErrors = [];
const auditFindings = [];
let totalLinksChecked = 0;

const linkPattern = /\[([^\]]+)\]\(([^)]+)\)/g;

// Packaging phrases and vague conditions defined in docs/dev/writing-guide.md
const packagingPatterns = [
  { pattern: /进行(检查|处理|测试|分析|验证|修改|更新|评估|排查)/g, label: '包装动词 (直接使用动词，不写"进行...")' },
  { pattern: /基本上/g, label: '模糊条件词 (写明具体条件，不用"基本上")' },
  { pattern: /适当/g, label: '模糊条件词 (写明具体条件，不用"适当")' },
];

// Detect explicit references to an implementation phase, not ordinary runtime turns.
const phaseWording = /(?:不纳入|不在)(?:本轮|本阶段|当前[^。；，]{0,24}重构)|不作为(?:本轮|本阶段)配置项|(?:本轮|本阶段)(?:暂不|仅做)|本条目记录/;
// Three consecutive exclusions are a review signal. A single caveat can answer the reader's question.
const stackedExclusions = /不(?:改写|读取|添加|引入|复制|提供|承诺|保证|支持|允许)[^，、。；！？]*[，、]\s*(?:也|且)?不[^，、。；！？]*[，、]\s*(?:也|且)?不/;

const headingCache = new Map();
const htmlAnchorPattern = /<(?:a|span|div|section|h[1-6])\b[^>]*\b(?:id|name)=["']([^"']+)["']/gi;

function slugifyHeading(text) {
  return text
    .trim()
    .toLowerCase()
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/\*([^*]+)\*/g, '$1')
    .replace(/~~([^~]+)~~/g, '$1')
    .replace(/(^|\s)_([^_]+)_(?=\s|$)/g, '$1$2')
    .replace(/[^\p{L}\p{N}\s_-]/gu, '')
    .replace(/\s+/g, '-');
}

async function headingsFor(absPath) {
  let cached = headingCache.get(absPath);
  if (cached !== undefined) return cached;
  const text = await readFile(absPath, 'utf8');
  const slugs = new Set();
  const counts = new Map();
  let inCode = false;
  for (const line of text.split('\n')) {
    if (line.trim().startsWith('```')) { inCode = !inCode; continue; }
    if (inCode) continue;
    for (const htmlAnchor of line.matchAll(htmlAnchorPattern)) {
      const id = htmlAnchor[1].trim().toLowerCase();
      if (id) slugs.add(id);
    }
    const heading = line.match(/^#{1,6}\s+(.+)$/);
    if (!heading) continue;
    const base = slugifyHeading(heading[1]);
    const count = counts.get(base) ?? 0;
    slugs.add(count === 0 ? base : `${base}-${count}`);
    counts.set(base, count + 1);
  }
  headingCache.set(absPath, slugs);
  return slugs;
}

for (const file of mdFiles) {
  const content = stagedAudit
    ? execFileSync('git', ['show', `:${file}`], { encoding: 'utf8' })
    : await readFile(file, 'utf8');
  const lines = content.split('\n');

  // --- 1. Link Check ---
  if (!stagedAudit) {
    let inLinkCode = false;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (line.trim().startsWith('```')) { inLinkCode = !inLinkCode; continue; }
      if (inLinkCode) continue;
      for (const match of line.matchAll(linkPattern)) {
        const rawTarget = match[2].trim();
        if (
          rawTarget.startsWith('http://') ||
          rawTarget.startsWith('https://') ||
          rawTarget.startsWith('mailto:')
        ) {
          continue;
        }

        totalLinksChecked++;
        const hashIndex = rawTarget.indexOf('#');
        const pathPart = hashIndex === -1 ? rawTarget : rawTarget.slice(0, hashIndex);
        let anchorPart = '';
        if (hashIndex !== -1) {
          const rawAnchor = rawTarget.slice(hashIndex + 1);
          try {
            anchorPart = decodeURIComponent(rawAnchor);
          } catch {
            linkErrors.push({
              file,
              line: i + 1,
              rawTarget,
              message: `Invalid anchor encoding: #${rawAnchor}`,
            });
            continue;
          }
        }
        const targetPath = pathPart ? resolve(dirname(file), pathPart) : resolve(file);

        let targetStat;
        try {
          targetStat = await stat(targetPath);
        } catch {
          linkErrors.push({
            file,
            line: i + 1,
            rawTarget,
            message: `Dead link: target does not exist (${pathPart})`,
          });
          continue;
        }

        if (anchorPart && targetStat.isFile() && targetPath.endsWith('.md')) {
          const slugs = await headingsFor(targetPath);
          if (!slugs.has(anchorPart.toLowerCase())) {
            linkErrors.push({
              file,
              line: i + 1,
              rawTarget,
              message: `Dead anchor: #${anchorPart} not found in ${pathPart || file}`,
            });
          }
        }
      }
    }
  }

  // --- 2. Technical Language Check ---
  // Unclosed code fences
  const fences = content.match(/^```/gm) || [];
  if (!stagedAudit && fences.length % 2 !== 0) {
    languageErrors.push({
      file,
      line: lines.length,
      message: `Unclosed code block: odd number of code fences (${fences.length})`,
    });
  }

  // Skip proposals, reviews, and writing-guide itself from prose rule enforcement.
  // Normalize native Windows paths before checking document categories.
  const portableFile = file.replaceAll('\\', '/');
  const isHistoricOrMeta =
    portableFile.includes('/proposals/') ||
    portableFile.includes('/reviews/') ||
    portableFile.endsWith('writing-guide.md');

  if (!isHistoricOrMeta) {
    let inCodeBlock = false;

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (line.trim().startsWith('```')) {
        inCodeBlock = !inCodeBlock;
        continue;
      }
      if (inCodeBlock) continue;

      // Strip inline code blocks before inspecting prose
      const prose = line.replace(/`[^`]+`/g, '');

      if (audit && !/^\s*(?:[|>#]|!\[)/.test(prose)) {
        const phase = phaseWording.exec(prose);
        if (phase) {
          auditFindings.push(`${file}:${i + 1}: 阶段措辞「${phase[0]}」；核对是否应改为当前事实或移入历史记录。`);
        }
        const exclusions = stackedExclusions.exec(prose);
        if (exclusions) {
          const firstClause = exclusions[0].split(/[，、]/, 1)[0];
          auditFindings.push(`${file}:${i + 1}: 连续排除项（从「${firstClause}」开始）；核对是否可先写当前行为。`);
        }
      }

      if (stagedAudit) continue;

      // Check mixed punctuation (Chinese character followed directly by half-width comma or period)
      if (/[\u4e00-\u9fa5],/.test(prose) || /[\u4e00-\u9fa5]\./.test(prose)) {
        languageErrors.push({
          file,
          line: i + 1,
          message: `混用半角标点: 中文正文应使用中文标点 (，。): "${line.trim()}"`,
        });
      }

      // Check packaging verbs and vague conditions
      for (const { pattern, label } of packagingPatterns) {
        pattern.lastIndex = 0;
        if (pattern.test(prose)) {
          languageErrors.push({
            file,
            line: i + 1,
            message: `${label}: "${line.trim()}"`,
          });
        }
      }
    }
  }
}

// Summary
let failed = false;

if (linkErrors.length > 0) {
  failed = true;
  console.error(`\n[Link Check] Found ${linkErrors.length} dead link(s):`);
  for (const err of linkErrors) {
    console.error(`  - ${err.file}:${err.line} -> ${err.rawTarget} (${err.message})`);
  }
} else if (!stagedAudit) {
  console.log(`[Link Check] Passed: verified ${totalLinksChecked} local link(s) across ${mdFiles.length} file(s).`);
}

if (languageErrors.length > 0) {
  failed = true;
  console.error(`\n[Technical Language Check] Found ${languageErrors.length} issue(s):`);
  for (const err of languageErrors) {
    console.error(`  - ${err.file}:${err.line}: ${err.message}`);
  }
} else if (!stagedAudit) {
  console.log('[Technical Language Check] Passed: no violations of the enforced language rules.');
}

if (audit && (!stagedAudit || auditFindings.length > 0)) {
  console.log(`[Prose Audit] ${auditFindings.length} item(s) for review:`);
  for (const finding of auditFindings) console.log(`  - ${finding}`);
}

if (failed) {
  process.exitCode = 1;
}
