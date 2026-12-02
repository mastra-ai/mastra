import { describe, expect, it } from 'vitest';

import {
  getTimelineTicks,
  getTimelineTrackDomain,
  isInTimelineDomain,
  placeTimelineEvents,
} from './timeline-chart-utils';

describe('TimelineChart utilities', () => {
  describe('when a track has readings and events', () => {
    const readings = [
      { x: 10, y: 100 },
      { x: 30, y: 400 },
    ];

    it('places an event between readings on the line joining them', () => {
      expect(placeTimelineEvents(readings, [{ x: 20, id: 'between' }])).toEqual([
        { x: 20, y: 250, event: { x: 20, id: 'between' } },
      ]);
    });

    it('places an event at a reading on that reading', () => {
      expect(placeTimelineEvents(readings, [{ x: 30 }]).map(row => row.y)).toEqual([400]);
    });

    it('levels events outside the readings with the nearest one', () => {
      expect(placeTimelineEvents(readings, [{ x: 0 }, { x: 50 }]).map(row => row.y)).toEqual([100, 400]);
    });

    it('keeps every event that shares a time', () => {
      expect(
        placeTimelineEvents(readings, [
          { x: 10, id: 'a' },
          { x: 10, id: 'b' },
        ]).map(row => row.event?.id),
      ).toEqual(['a', 'b']);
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
