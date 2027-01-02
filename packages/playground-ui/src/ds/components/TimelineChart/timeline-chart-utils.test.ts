import { describe, expect, it } from 'vitest';

import {
  getTimelineTicks,
  getTimelineTrackDomain,
  isInTimelineDomain,
  buildTimelineTrackRows,
} from './timeline-chart-utils';

describe('TimelineChart utilities', () => {
  describe('when a track has readings and events', () => {
    const readings = [
      { x: 10, y: 100 },
      { x: 30, y: 400 },
    ];

    it('places an event between readings on the line joining them', () => {
      expect(buildTimelineTrackRows(readings, [{ x: 20, id: 'between' }])).toEqual([
        { x: 10, y: 100, areaY: 100 },
        { x: 20, y: 250, areaY: 250, event: { x: 20, id: 'between' } },
        { x: 30, y: 400, areaY: 400 },
      ]);
    });

    it("puts an event at a reading on that reading's row", () => {
      expect(buildTimelineTrackRows(readings, [{ x: 30, id: 'at' }])).toEqual([
        { x: 10, y: 100, areaY: 100 },
        { x: 30, y: 400, areaY: 400, event: { x: 30, id: 'at' } },
      ]);
    });

    it('keeps further events at a repeated reading time on that reading', () => {
      const rows = buildTimelineTrackRows(
        [
          { x: 10, y: 100 },
          { x: 10, y: 200 },
          { x: 30, y: 400 },
        ],
        [
          { x: 10, id: 'a' },
          { x: 10, id: 'b' },
        ],
      );
      expect(rows.filter(row => row.x === 10).map(row => row.areaY)).toEqual([100, 200, 200]);
    });

    it('sorts readings given out of order', () => {
      const rows = buildTimelineTrackRows(
        [
          { x: 30, y: 400 },
          { x: 10, y: 100 },
        ],
        [],
      );
      expect(rows.map(row => row.x)).toEqual([10, 30]);
    });

    it('levels events outside the readings with the nearest one, without stretching the curve', () => {
      const rows = buildTimelineTrackRows(readings, [{ x: 0 }, { x: 50 }]);
      expect(rows.filter(row => row.event)).toEqual([
        { x: 0, y: 100, event: { x: 0 } },
        { x: 50, y: 400, event: { x: 50 } },
      ]);
    });

    it('keeps every event that shares a time', () => {
      const rows = buildTimelineTrackRows(readings, [
        { x: 10, id: 'a' },
        { x: 10, id: 'b' },
      ]);
      expect(rows.flatMap(row => (row.event ? [row.event.id] : []))).toEqual(['a', 'b']);
    });
  });

  describe('when a track has a threshold', () => {
    it('scales to the threshold when no reading reaches it', () => {
      expect(getTimelineTrackDomain([{ x: 0, y: 200 }], 1000)).toEqual([0, 1000]);
      expect(getTimelineTrackDomain([{ x: 0, y: 2000 }], 1000)).toEqual([0, 2000]);
    });

    it('reaches below zero for a negative threshold or reading', () => {
      expect(getTimelineTrackDomain([{ x: 0, y: 50 }], -20)).toEqual([-20, 50]);
      expect(getTimelineTrackDomain([{ x: 0, y: -80 }])).toEqual([-80, 0]);
    });

    it('still has a scale with no readings', () => {
      expect(getTimelineTrackDomain([])).toEqual([0, 1]);
    });
  });

  it('knows which times a zoomed range shows', () => {
    expect([5, 10, 20, 25].map(x => isInTimelineDomain(x, [10, 20]))).toEqual([false, true, true, false]);
  });

  it('spreads axis ticks evenly across the range', () => {
    expect(getTimelineTicks([0, 60], 4)).toEqual([0, 20, 40, 60]);
  });
});
