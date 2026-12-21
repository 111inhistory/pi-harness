import { stripVTControlCharacters } from 'node:util';
import { Container, Spacer, Text, truncateToWidth, type Component } from '@earendil-works/pi-tui';
import { highlightCode, keyHint, type Theme, type ToolDefinition } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import type { CodemodeToolDetails } from './codemode.ts';

export const CODEMODE_PARAMETERS = Type.Object({
  code: Type.String({ description: 'Raw JavaScript source.' }),
});

export interface CodemodeProgressCall {
  readonly id: string;
  readonly name: string;
  readonly args: string;
  readonly status: 'running' | 'ok' | 'error' | 'cancelled';
  readonly durationMs?: number;
  readonly error?: string;
}

export interface CodemodeProgressDetails {
  readonly calls: readonly CodemodeProgressCall[];
}

export type CodemodeRenderableDetails = CodemodeToolDetails | CodemodeProgressDetails;

const CODE_PREVIEW_LINES = 10;
const CALL_PREVIEW_COUNT = 8;
const OUTPUT_PREVIEW_LINES = 5;
const COLLAPSED_ARGS_CHARS = 80;
const SCRIPT_HEADER = /^Script (?:completed|failed)\nWall time [\d.]+ seconds\nOutput:\n/;

function sanitizeText(text: string): string {
  return stripVTControlCharacters(text)
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F-\x9F\r\uFFF9-\uFFFB]/g, '')
    .replace(/\t/g, '   ');
}

function expandHint(theme: Theme, hidden: number, noun: string): string {
  return `${theme.fg('muted', `... (${hidden} more ${noun},`)} ${keyHint('app.tools.expand', 'to expand')}${theme.fg('muted', ')')}`;
}

function formatDuration(ms: number | undefined): string {
  if (ms === undefined || !Number.isFinite(ms)) return '';
  return ms < 1000 ? `${Math.round(ms)}ms` : `${(ms / 1000).toFixed(1)}s`;
}

function statusIcon(status: CodemodeProgressCall['status'], theme: Theme): string {
  switch (status) {
    case 'running':
      return theme.fg('warning', '…');
    case 'ok':
      return theme.fg('success', '✓');
    case 'error':
      return theme.fg('error', '✗');
    case 'cancelled':
      return theme.fg('muted', '⊘');
  }
}

function formatCall(call: CodemodeProgressCall, theme: Theme, expanded: boolean): string {
  const cleanArgs = sanitizeText(call.args);
  const args = !expanded && cleanArgs.length > COLLAPSED_ARGS_CHARS
    ? `${cleanArgs.slice(0, COLLAPSED_ARGS_CHARS - 3)}...`
    : cleanArgs;
  const duration = formatDuration(call.durationMs);
  let line = `${statusIcon(call.status, theme)} ${theme.fg('toolTitle', sanitizeText(call.name))}`;
  if (args) line += ` ${theme.fg('muted', args)}`;
  if (duration) line += ` ${theme.fg('dim', duration)}`;
  if (expanded && call.error) {
    line += `\n    ${theme.fg('error', sanitizeText(call.error).split('\n').join('\n    '))}`;
  }
  return line;
}

class VisualLinePreview implements Component {
  readonly #text: string;
  readonly #maxVisualLines: number;
  readonly #theme: Theme;
  #cachedWidth: number | undefined;
  #cachedLines: string[] | undefined;

  constructor(text: string, maxVisualLines: number, theme: Theme) {
    this.#text = text;
    this.#maxVisualLines = maxVisualLines;
    this.#theme = theme;
  }

  render(width: number): string[] {
    if (this.#cachedLines !== undefined && this.#cachedWidth === width) {
      return this.#cachedLines;
    }
    const wrapped = new Text(this.#text, 0, 0).render(width);
    const lines = wrapped.length <= this.#maxVisualLines
      ? [...wrapped]
      : [
          ...wrapped.slice(0, this.#maxVisualLines),
          truncateToWidth(expandHint(this.#theme, wrapped.length - this.#maxVisualLines, 'lines'), width, '...'),
        ];
    this.#cachedWidth = width;
    this.#cachedLines = lines;
    return lines;
  }

  invalidate(): void {
    this.#cachedWidth = undefined;
    this.#cachedLines = undefined;
  }
}

export const codemodeRenderers: Pick<
  ToolDefinition<typeof CODEMODE_PARAMETERS, CodemodeRenderableDetails, unknown>,
  'renderCall' | 'renderResult'
> = {
  renderCall(args, theme, context) {
    const title = theme.fg('toolTitle', theme.bold('codemode'));
    const component = context.lastComponent instanceof Container ? context.lastComponent : new Container();
    component.clear();

    const rawCode: unknown = (args as { readonly code?: unknown } | undefined)?.code;
    const isInvalid = rawCode !== undefined ? typeof rawCode !== 'string' : context.argsComplete;
    if (isInvalid) {
      component.addChild(new Text(`${title} ${theme.fg('error', '[invalid arg]')}`, 0, 0));
      return component;
    }

    component.addChild(new Text(title, 0, 0));
    if (typeof rawCode === 'string') {
      const cleanCode = sanitizeText(rawCode).trimEnd();
      if (cleanCode.length > 0) {
        const highlighted = highlightCode(cleanCode, 'javascript').join('\n');
        component.addChild(
          context.expanded
            ? new Text(highlighted, 0, 0)
            : new VisualLinePreview(highlighted, CODE_PREVIEW_LINES, theme),
        );
      }
    }
    return component;
  },

  renderResult(result, options, theme, context) {
    const component = context.lastComponent instanceof Container ? context.lastComponent : new Container();
    component.clear();

    const details = result.details;
    const calls = details?.calls ?? [];
    if (calls.length > 0) {
      const shown = options.expanded ? calls : calls.slice(-CALL_PREVIEW_COUNT);
      const lines = shown.map((call) => formatCall(call, theme, options.expanded));
      if (shown.length < calls.length) {
        lines.unshift(expandHint(theme, calls.length - shown.length, 'earlier calls'));
      }
      component.addChild(new Spacer(1));
      component.addChild(new Text(lines.join('\n'), 0, 0));
    }

    if (!options.isPartial) {
      const rawText = result.content
        .filter((part) => part.type === 'text')
        .map((part) => part.text)
        .join('\n');
      const stripped = rawText.replace(SCRIPT_HEADER, '');
      const cleanOutput = sanitizeText(stripped).trim();
      if (cleanOutput.length > 0) {
        const color = context.isError ? 'error' : 'toolOutput';
        const styled = cleanOutput
          .split('\n')
          .map((line) => theme.fg(color, line))
          .join('\n');
        component.addChild(new Spacer(1));
        if (options.expanded) {
          component.addChild(new Text(styled, 0, 0));
        } else {
          component.addChild(new VisualLinePreview(styled, OUTPUT_PREVIEW_LINES, theme));
          const fullOutputPath = details && 'fullOutputPath' in details ? details.fullOutputPath : undefined;
          if (fullOutputPath) {
            component.addChild(new Text(theme.fg('muted', `Full output: ${sanitizeText(fullOutputPath)}`), 0, 0));
          }
        }
      }

      const durationMs = details && 'durationMs' in details ? details.durationMs : undefined;
      if (durationMs !== undefined) {
        component.addChild(new Spacer(1));
        component.addChild(new Text(theme.fg('muted', `Took ${formatDuration(durationMs)}`), 0, 0));
      }
    }

    return component;
  },
};
