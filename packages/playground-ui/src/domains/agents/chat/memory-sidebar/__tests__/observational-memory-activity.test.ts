import { describe, expect, it } from 'vitest';
import { getObservationalMemoryActivity } from '../lib/observational-memory-activity';

const now = new Date('2026-12-08T10:00:00.000Z').getTime();
const idleStream = { isObserving: false, isReflecting: false };

describe('getObservationalMemoryActivity', () => {
  it('reports what the stream is doing', () => {
    expect(
      getObservationalMemoryActivity({
        status: { enabled: true },
        stream: { isObserving: true, isReflecting: false },
        now,
      }),
    ).toEqual({ isObserving: true, isReflecting: false });
  });

  it('trusts a fresh server status when nothing has streamed', () => {
    expect(
      getObservationalMemoryActivity({
        status: {
          enabled: true,
          isObserving: false,
          isReflecting: true,
          lastObservedAt: new Date('2026-12-08T09:59:00.000Z'),
        },
        stream: idleStream,
        now,
      }),
    ).toEqual({ isObserving: false, isReflecting: true });
  });

  it('ignores a server status older than two minutes, which a crashed run can leave behind', () => {
    expect(
      getObservationalMemoryActivity({
        status: {
          enabled: true,
          isObserving: true,
          isReflecting: true,
          lastObservedAt: new Date('2026-12-08T09:57:00.000Z'),
        },
        stream: idleStream,
        now,
      }),
    ).toEqual({ isObserving: false, isReflecting: false });
  });

  it('ignores a server status that never observed', () => {
    expect(
      getObservationalMemoryActivity({ status: { enabled: true, isObserving: true }, stream: idleStream, now }),
    ).toEqual({ isObserving: false, isReflecting: false });
  });

  it('lets stream activity win over the server status', () => {
    expect(
      getObservationalMemoryActivity({
        status: {
          enabled: true,
          isObserving: true,
          isReflecting: false,
          lastObservedAt: new Date('2026-12-08T09:59:30.000Z'),
        },
        stream: { isObserving: false, isReflecting: true },
        now,
      }),
    ).toEqual({ isObserving: false, isReflecting: true });
  });
});
