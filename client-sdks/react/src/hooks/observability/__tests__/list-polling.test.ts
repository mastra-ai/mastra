import { MastraClientError } from '@mastra/client-js';
import { describe, expect, it } from 'vitest';
import {
  fixedWindowRefetchInterval,
  isRejectedListRequest,
  OBSERVABILITY_LIST_REFETCH_INTERVAL_MS,
  recoveryRefetchInterval,
} from '../list-polling';

const clientError = (status: number) => new MastraClientError(status, '', `HTTP error! status: ${status}`);

describe('list polling', () => {
  describe('when the server refuses the request', () => {
    it('stops polling', () => {
      expect(isRejectedListRequest(clientError(422))).toBe(true);
      expect(fixedWindowRefetchInterval(clientError(400))).toBe(false);
      expect(recoveryRefetchInterval(clientError(403))).toBe(false);
    });
  });

  describe('when the server rate limits the request', () => {
    it('keeps polling, since the limit clears once the window moves on', () => {
      const rateLimited = clientError(429);
      expect(isRejectedListRequest(rateLimited)).toBe(false);
      expect(fixedWindowRefetchInterval(rateLimited)).toBe(OBSERVABILITY_LIST_REFETCH_INTERVAL_MS);
      expect(recoveryRefetchInterval(rateLimited)).toBe(OBSERVABILITY_LIST_REFETCH_INTERVAL_MS);
    });
  });

  describe('when the server fails transiently', () => {
    it('retries', () => {
      expect(recoveryRefetchInterval(clientError(503))).toBe(OBSERVABILITY_LIST_REFETCH_INTERVAL_MS);
    });
  });

  describe('when the list is healthy', () => {
    it('leaves it alone', () => {
      expect(recoveryRefetchInterval(null)).toBe(false);
    });
  });
});
