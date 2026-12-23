/**
 * Adapted from Mastra Code at af1eeff8255:
 *   mastracode/tui/src/tui/components/user-message.ts (sent and pending user messages),
 *   assistant-message.ts (reply markdown), tool-execution-enhanced.ts (the compact tool row),
 *   tool-approval-dialog.ts (the inline "Allow?" card), error-display.ts (the error card) and
 *   status-line.ts (the Working row).
 * The panels, markers, colors, collapsing and wrapping are Mastra Code's. Mastra Code builds them as
 * pi-tui components around its own harness state; here each one renders a managed-agent conversation
 * entry to lines. Mastra Code-only options (always-allow, YOLO, background tasks, tool-specific
 * renderers) have no managed-agent equivalent and are left out.
 */
import { Markdown, truncateToWidth, visibleWidth, wrapTextWithAnsi } from '@earendil-works/pi-tui';
import chalk from 'chalk';
import { truncateAnsi } from './ansi.js';
import { sanitizeAnsiForRendering } from './sanitize-ansi.js';
import { card, fadePanel, halfBlockPanel, promptSurface } from './surface.js';
import {
  BOX_INDENT,
  BOX_INDENT_STR,
  CHAT_INDENT,
  displayModeColor,
  ensureTerminalGlyphContrast,
  getContrastBg,
  getContrastText,
  getMarkdownTheme,
  mastra,
  mastraBrand,
  surfaceShade,
  theme,
  tintHex,
} from './theme.js';

/** Columns of shaded padding on each side of a sent message's text. */
const PAD = 2;

/** A sent user message on the prompt's half-block panel, hugging the text. */
export function userMessage(text: string, width: number): string[] {
  const md = new Markdown(text, 0, 0, getMarkdownTheme(), { color: t => theme.fg('text', t), italic: false });
  const contentWidth = Math.max(1, width - BOX_INDENT_STR.length - PAD * 2);
  const childLines = md.render(contentWidth);
  if (childLines.length === 0) return [];
  const rows = childLines.map(line => {
    // Markdown pads lines with spaces to the full width; trim them, then clamp.
    let content = line.replace(/\s+$/, '');
    if (visibleWidth(content) > contentWidth) content = truncateToWidth(content, contentWidth);
    return `${' '.repeat(PAD)}${content}`;
  });
  const fitWidth = Math.max(...rows.map(r => visibleWidth(r))) + PAD;
  const panelWidth = Math.min(width - BOX_INDENT_STR.length, fitWidth);
  return halfBlockPanel(rows, panelWidth, promptSurface()).map(l => BOX_INDENT_STR + l);
}

/** A message queued behind the active run. */
export function pendingUserMessage(text: string, width: number): string[] {
  return [truncateToWidth(theme.fg('dim', `↳ ${text.trim() || 'Message'} pending…`), width)];
}

/** Assistant text as markdown, indented like Mastra Code's chat. */
export function assistantMessage(text: string, width: number): string[] {
  const trimmed = text.trim();
  if (!trimmed) return [];
  return new Markdown(sanitizeAnsiForRendering(trimmed), CHAT_INDENT, 0, getMarkdownTheme(), {
    color: t => theme.fg('text', t),
  }).render(width);
}

export interface ToolView {
  name: string;
  args: unknown;
  /** `stopped`: still running when its run ended, so no result will come. */
  state: 'running' | 'done' | 'error' | 'stopped';
  output?: string;
}

/** Tools render as Mastra Code's compact rows; the pill is orange outside Mastra Code's modes. */
const COMPACT_TOOL_COLOR = mastra.orange;
/** Mastra Code's default for its "preview lines" setting. */
const PREVIEW_LINE_LIMIT = 2;

