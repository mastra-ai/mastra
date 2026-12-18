import wrapAnsi from 'wrap-ansi';
import { redactText, safeText } from './conversation.js';
import { formatDuration as formatDurationShared } from './mastracode/format-duration.js';

/** Longest payload rendered; the rest is reported as truncated rather than laid out. */
export const maxPayloadCharacters = 20_000;

const sensitiveKey = /pass(word)?|secret|token|api[-_]?key|authorization|cookie|credential|private[-_]?key/i;

/**
 * Replaces values under credential-like keys and redacts URL credentials and bearer tokens in strings.
 * Free text can still hold secrets this can't recognise, so callers show payloads only on request.
 */
export function redactValue(value: unknown, depth = 0): unknown {
  if (typeof value === 'string') return redactText(value);
  if (depth > 20 || value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(item => redactValue(item, depth + 1));
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [
      key,
      sensitiveKey.test(key) ? '[redacted]' : redactValue(item, depth + 1),
    ]),
  );
}

/** Pretty, redacted, terminal-safe and bounded text for a recorded payload. */
export function payloadText(value: unknown): string {
  if (value === null || value === undefined) return '';
  const redacted = redactValue(value);
  const text = typeof redacted === 'string' ? redacted : (JSON.stringify(redacted, null, 2) ?? String(redacted));
  const bounded =
    text.length > maxPayloadCharacters
      ? `${text.slice(0, maxPayloadCharacters)}\n… truncated ${text.length - maxPayloadCharacters} characters`
      : text;
  return safeText(bounded);
}

export function wrapLines(text: string, width: number): string[] {
  return wrapAnsi(text, Math.max(1, width), { hard: true, trim: false }).split('\n');
}

export function formatDuration(ms: number | null): string {
  if (ms === null) return '…';
  return formatDurationShared(ms, { precision: 'ms' });
}

/** UTC date and time, so the same record reads the same on every machine. */
export function formatTime(iso: string | null): string {
  return iso ? `${iso.slice(0, 10)} ${iso.slice(11, 19)}` : '—';
}

/** How long ago, the way Mastra Code shows durations: "12s ago", "1h 20m ago"; dates beyond two weeks. */
export function formatAgo(iso: string | null, now = Date.now()): string {
  if (!iso) return '—';
  const then = Date.parse(iso);
  if (!Number.isFinite(then)) return '—';
  const elapsed = now - then;
  if (elapsed < 1000) return 'just now';
  if (elapsed > 14 * 24 * 60 * 60 * 1000) return iso.slice(0, 10);
  // Seconds stop mattering past the first minute.
  return `${formatDurationShared(elapsed, { precision: elapsed < 60_000 ? 's' : 'm' })} ago`;
}

/** A stored timestamp with how long ago it was, for detail panes: "2026-12-02 09:00:00 (12d ago)". */
export function formatWhen(iso: string | null, now = Date.now()): string {
  if (!iso) return '—';
  const ago = formatAgo(iso, now);
  return /^\d{4}-/.test(ago) ? formatTime(iso) : `${formatTime(iso)} (${ago})`;
}

export function fit(text: string, width: number): string {
  if (width <= 0) return '';
  return text.length > width ? `${text.slice(0, Math.max(0, width - 1))}…` : text.padEnd(width);
}
