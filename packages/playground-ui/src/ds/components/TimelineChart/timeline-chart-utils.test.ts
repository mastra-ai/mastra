import { describe, expect, it } from 'vitest';

import { buildTimelineTrackRows, getTimelineTicks, getTimelineTrackMax } from './timeline-chart-utils';

describe('TimelineChart utilities', () => {
  describe('when a track has readings and events', () => {
    it('places each event on the last reading at or before it', () => {
      const rows = buildTimelineTrackRows(
        [
          { x: 10, y: 100 },
          { x: 30, y: 400 },
        ],
        [
          { x: 5, id: 'before' },
          { x: 20, id: 'between' },
          { x: 30, id: 'same-time' },
        ],
      );

      expect(rows).toEqual([
        { x: 5, y: 0, event: { x: 5, id: 'before' } },
        { x: 10, y: 100 },
        { x: 20, y: 100, event: { x: 20, id: 'between' } },
        { x: 30, y: 400, event: { x: 30, id: 'same-time' } },
      ]);
    });

    it('keeps every event that shares a time', () => {
      const rows = buildTimelineTrackRows(
        [{ x: 10, y: 50 }],
        [
          { x: 10, id: 'a' },
          { x: 10, id: 'b' },
        ],
      );

      expect(rows.map(row => row.event?.id)).toEqual(['a', 'b']);
    });
  });

  describe('when a track has a threshold', () => {
    it('scales to the threshold when no reading reaches it', () => {
      expect(getTimelineTrackMax([{ x: 0, y: 200 }], 1000)).toBe(1000);
      expect(getTimelineTrackMax([{ x: 0, y: 2000 }], 1000)).toBe(2000);
    });

    it('still has a scale with no readings', () => {
      expect(getTimelineTrackMax([])).toBe(1);
    });
  });

  it('spreads axis ticks evenly across the range', () => {
    expect(getTimelineTicks([0, 60], 4)).toEqual([0, 20, 40, 60]);
  });
});
