import { afterEach, describe, expect, it, vi } from 'vitest';
import { AgentStreamEventTypes } from '../constants';
import { gateUnpersistedSuspensions } from '../events';

type E = { type: string; awaitsPersist?: boolean; generation?: number; n: number };

const chunk = (n: number, generation?: number): E => ({ type: 'chunk', generation, n });
const held = (n: number, generation?: number): E => ({ type: 'chunk', awaitsPersist: true, generation, n });
const marker = (generation?: number): E => ({ type: AgentStreamEventTypes.SUSPENSION_PERSISTED, generation, n: -1 });

function gate(options?: Parameters<typeof gateUnpersistedSuspensions>[1]) {
  const delivered: number[] = [];
  const deliver = gateUnpersistedSuspensions<E>(event => {
    delivered.push(event.n);
  }, options);
  return { delivered, deliver };
}

// A suspension's events reach readers only once it is saved (COR-1627).
describe('gateUnpersistedSuspensions', () => {
  afterEach(() => vi.useRealTimers());

  it('holds a suspension and what follows it until the marker, then delivers them in order', async () => {
    const { delivered, deliver } = gate();
    await deliver(chunk(1));
    await deliver(held(2));
    await deliver(chunk(3));
    expect(delivered).toEqual([1]);
    await deliver(marker());
    expect(delivered).toEqual([1, 2, 3]);
  });

  it('drops the held suspension and delivers the rest when the run ends unsaved', async () => {
    const { delivered, deliver } = gate();
    await deliver(held(1));
    await deliver(chunk(2));
    await deliver({ type: AgentStreamEventTypes.ERROR, n: 3 });
    expect(delivered).toEqual([2, 3]);
  });

  // An execution that took the run over while an older one saved: the older save's marker releases only its own
  // suspension, not the newer one's, which waits for its own marker.
  it('releases a marker only up to the first held suspension of a newer execution', async () => {
    const { delivered, deliver } = gate();
    await deliver(held(1, 1));
    await deliver(chunk(2, 1));
    await deliver(held(3, 2));
    await deliver(chunk(4, 2));
    await deliver(marker(1));
    expect(delivered).toEqual([1, 2]);
    await deliver(marker(2));
    expect(delivered).toEqual([1, 2, 3, 4]);
  });

  it('releases on a marker without a generation, as an older worker writes', async () => {
    const { delivered, deliver } = gate();
    await deliver(held(1, 3));
    await deliver(marker());
    expect(delivered).toEqual([1]);
  });

  it('releases once storage confirms the save when no marker comes, backing off while it does not', async () => {
    vi.useFakeTimers();
    let saved = false;
    const confirmPersisted = vi.fn(async () => saved);
    const { delivered, deliver } = gate({ confirmPersisted, confirmAfterMs: 1_000 });
    await deliver(held(1));
    await deliver(chunk(2));

    await vi.advanceTimersByTimeAsync(1_000);
    expect(confirmPersisted).toHaveBeenCalledTimes(1);
    expect(delivered).toEqual([]);
    // Backs off: the next check is two seconds later.
    await vi.advanceTimersByTimeAsync(1_500);
    expect(confirmPersisted).toHaveBeenCalledTimes(1);
    saved = true;
    await vi.advanceTimersByTimeAsync(500);
    expect(confirmPersisted).toHaveBeenCalledTimes(2);
    expect(delivered).toEqual([1, 2]);
  });

  it('stops asking storage once disposed', async () => {
    vi.useFakeTimers();
    const confirmPersisted = vi.fn(async () => false);
    const { deliver } = gate({ confirmPersisted, confirmAfterMs: 1_000 });
    await deliver(held(1));
    deliver.dispose();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(confirmPersisted).not.toHaveBeenCalled();
  });
});
