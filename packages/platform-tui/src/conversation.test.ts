import { describe, expect, it } from 'vitest';
import { messageText, safeText } from './conversation.js';

describe('Terminal conversation text', () => {
  it('removes screen, title, hyperlink, and control commands from remote text', () => {
    expect(safeText('\x1b[2JHello\x1b]0;Untrusted title\x07\r\x00\x08\x9b world\n\t你好')).toBe('Hello world\n\t你好');
    expect(safeText('\x1b]8;;https://example.com\x07label\x1b]8;;\x07')).toBe('label');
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
});
