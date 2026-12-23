import { describe, expect, it } from 'vitest';
import { formatPayload } from '../format-payload';

describe('formatPayload', () => {
  describe('when the payload is absent', () => {
    it('returns a dash', () => {
      expect(formatPayload(null)).toBe('-');
      expect(formatPayload(undefined)).toBe('-');
    });
  });

  describe('when the payload is text', () => {
    it('returns it as is', () => {
      expect(formatPayload('hello')).toBe('hello');
    });
  });

  describe('when the payload is structured', () => {
    it('returns indented JSON', () => {
      expect(formatPayload({ a: 1 })).toBe('{\n  "a": 1\n}');
    });
  });
});