/** Compact inline args: key=value pairs cut to one line. */
function argsSummary(args: unknown, toolName: string, width: number): string {
  if (!args || typeof args !== 'object') return '';
  const entries = Object.entries(args as Record<string, unknown>).filter(([, v]) => v !== undefined);
  if (entries.length === 0) return '';
  // Leave room for tool name, status indicator, borders
  const maxLen = Math.max(20, width - toolName.length - 15 - BOX_INDENT * 2);
  const parts: string[] = [];
  let currentLen = 0;
  for (const [key, raw] of entries) {
    let val: string;
    if (typeof raw === 'string') {
      const firstLine = raw.split('\n')[0]!;
      val = firstLine.length > 40 ? firstLine.slice(0, 40) + '…' : firstLine;
      val = `"${val}"`;
    } else if (Array.isArray(raw)) {
      val = `[${raw.length}]`;
    } else if (typeof raw === 'object' && raw !== null) {
      val = '{…}';
    } else {
      val = String(raw);
    }
    const part = `${key}=${val}`;
    if (currentLen + part.length + 2 > maxLen && parts.length > 0) {
      parts.push('…');
      break;
    }
    parts.push(part);
    currentLen += part.length + 2;
  }
  return parts.join(', ');
}

function compactValue(value: unknown): string {
  if (typeof value === 'string') return value === '' ? '""' : value;
  if (value === undefined) return 'undefined';
  if (value === null) return 'null';
  if (Array.isArray(value)) return `[${value.length} items]`;
  if (typeof value === 'object') return '{…}';
  return String(value);
}

/** A JSON result previews as its first three `key: value` pairs. */
function compactJson(output: string): string {
  try {
    const parsed = JSON.parse(output) as unknown;
    if (typeof parsed !== 'object' || parsed === null) return String(parsed);
    if (Array.isArray(parsed)) return `[${parsed.length} items]`;
    return Object.entries(parsed as Record<string, unknown>)
      .slice(0, 3)
      .map(([key, value]) => `${key}: ${compactValue(value)}`)
      .join('\n');
  } catch {
    return '';
  }
}

