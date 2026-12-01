import { describe, expect, it } from 'vitest';
import { applyOpencodeCallTimeSessionHeader, applyOpencodeSessionHeader } from './opencode-session-header.js';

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

  it.each(['x-opencode-session', 'X-OpenCode-Session'])(
    'treats an empty %s value as absent and derives the fallback',
    name => {
      const result = applyOpencodeSessionHeader('opencode-go', { [name]: '' });

      expect(result?.['x-opencode-session']).toMatch(UUID_RE);
      const sessionKeys = Object.keys(result ?? {}).filter(key => key.toLowerCase() === 'x-opencode-session');
      expect(sessionKeys).toEqual(['x-opencode-session']);
    },
  );

  it('reuses the thread id when the only session value is empty', () => {
    const result = applyOpencodeSessionHeader('opencode-go', {
      'X-OpenCode-Session': '',
      'x-thread-id': 'conversation-123',
    });

    expect(result).toEqual({ 'x-thread-id': 'conversation-123', 'x-opencode-session': 'conversation-123' });
  });

  it('keeps a non-empty session value found behind an empty casing variant', () => {
    const result = applyOpencodeSessionHeader('opencode-go', {
      'x-opencode-session': '',
      'X-OpenCode-Session': 'explicit-session',
      'x-thread-id': 'conversation-123',
    });

    expect(Object.keys(result ?? {})).toEqual(['X-OpenCode-Session', 'x-thread-id']);
    expect(result?.['X-OpenCode-Session']).toBe('explicit-session');
  });
});

describe('applyOpencodeCallTimeSessionHeader', () => {
  it('derives the session from the call-time thread id and keeps the other headers', () => {
    const result = applyOpencodeCallTimeSessionHeader('opencode-go', undefined, {
      'x-thread-id': 'thread-A',
      'x-resource-id': 'resource-A',
      'User-Agent': 'ua',
    });

    expect(result).toEqual({
      'x-thread-id': 'thread-A',
      'x-resource-id': 'resource-A',
      'User-Agent': 'ua',
      'x-opencode-session': 'thread-A',
    });
  });

  it.each(['x-opencode-session', 'X-OpenCode-Session', 'X-OPENCODE-SESSION'])(
    'keeps an explicit non-empty %s header from the call without adding a duplicate casing variant',
    name => {
      const callHeaders = { [name]: 'explicit-call', 'x-thread-id': 'thread-A' };
      const result = applyOpencodeCallTimeSessionHeader('opencode-go', undefined, callHeaders);

      expect(result).toBe(callHeaders);
      const sessionKeys = Object.keys(result ?? {}).filter(key => key.toLowerCase() === 'x-opencode-session');
      expect(sessionKeys).toEqual([name]);
    },
  );

  it('keeps an explicit non-empty session from the model config over the call-time thread', () => {
    const callHeaders = { 'x-thread-id': 'thread-A' };
    const result = applyOpencodeCallTimeSessionHeader(
      'opencode-go',
      { 'X-OpenCode-Session': 'explicit-model' },
      callHeaders,
    );

    expect(result).toBe(callHeaders);
  });

  it('returns the call headers unchanged when there is no non-empty call-time thread id', () => {
    const callHeaders = { 'x-resource-id': 'resource-A' };
    expect(applyOpencodeCallTimeSessionHeader('opencode-go', undefined, callHeaders)).toBe(callHeaders);

    const emptyThread = { 'x-thread-id': '', 'x-resource-id': 'resource-A' };
    expect(applyOpencodeCallTimeSessionHeader('opencode-go', undefined, emptyThread)).toBe(emptyThread);
  });

  it('fills an empty session value from the thread without leaving two casing variants', () => {
    const result = applyOpencodeCallTimeSessionHeader('opencode-go', undefined, {
      'X-OpenCode-Session': '',
      'x-thread-id': 'thread-A',
    });

    expect(result).toEqual({ 'x-thread-id': 'thread-A', 'x-opencode-session': 'thread-A' });
    const sessionKeys = Object.keys(result ?? {}).filter(key => key.toLowerCase() === 'x-opencode-session');
    expect(sessionKeys).toEqual(['x-opencode-session']);
  });

  it.each(['opencode', 'opencode-custom', 'anthropic', 'openai'])(
    'leaves the call headers untouched for %s',
    providerId => {
      const callHeaders = { 'x-thread-id': 'thread-A' };
      expect(applyOpencodeCallTimeSessionHeader(providerId, { 'x-thread-id': 'model-thread' }, callHeaders)).toBe(
        callHeaders,
      );
    },
  );

  it('returns undefined for undefined call headers', () => {
    expect(applyOpencodeCallTimeSessionHeader('opencode-go', undefined, undefined)).toBeUndefined();
    expect(
      applyOpencodeCallTimeSessionHeader('opencode', { 'x-thread-id': 'model-thread' }, undefined),
    ).toBeUndefined();
  });

  it('does not mutate the caller headers object', () => {
    const callHeaders = { 'x-thread-id': 'thread-A' };
    applyOpencodeCallTimeSessionHeader('opencode-go', undefined, callHeaders);

    expect(callHeaders).toEqual({ 'x-thread-id': 'thread-A' });
  });

  it('drops an empty per-call session so a model-config session is not shadowed', () => {
    const callHeaders = { 'x-opencode-session': '', 'x-thread-id': 'thread-A' };
    const result = applyOpencodeCallTimeSessionHeader(
      'opencode-go',
      { 'X-OpenCode-Session': 'explicit-model' },
      callHeaders,
    );

    expect(Object.keys(result ?? {})).toEqual(['x-thread-id']);
    expect(result?.['x-thread-id']).toBe('thread-A');
  });

  it('drops an empty-only per-call session when no thread or model session applies', () => {
    const result = applyOpencodeCallTimeSessionHeader('opencode-go', undefined, {
      'x-opencode-session': '',
      'x-custom': 'value',
    });

    expect(Object.keys(result ?? {})).toEqual(['x-custom']);
  });

  it('keeps a non-empty session value found behind an undefined casing variant', () => {
    const callHeaders = {
      'x-opencode-session': undefined,
      'X-OpenCode-Session': 'explicit-call',
      'x-thread-id': 'thread-A',
    };
    const result = applyOpencodeCallTimeSessionHeader('opencode-go', undefined, callHeaders);

    expect(Object.keys(result ?? {})).toEqual(['X-OpenCode-Session', 'x-thread-id']);
    expect(result?.['X-OpenCode-Session']).toBe('explicit-call');
  });
});
