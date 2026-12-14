import wrapAnsi from 'wrap-ansi';
import { redactText, safeText } from './conversation.js';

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
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)}s`;
  return `${Math.floor(ms / 60_000)}m ${Math.round((ms % 60_000) / 1000)}s`;
}

/** UTC date and time, so the same record reads the same on every machine. */
export function formatTime(iso: string | null): string {
  return iso ? `${iso.slice(0, 10)} ${iso.slice(11, 19)}` : '—';
}

export function fit(text: string, width: number): string {
  if (width <= 0) return '';
  return text.length > width ? `${text.slice(0, Math.max(0, width - 1))}…` : text.padEnd(width);
}
