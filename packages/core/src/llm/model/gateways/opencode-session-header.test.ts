import { describe, expect, it } from 'vitest';
import { applyOpencodeSessionHeader } from './opencode-session-header.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

describe('applyOpencodeSessionHeader', () => {
  it('adds a UUID session header for opencode-go when neither header is present', () => {
    const result = applyOpencodeSessionHeader('opencode-go', { 'User-Agent': 'ua' });

    expect(result['User-Agent']).toBe('ua');
    expect(result['x-opencode-session']).toMatch(UUID_RE);
  });

  it('creates a session header for opencode-go when headers are undefined', () => {
    const result = applyOpencodeSessionHeader('opencode-go', undefined);

    expect(result?.['User-Agent']).toBeUndefined();
    expect(result?.['x-opencode-session']).toMatch(UUID_RE);
  });

  it('reuses x-thread-id as the session header and keeps the thread header', () => {
    const result = applyOpencodeSessionHeader('opencode-go', { 'x-thread-id': 'conversation-123' });

    expect(result).toEqual({ 'x-thread-id': 'conversation-123', 'x-opencode-session': 'conversation-123' });
  });

  it('falls back to a UUID when x-thread-id is empty', () => {
    const result = applyOpencodeSessionHeader('opencode-go', { 'x-thread-id': '' });

    expect(result?.['x-thread-id']).toBe('');
    expect(result?.['x-opencode-session']).toMatch(UUID_RE);
  });

  it.each(['x-opencode-session', 'X-OpenCode-Session', 'X-OPENCODE-SESSION'])(
    'preserves an explicit %s header without adding a duplicate casing variant',
    name => {
      const result = applyOpencodeSessionHeader('opencode-go', {
        [name]: 'explicit-session',
        'x-thread-id': 'conversation-123',
      });

      expect(result).toEqual({ [name]: 'explicit-session', 'x-thread-id': 'conversation-123' });
      const sessionKeys = Object.keys(result ?? {}).filter(key => key.toLowerCase() === 'x-opencode-session');
      expect(sessionKeys).toEqual([name]);
    },
  );

  it.each(['opencode', 'opencode-custom', 'anthropic', 'openai'])('leaves headers untouched for %s', providerId => {
    const headers = { 'User-Agent': 'ua', 'x-thread-id': 'conversation-123' };

    expect(applyOpencodeSessionHeader(providerId, headers)).toBe(headers);
  });

  it('returns undefined for a non-target provider when headers are undefined', () => {
    expect(applyOpencodeSessionHeader('opencode', undefined)).toBeUndefined();
  });

  it('does not mutate the caller headers object', () => {
    const headers = { 'User-Agent': 'ua' };
    applyOpencodeSessionHeader('opencode-go', headers);

    expect(headers).toEqual({ 'User-Agent': 'ua' });
  });

  it('preserves unrelated headers alongside the session header', () => {
    const result = applyOpencodeSessionHeader('opencode-go', {
      'User-Agent': 'ua',
      'x-custom': 'value',
      'x-thread-id': 'conversation-123',
    });

    expect(result).toEqual({
      'User-Agent': 'ua',
      'x-custom': 'value',
      'x-thread-id': 'conversation-123',
      'x-opencode-session': 'conversation-123',
    });
  });
});
