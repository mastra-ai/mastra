import { Hono } from 'hono';
import { Hono as Hono5 } from 'hono-v5';
import { describe, expect, it } from 'vitest';

// Guards the Hono 5 Vitest project: if its `hono` alias stopped applying, that project would
// silently run on Hono 4 again.
describe('hono version under test', () => {
  it('resolves hono to the configured major', () => {
    if (process.env.MASTRA_TEST_HONO_MAJOR === '5') {
      expect(Hono).toBe(Hono5);
    } else {
      expect(Hono).not.toBe(Hono5);
    }
  });
});
