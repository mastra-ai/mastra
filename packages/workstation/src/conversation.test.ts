import { MastraPlatformError } from '@mastra/platform';
import { describe, expect, it } from 'vitest';
import { describeError, messageText, redactText, safeText, SIGN_IN_AGAIN } from './conversation.js';

describe('Terminal conversation text', () => {
  it('removes screen, title, hyperlink, and control commands from remote text', () => {
    expect(safeText('\x1b[2JHello\x1b]0;Untrusted title\x07\r\x00\x08\x9b world\n你好')).toBe('Hello world\n你好');
    // Tabs become spaces at 8-column stops from each line's start, so a line is as wide as it's measured.
    expect(safeText('a\tbc\td\n\tx')).toBe('a       bc      d\n        x');
    expect(safeText('\x1b]8;;https://example.com\x07label\x1b]8;;\x07')).toBe('label');
  });

  it('redacts credentials in URLs, query strings, bearer headers and written-out assignments', () => {
    expect(redactText('postgres://admin:hunter2@db/app?sslmode=require&token=abc123')).toBe(
      'postgres://[redacted]@db/app?sslmode=require&token=[redacted]',
    );
    expect(redactText('Authorization: Bearer eyJhbGciOi.payload')).toBe('Authorization: Bearer [redacted]');
    expect(redactText('Yes, any card works. token=sk-live-1 and OPENAI_API_KEY=sk-2')).toBe(
      'Yes, any card works. token=[redacted] and OPENAI_API_KEY=[redacted]',
    );
    expect(redactText('API_KEY=sk-3\n"password=pw" (secret=x)')).toBe(
      'API_KEY=[redacted]\n"password=[redacted]" (secret=[redacted])',
    );
    expect(redactText('Listening on :4111, mode=production statusCode=500 exit code=1')).toBe(
      'Listening on :4111, mode=production statusCode=500 exit code=1',
    );
    expect(redactText('https://x.test/callback?code=oauth-code&state=s')).toBe(
      'https://x.test/callback?code=[redacted]&state=s',
    );
  });

  it('restores text from stored message parts and pending user messages without exposing hidden reasoning', () => {
    expect(
      messageText({
        parts: [
          { type: 'text', text: 'Saved reply' },
          { type: 'reasoning', text: 'Private reasoning' },
          { type: 'tool-invocation', toolInvocation: { toolName: 'search' } },
        ],
      }),
    ).toBe('Saved reply\n[tool: search]');
    expect(
      messageText([{ type: 'data-user-message', data: { contents: [{ type: 'text', text: 'Queued message' }] } }]),
    ).toBe('Queued message');
  });

  it('says how to sign in again for a refused credential, also when it caused a later failure', () => {
    const refused = new MastraPlatformError('GET /agents/support failed (401): Unauthorized', 401, undefined);
    const readBack = new MastraPlatformError('Saved agent support, but reading it back failed', undefined, undefined, {
      cause: refused,
    });
    expect(describeError(refused)).toContain(SIGN_IN_AGAIN);
    expect(describeError(readBack)).toContain(SIGN_IN_AGAIN);
    expect(describeError(new MastraPlatformError('Forbidden', 403, undefined))).not.toContain(SIGN_IN_AGAIN);
  });

  it("puts the server's own words in place of the client's HTTP wrapper, and leaves worded errors alone", () => {
    // The client's error: its message wraps the raw body, which it also keeps parsed.
    const client = Object.assign(new Error('HTTP error! status: 400 - {"error":"Invalid cron expression"}'), {
      status: 400,
      body: { error: 'Invalid cron expression' },
    });
    expect(describeError(client)).toBe('Invalid cron expression (400)');
    const worded = new MastraPlatformError('GET /resources failed (503): Resource service unavailable', 503, {
      error: 'Resource service unavailable',
    });
    expect(describeError(worded)).toBe('GET /resources failed (503): Resource service unavailable');
  });
});
