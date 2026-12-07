import type { ObservationalMemoryRecord } from '@mastra/core/storage';
import { describe, expect, it } from 'vitest';

import { withDurableObservationCursor } from '../message-utils';

// Postgres, MySQL, MSSQL and DSQL added observedMessageIds with a '{}' default,
// so older rows can come back with an object instead of an array.
describe('records whose observedMessageIds is not an array', () => {
  it('keeps the observation cursor when observedMessageIds is an object', () => {
    const record = {
      id: 'om-1',
      lastObservedAt: new Date('2026-12-01T00:00:00.000Z'),
      observedMessageIds: {},
      metadata: {},
    } as unknown as ObservationalMemoryRecord;

    const result = withDurableObservationCursor(record);

    expect(result.metadata?.__mastra_observation_cursor).toEqual({
      lastObservedAt: '2026-12-01T00:00:00.000Z',
      messageIds: [],
    });
  });
});