/** The first lines of a result, or of an error, shown under the tool row. */
function preview(tool: ToolView, summary: string): string {
  const output = (tool.output ?? '')
    .replace(/\x1b\[[0-9;]*m/g, '')
    .trim()
    .replace(/\n\s*\n\s*\n/g, '\n\n');
  if (tool.state === 'error') {
    const lines = output
      .split('\n')
      .map(line => line.trim())
      .filter(Boolean);
    if (lines.some(line => line.startsWith('Validation error:') || line.startsWith('Parameter:')))
      return lines.join(' — ');
    return lines.slice(0, 2).join('\n');
  }
  if (tool.state !== 'done' || !output) return '';
  const shown = compactJson(output) || output;
  if (summary && shown === summary) return '';
  return shown
    .split('\n')
    .map(line => line.trimEnd())
    .filter(Boolean)
    .slice(0, PREVIEW_LINE_LIMIT)
    .join('\n');
}

function wrapPreviewLines(text: string, firstLineWidth: number, continuationWidth: number): string[] {
  const lines: string[] = [];
  let width = firstLineWidth;
  for (const sourceLine of text.split('\n')) {
    if (sourceLine.length === 0) {
      if (lines.length > 0) width = continuationWidth;
      continue;
    }
    let remaining = sourceLine;
    while (remaining.length > width) {
      lines.push(remaining.slice(0, width));
      remaining = remaining.slice(width);
      width = continuationWidth;
    }
    lines.push(remaining);
    width = continuationWidth;
  }
  return lines;
}

/**
 * A tool call as Mastra Code's compact row: the tool name on a colored pill with its arguments on a
 * shaded badge, a ✗ on failure, and the first lines of the result (or error) on a rail closed by ╰──.
 * Failures turn the pill and rail red.
 */
export function toolExecution(tool: ToolView, width: number): string[] {
  const isError = tool.state === 'error';
  const accent = isError ? mastra.red : displayModeColor(COMPACT_TOOL_COLOR);
  const argsBg = isError ? tintHex(mastra.red, 0.15) : surfaceShade(1);
  const rail = ensureTerminalGlyphContrast(tintHex(isError ? mastra.red : displayModeColor(COMPACT_TOOL_COLOR), 0.35));
  const summary = argsSummary(tool.args, tool.name, width);

  const leftHalf = chalk.hex(accent)('▐');
  const rightHalf = summary ? chalk.hex(accent).bgHex(argsBg)('▌') : chalk.hex(accent)('▌');
  const label = `${leftHalf}${chalk.bgHex(accent).hex(getContrastText(accent)).bold(tool.name)}${rightHalf}`;
  const badge = summary
    ? chalk.bgHex(argsBg)(isError ? theme.fg('text', summary) : chalk.hex(accent)(summary)) + chalk.hex(argsBg)('▌')
    : '';
  const status = isError
    ? theme.fg('error', ' ✗')
    : tool.state === 'running'
      ? theme.fg('muted', ' ⋯')
      : tool.state === 'stopped'
        ? theme.fg('dim', ' · no result')
        : '';
  const maxLineWidth = width - BOX_INDENT * 2 - 2;

  const text = preview(tool, summary);
  const detail = text
    ? wrapPreviewLines(text, Math.max(10, maxLineWidth - 4), Math.max(10, maxLineWidth - 4))
        .slice(-PREVIEW_LINE_LIMIT)
        .map(line => truncateAnsi(`  ${chalk.hex(rail)('│')} ${theme.fg('text', line)}`, maxLineWidth))
    : [];
  const lines = [`${label}${badge}${status}`, ...(detail.length ? [...detail, `  ${chalk.hex(rail)('╰──')}`] : [])];
  return lines.map(line => truncateAnsi(line, maxLineWidth));
}

/** One inline row under the pending tool call: ▎ Allow?   y yes  ·  n no */
export function approvalPrompt(width: number): string[] {
  const warning = theme.getTheme().warning;
  const key = (k: string, label: string) => `${chalk.bold.hex(warning)(k)} ${theme.fg('muted', label)}`;
  const options = [key('y', 'yes'), key('n', 'no')];
  const sep = theme.fg('dim', '  ·  ');
  const room = width - 2;
  const label = theme.bold(theme.fg('text', 'Allow?'));
  const line = `${label}   ${options.join(sep)}`;
  if (visibleWidth(line) <= room) return card(warning, [line]);
  return card(warning, [label, options.join(sep)]).map(l => truncateToWidth(l, width));
}

/** Readable names for the context the Platform hands an agent each turn. */
const STATE_LABELS: Record<string, string> = {
  'current-time': 'time',
  'current-time-update': 'time',
  'pinned-knowledge': 'pinned knowledge',
  'knowledge-scopes': 'knowledge scopes',
  'agent-team': 'agents in this conversation',
};

/**
 * Context given to the agent (Mastra Code's state signal): one dim line naming it, with the start
 * of what it said. It's what the agent was told, not something it said, so it stays quiet.
 */
export function stateSignal(tag: string, text: string, width: number): string[] {
  const label = STATE_LABELS[tag] ?? tag.replace(/-/g, ' ');
  const head = `${chalk.hex(mastra.blue)('◇')} ${theme.fg('muted', label)}`;
  // The text often opens with its own heading ("Agents in this conversation:"), already the label.
  let preview = text.replace(/\s+/g, ' ').trim();
  if (preview.toLowerCase().startsWith(`${label.toLowerCase()}:`)) preview = preview.slice(label.length + 1).trim();
  const line = preview ? `${head} ${theme.fg('dim', preview)}` : head;
  return [truncateToWidth(BOX_INDENT_STR + line, width)];
}

/** A note to the agent (Mastra Code's notification card): who it's from, then the start of the message. */
export function notificationCard(from: string | undefined, text: string, width: number): string[] {
  const room = Math.max(20, Math.min(100, width - BOX_INDENT - 4));
  const title = chalk.hex(mastra.blue).bold(from ? `notification from ${from}` : 'notification');
  const lines = wrapTextWithAnsi(text.trim(), room);
  const shown = lines.slice(0, 4).map(line => theme.fg('thinkingText', line));
  if (lines.length > shown.length) shown.push(theme.fg('dim', `… ${lines.length - shown.length} more lines`));
  return card(mastra.blue, [title, ...shown]).map(line => BOX_INDENT_STR + line);
}

/** Another kind of signal (Mastra Code's reactive signal): its tag in orange, then what it said. */
export function otherSignal(tag: string, text: string, width: number): string[] {
  const lines = [BOX_INDENT_STR + chalk.hex(mastra.orange).bold(`Signal: ${tag}`)];
  const body = text.trim();
  if (body)
    lines.push(
      ...wrapTextWithAnsi(theme.fg('dim', body), Math.max(10, width - BOX_INDENT - 2))
        .slice(0, 3)
        .map(line => `${BOX_INDENT_STR}  ${line}`),
    );
  return lines;
}

/** Left-bar card in the error color: the error type, then the message. */
export function errorCard(error: string, width: number): string[] {
  const lines = error.split('\n').filter(line => line.trim());
  const match = (lines[0] ?? '').match(/^([A-Z][a-zA-Z]*Error):\s*(.+)$/);
  const name = match ? match[1]! : 'Error';
  const message = match ? match[2]! : (lines[0] ?? error);
  const room = Math.max(10, width - BOX_INDENT * 2 - 2);
  const heading = theme.bold(theme.fg('error', name));
  return card(theme.getTheme().error, [heading, ...wrapTextWithAnsi(theme.fg('text', message), room)]);
}

const PULSE_PERIOD_MS = 1600;

/** A small dot that fades into the background and back. */
function pulseDot(color: string, now: number): string {
  const wave = (Math.cos((now / PULSE_PERIOD_MS) * Math.PI * 2) + 1) / 2;
  const fade = 1 - wave;
  const bg = getContrastBg();
  const channel = (i: number) => {
    const fg = parseInt(color.slice(i, i + 2), 16);
    return Math.round(fg + (parseInt(bg.slice(i, i + 2), 16) - fg) * fade);
  };
  return chalk.rgb(channel(1), channel(3), channel(5))('•');
}

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;

function formatDuration(ms: number): string {
  const safe = Math.max(0, ms);
  const hours = Math.floor(safe / HOUR_MS);
  const minutes = Math.floor((safe % HOUR_MS) / MINUTE_MS);
  const seconds = Math.floor((safe % MINUTE_MS) / 1000);
  if (hours > 0) return `${hours}hr${minutes > 0 ? `${minutes}m` : ''}`;
  return minutes > 0 ? `${minutes}m${seconds}s` : `${Math.max(1, seconds)}s`;
}

/**
 * The Working row above the prompt while a run is active; `doing` names what it is doing and `action`
 * what `key` does to it.
 */
export function workingRow(
  elapsedMs: number,
  now: number,
  key: string,
  doing = 'working',
  action = 'interrupt',
): string {
  const color = theme.getTheme().accent;
  const parts = [
    theme.fg('dim', formatDuration(elapsedMs)),
    `${theme.fg('muted', key)}${theme.fg('dim', ` to ${action}`)}`,
  ];
  return ` ${pulseDot(color, now)} ${theme.bold(theme.fg('secondary', `${doing} `))} ${parts.join(theme.fg('dim', ' · '))}`;
}

/**
 * The prompt: " → text " on a shaded panel that fades to the background on the right, framed by half
 * blocks; further rows of a multi-line prompt line up under the first. The glyph becomes "/" for
 * commands; it greys out while the prompt isn't focused.
 */
export function promptPanel(field: string[], text: string, width: number, focused: boolean): string[] {
  const glyph = text.trimStart().startsWith('/') ? '/' : '→';
  const prompt = focused ? chalk.bold.hex(displayModeColor(mastraBrand.green))(glyph) : theme.fg('dim', glyph);
  return fadePanel(
    field.map((row, index) => (index ? `   ${row}` : ` ${prompt} ${row}`)),
    width,
    1.5,
  );
}

/** Rows a multi-line prompt grows to before it scrolls. */
export const PROMPT_ROWS = 8;

/** Status line under the prompt: " · "-separated parts with one column of padding. */
export function statusLine(parts: string[], right: string, width: number): string {
  const left = ` ${parts.join(theme.fg('dim', ' · '))}`;
  const gap = width - visibleWidth(left) - visibleWidth(right) - 1;
  return gap >= 2 ? `${left}${' '.repeat(gap)}${right}` : truncateToWidth(left, width);
}
