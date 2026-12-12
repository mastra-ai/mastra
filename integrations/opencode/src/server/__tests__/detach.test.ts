import { describe, expect, it } from 'vitest';
import { detachMode } from '../detach.js';

describe('detachMode', () => {
  it.each([
    ['fits under 80% of the ceiling', 67_200, 84_000, false, 'flag'],
    ['passes 80% of the ceiling', 67_201, 84_000, false, 'summary'],
    ['the history starts at a checkpoint over observations', 1_000, 84_000, true, 'summary'],
    ['the window is unknown', 1_000, Number.POSITIVE_INFINITY, false, 'summary'],
  ] as const)('%s', (_name, estimate, ceiling, checkpoint, mode) => {
    expect(detachMode(estimate, ceiling, checkpoint)).toBe(mode);
  });
});
