import { describe, expect, it } from 'vitest';
import { ENDED_STREAM_IDS_KEPT, RemoteStreamFilters } from './remote-stream-filters';

/** A `tool-call` part for `toolCallId`. */
const toolCall = (toolCallId: string) => ({ type: 'tool-call', payload: { toolCallId } });

// A thread subscription keeps these for as long as it follows the thread, through any number of runs.
describe('RemoteStreamFilters', () => {
  it('stays bounded after many streams ended, and still ignores a late part of a recent one', () => {
    const filters = new RemoteStreamFilters();
    const count = ENDED_STREAM_IDS_KEPT + 500;
    for (let i = 0; i < count; i++) {
      expect(filters.accept(`stream-${i}`, toolCall('call-1'))).toBe(true);
      filters.end(`stream-${i}`);
    }

    expect(filters.sizes).toEqual({ ended: ENDED_STREAM_IDS_KEPT, tracked: 0 });
    // The latest ended streams are remembered, so a late or replayed part of one takes no effect.
    expect(filters.isEnded(`stream-${count - 1}`)).toBe(true);
    expect(filters.isEnded(`stream-${count - ENDED_STREAM_IDS_KEPT}`)).toBe(true);
    expect(filters.isEnded('stream-0')).toBe(false);
  });

  // A parked stream is not ended: the resumed run writes to it again, and a repeated call it already showed is dropped.
  it('keeps the tracker of a parked stream, which still drops a repeated tool call after its resume', () => {
    const filters = new RemoteStreamFilters();
    expect(filters.accept('parked', { type: 'step-start' })).toBe(true);
    expect(filters.accept('parked', toolCall('call-approve'))).toBe(true);
    for (let i = 0; i < ENDED_STREAM_IDS_KEPT + 10; i++) filters.end(`other-${i}`);

    expect(filters.isEnded('parked')).toBe(false);
    expect(filters.accept('parked', toolCall('call-approve'))).toBe(false);
    expect(filters.sizes.tracked).toBe(1);
  });

  it('drops the tracker of a stream that ended without an end event', () => {
    const filters = new RemoteStreamFilters();
    filters.accept('lapsed', toolCall('call-1'));
    filters.forget('lapsed');
    expect(filters.sizes).toEqual({ ended: 0, tracked: 0 });
  });

  // A release of held suspension parts that runs again after a partial write (COR-1627) writes the same keys.
  it('shows a held suspension part written again under the same key once', () => {
    const filters = new RemoteStreamFilters();
    const approval = { type: 'tool-call-approval', payload: { toolCallId: 'call-1' } };
    expect(filters.accept('s', approval, '7:0')).toBe(true);
    expect(filters.accept('s', approval, '7:0')).toBe(false);
    // The same call suspending again after its resume is a new log entry, so it is shown.
    expect(filters.accept('s', approval, '12:0')).toBe(true);
    expect(filters.accept('other', approval, '7:0')).toBe(true);
    // Prompts written live, without a key, are left to the tool-call rules.
    expect(filters.accept('s', approval)).toBe(true);
  });
});
