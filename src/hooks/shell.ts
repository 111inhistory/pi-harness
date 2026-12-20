type Decision = boolean | undefined;

const MAX_COMMAND_CHARS = 8192;
const MAX_WORDS = 512;
const MAX_SEGMENTS = 64;
const VARIABLE = /^[a-zA-Z_][a-zA-Z0-9_]*$/;
const RESERVED = new Set(['!', '[[', 'if', 'then', 'else', 'elif', 'fi', 'for', 'select', 'while', 'until', 'do', 'done', 'case', 'esac', 'function', 'time', 'coproc']);

interface Word { readonly text: string; readonly bare: boolean; readonly dynamic: boolean; readonly assignment: boolean }
interface Segment {
  readonly verb: string | undefined;
  readonly pipeline: boolean;
  readonly uncertain: 'dynamic' | 'compound' | undefined;
}

/** Recognize a bounded subset of literal POSIX simple commands for Hook matching. */
function segments(command: string): readonly Segment[] | undefined {
  if (command.length > MAX_COMMAND_CHARS) return undefined;
  const result: Segment[] = [];
  let quote: "'" | '"' | undefined;
  let word: Word | undefined;
  let verb: string | undefined;
  let uncertain: Segment['uncertain'];
  let redirect = false;
  let words = 0;
  let afterOperator = false;
  let pipePrecedes = false;
  let segmentStarted = false;

  const append = (char: string, bare: boolean, dynamic = false): void => {
    const assignment = word?.assignment === true || (char === '=' && bare && word?.bare === true && VARIABLE.test(word.text));
    word = { text: (word?.text ?? '') + char, bare: (word?.bare ?? true) && bare, dynamic: (word?.dynamic ?? false) || dynamic, assignment };
  };
  const finishWord = (): void => {
    if (word === undefined) return;
    segmentStarted = true;
    words += 1;
    if (redirect) redirect = false;
    else if (verb === undefined && !word.assignment) {
      verb = word.text;
      if (word.bare && RESERVED.has(verb)) uncertain = 'compound';
      else if (word.dynamic) uncertain = 'dynamic';
    }
    word = undefined;
    afterOperator = false;
  };
  const finishSegment = (pipeFollows = false): boolean => {
    finishWord();
    if (redirect || afterOperator) return false;
    // Both ends of a pipe belong to its pipeline. List separators start a new candidate.
    if (segmentStarted) result.push({ verb, pipeline: pipePrecedes || pipeFollows, uncertain });
    pipePrecedes = pipeFollows;
    segmentStarted = false;
    verb = undefined;
    uncertain = undefined;
    return result.length <= MAX_SEGMENTS;
  };

  for (let index = 0; index < command.length; index++) {
    const char = command[index]!;
    const next = command[index + 1];
    if (quote === "'") {
      if (char === quote) quote = undefined;
      else append(char, false);
      continue;
    }
    if (char === '\\' && quote === '"' && next !== undefined && !'"\\$`\n'.includes(next)) {
      append(char, false);
      continue;
    }
    if (char === '\\') {
      if (next === undefined) return undefined;
      index += 1;
      if (next !== '\n') append(next, false);
      continue;
    }
    // Commands inside compound syntax are intentionally not inspected.
    if (char === '`' || (char === '$' && next === '(')) return undefined;
    if (char === '$' && next === '{') {
      const close = command.indexOf('}', index + 2);
      if (close < 0 || !VARIABLE.test(command.slice(index + 2, close))) return undefined;
      append(command.slice(index, close + 1), quote === undefined, true);
      index = close;
      continue;
    }
    if (quote === '"') {
      if (char === quote) quote = undefined;
      else append(char, false, char === '$');
      continue;
    }
    if (char === "'" || char === '"') { quote = char; append('', false); continue; }
    if (char === '#' && word === undefined) {
      const end = command.indexOf('\n', index);
      if (end < 0) break;
      index = end - 1;
      continue;
    }
    if ('(){}'.includes(char) || (char === '&' && next !== '&') || (char === '<' && next === '<') || (char === '|' && next === '&')) return undefined;
    if (char === '<' || char === '>') {
      if (word !== undefined && word.bare && /^\d+$/.test(word.text)) word = undefined;
      finishWord();
      if (redirect || next === '|') return undefined;
      if (next === '&' || (char === '>' && next === '>')) index += 1;
      redirect = true;
    } else if ('|&;\n'.includes(char)) {
      finishWord();
      if (char === '\n' && afterOperator && !redirect) continue;
      if (char !== '\n' && !segmentStarted) return undefined;
      if (!finishSegment(char === '|' && next !== '|')) return undefined;
      if ((char === '|' || char === '&') && next === char) index += 1;
      afterOperator = char === '|' || char === '&';
    } else if (/\s/.test(char)) {
      finishWord();
    } else {
      append(char, true, '$*?[]~'.includes(char));
    }
    if (words > MAX_WORDS) return undefined;
  }
  return quote === undefined && finishSegment() && words <= MAX_WORDS ? result : undefined;
}

export function shellCommandMatches(command: string, verbs: ReadonlySet<string>, standalone: boolean): Decision {
  const parsed = segments(command);
  if (parsed === undefined) return undefined;
  // A token after a list separator belongs to the top level only outside compound syntax.
  if (standalone && parsed.some(segment => segment.uncertain === 'compound')) return undefined;
  let unknown = false;
  for (const segment of parsed) {
    if (standalone && segment.pipeline) continue;
    if (segment.uncertain) unknown = true;
    else if (segment.verb !== undefined && (verbs.has(segment.verb)
        || (segment.verb.startsWith('/') && verbs.has(segment.verb.slice(segment.verb.lastIndexOf('/') + 1))))) return true;
  }
  return unknown ? undefined : false;
}
