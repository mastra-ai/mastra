import type { Component } from '@earendil-works/pi-tui';
import { wrapTextWithAnsi } from '@earendil-works/pi-tui';
import type { ChatItem } from '@mastra/surface-engine';

import { theme } from '../theme';
import { statusDot, toolBlock } from './surface';

type ToolItem = Extract<ChatItem, { kind: 'tool' }>;

const MAX_OUTPUT_LINES = 8;

function stringify(value: unknown): string {
  if (value === undefined || value === null) return '';
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

/** Pulls the printable text out of common tool results, e.g. `{ stdout, stderr }` from execute_command. */
function resultText(value: unknown): string {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const v = value as Record<string, unknown>;
    const parts = ['stdout', 'stderr', 'output', 'content', 'text'].map(k => v[k]).filter(x => typeof x === 'string');
    if (parts.length) return parts.join('\n').trimEnd();
  }
  return stringify(value).trimEnd();
}

function argSummary(args: unknown): string {
  if (!args || typeof args !== 'object') return stringify(args);
  return Object.entries(args as Record<string, unknown>)
    .filter(([, v]) => v !== undefined && v !== null)
    .map(([k, v]) => `${k}=${typeof v === 'string' ? v : JSON.stringify(v)}`)
    .join(' ')
    .replace(/\s+/g, ' ');
}

/** A tool call as a Mastra Code tool block: dot + name + args, with the result underneath. */
export class ToolCallComponent implements Component {
  expanded = false;

  constructor(private item: ToolItem) {}

  update(item: ToolItem) {
    this.item = item;
  }

  invalidate() {}

  render(width: number): string[] {
    const { toolName, args, status, result } = this.item;
    const dot =
      status === 'done'
        ? statusDot('done')
        : status === 'error'
          ? statusDot('error')
          : status === 'declined'
            ? theme.fg('dim', '●')
            : status === 'awaiting-approval'
              ? theme.fg('warning', '●')
              : statusDot('running');
    const summary = argSummary(args);
    const room = Math.max(10, width - toolName.length - 6);
    const title = `${theme.bold(toolName)} ${theme.fg('muted', summary.length > room ? `${summary.slice(0, room - 1)}…` : summary)}`;

    let output: string[] = [];
    if (status === 'declined') output = [theme.fg('dim', 'Declined')];
    else if (status === 'error')
      output = stringify(result)
        .split('\n')
        .map(l => theme.fg('error', l));
    else if (status === 'done' && result !== undefined) {
      const lines = resultText(result)
        .split('\n')
        .flatMap(l => (l ? wrapTextWithAnsi(l, Math.max(10, width - 4)) : ['']));
      const shown = this.expanded ? lines : lines.slice(0, MAX_OUTPUT_LINES);
      output = shown.map(l => theme.fg('muted', l));
      if (shown.length < lines.length)
        output.push(theme.fg('dim', `… ${lines.length - shown.length} more lines (ctrl+e to expand)`));
    }
    return toolBlock(dot, title, output, width);
  }
}
