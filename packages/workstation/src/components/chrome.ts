import { visibleWidth, wrapTextWithAnsi } from '@earendil-works/pi-tui';
import { describeError, safeText, statusOf } from '../conversation.js';
import type { Theme } from '../theme.js';
import { fitLine, fitStart, paint, rule } from './style.js';

/** Top bar: product and project on the left, scope on the right, a muted rule below. */
export function header(theme: Theme, width: number, title?: string, context?: string): string[] {
  const left =
    paint('mastra', { color: theme.accent, bold: true }) +
    paint(' workstation', { color: theme.muted }) +
    (title ? paint(` · ${safeText(title)}`, { color: theme.text }) : '');
  const inner = width - 2;
  const leftWidth = Math.min(visibleWidth(left), inner);
  const room = inner - leftWidth - 1;
  const right = context && room > 3 ? paint(fitStart(safeText(context), room), { color: theme.muted }) : '';
  const gap = Math.max(1, inner - leftWidth - visibleWidth(right));
  return [` ${fitLine(left, leftWidth)}${right ? ' '.repeat(gap) + right : ''}`, rule(width, theme.borderMuted)];
}

export function footer(theme: Theme, width: number, hints: string, notice?: string): string {
  const text =
    (notice ? paint(`${safeText(notice)} · `, { color: theme.warning }) : '') + paint(hints, { color: theme.muted });
  return ` ${fitLine(text, width - 2)}`;
}

export function sectionTitle(theme: Theme, width: number, title: string, note?: string): string[] {
  const lines = [fitLine(paint(safeText(title), { color: theme.text, bold: true }), width)];
  if (note) lines.push(fitLine(paint(safeText(note), { color: theme.muted }), width));
  return lines;
}

/** Text entry bar styled like Mastra Code's prompt: a rule above and below, a mint marker when focused. */
export function composer(theme: Theme, width: number, focused: boolean, field: string): string[] {
  const border = focused ? theme.accent : theme.border;
  return [
    rule(width, border),
    ` ${paint('› ', { color: focused ? theme.accent : theme.muted })}${fitLine(field, width - 4)}`,
    rule(width, border),
  ];
}

export type ViewState =
  | { kind: 'loading'; message: string }
  /** `good` marks an empty result that is good news, such as no errors. */
  | { kind: 'empty'; message: string; good?: boolean }
  | { kind: 'denied'; message: string }
  /** The credential was refused as missing or expired (401), not as lacking permission. */
  | { kind: 'signed-out'; message: string }
  | { kind: 'unsupported'; message: string }
  | { kind: 'not-implemented'; message: string }
  /** Exists, but the service hasn't made it readable yet (for example, a trace still being indexed). */
  | { kind: 'pending'; message: string }
  /** Can't be read until local configuration is fixed; nothing was requested. */
  | { kind: 'setup'; message: string }
  /** Belongs to an environment and none is selected; nothing was requested. */
  | { kind: 'scope'; message: string }
  | { kind: 'error'; message: string };

/** Keeps refused, unsupported and failed reads distinct from a successful empty result. */
export function errorState(error: unknown): ViewState {
  const status = statusOf(error);
  const message = describeError(error);
  if (status === 401) return { kind: 'signed-out', message };
  if (status === 403) return { kind: 'denied', message };
  if (status === 501) return { kind: 'unsupported', message };
  return { kind: 'error', message };
}

export const stateLabels: Record<ViewState['kind'], string> = {
  loading: 'Loading',
  empty: 'Empty',
  denied: 'Access denied',
  'signed-out': 'Signed out',
  unsupported: 'Not supported',
  'not-implemented': 'Not available yet',
  pending: 'Not indexed yet',
  setup: 'Setup required',
  scope: 'Choose an environment',
  error: 'Failed',
};

/** A blank line, the state's status line and its wrapped explanation. */
export function stateView(theme: Theme, width: number, state: ViewState): string[] {
  const color =
    state.kind === 'error' || state.kind === 'denied' || state.kind === 'signed-out'
      ? theme.error
      : state.kind === 'unsupported' ||
          state.kind === 'not-implemented' ||
          state.kind === 'pending' ||
          state.kind === 'setup' ||
          state.kind === 'scope'
        ? theme.warning
        : theme.muted;
  // An empty result's message says what's missing; a label above it would only repeat it.
  if (state.kind === 'empty')
    return [
      '',
      ...wrap(
        state.good
          ? paint(`✦ ${safeText(state.message)}`, { color: theme.success })
          : paint(`○ ${safeText(state.message)}`, { color: theme.secondary }),
        width,
      ),
    ];
  const mark = state.kind === 'loading' ? '◌ ' : '● ';
  return [
    '',
    fitLine(paint(`${mark}${stateLabels[state.kind]}`, { color, bold: true }), width),
    ...wrap(paint(safeText(state.message), { color: theme.secondary }), width),
  ];
}

/** Word-wraps styled text to `width`, hard-breaking words that don't fit. */
export function wrap(text: string, width: number): string[] {
  if (width <= 0) return [];
  return text.split('\n').flatMap(line => (line ? wrapTextWithAnsi(line, width) : ['']));
}
