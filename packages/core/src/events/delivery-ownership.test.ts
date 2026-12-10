import { afterEach, describe, expect, it, vi } from 'vitest';
import { createDeliveryOwnership } from './delivery-ownership';

describe('createDeliveryOwnership', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('asks the broker on the first check instead of trusting the handoff', async () => {
    // The consumer may pause between being handed the event and handling it, and lose it meanwhile.
    const extend = vi.fn().mockResolvedValue(false);
    const ownership = createDeliveryOwnership(extend);

    expect(await ownership.verify()).toBe(false);
    expect(extend).toHaveBeenCalledTimes(1);
  });

  it('reuses a prompt confirmation without asking the broker again', async () => {
    const extend = vi.fn().mockResolvedValue(true);
    const ownership = createDeliveryOwnership(extend);

    expect(await ownership.verify()).toBe(true);
    expect(await ownership.verify()).toBe(true);
    expect(extend).toHaveBeenCalledTimes(1);
  });

  it('does not trust a confirmation that arrived after the window, as when paused mid-renewal', async () => {
    vi.useFakeTimers();
    let reply!: (held: boolean) => void;
    const extend = vi
      .fn<() => Promise<boolean>>()
      .mockImplementationOnce(() => new Promise(r => (reply = r)))
      .mockResolvedValue(false);
    const ownership = createDeliveryOwnership(extend);

    const check = ownership.verify();
    // The broker said "held" when asked, but the consumer only processes it seconds later; by then a
    // sibling reclaimed the delivery.
    vi.advanceTimersByTime(5_000);
    reply(true);

    expect(await check).toBe(false);
    expect(extend).toHaveBeenCalledTimes(2);
    expect(ownership.isLost()).toBe(true);
  });

  it('fails open when the broker cannot be reached', async () => {
    const extend = vi.fn().mockRejectedValue(new Error('connection reset'));
    const ownership = createDeliveryOwnership(extend);

    expect(await ownership.verify()).toBe(true);
    expect(extend).toHaveBeenCalledTimes(1);
    expect(ownership.isLost()).toBe(false);
  });
});
