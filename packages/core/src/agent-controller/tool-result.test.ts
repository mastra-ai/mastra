import { describe, expect, it } from 'vitest';

import { isToolResultError } from './tool-result';

describe('isToolResultError', () => {
  it('treats a result with isError: true as an error', () => {
    expect(isToolResultError({ result: { content: 'Cannot do that', isError: true } })).toBe(true);
  });

  it('treats a payload flagged isError: true as an error', () => {
    expect(isToolResultError({ isError: true, result: 'boom' })).toBe(true);
  });

  it('does not treat other results as errors', () => {
    expect(isToolResultError({ result: { content: 'ok', isError: false } })).toBe(false);
    expect(isToolResultError({ result: 'text' })).toBe(false);
    expect(isToolResultError({ result: null })).toBe(false);
    expect(isToolResultError({ result: undefined })).toBe(false);
  });
});
