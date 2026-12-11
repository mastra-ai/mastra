import { AsyncLocalStorage } from 'node:async_hooks';

/** How recently the broker must have confirmed the delivery for a check to skip asking it again. */
const CONFIRMATION_WINDOW_MS = 1_000;

/**
 * Whether this consumer still holds the delivery it is handling. A broker that
 * redelivers an unrenewed event hands it to another consumer while the original
 * handler may still be running (for example after the process was paused), so
 * work that must happen at most once per delivery checks this first.
 */
export interface DeliveryOwnership {
  /** True once the broker reported that another consumer holds the delivery. */
  isLost(): boolean;
  /** Asks the broker, at most once per short window, whether the delivery is still held. */
  verify(): Promise<boolean>;
}

/**
 * Tracks one delivery's ownership through its `extend` callback, which resolves
 * `false` once the broker has given the delivery to another consumer.
 */
export function createDeliveryOwnership(extend: () => Promise<boolean | void>): DeliveryOwnership & {
  /** Renew the delivery, recording a loss. */
  renew(): Promise<void>;
  /** The delivery settled; later work from its handler is no longer gated on it. */
  settle(): void;
} {
  let lost = false;
  let settled = false;
  // Only a broker reply confirms the delivery; the consumer may have paused between delivery and handling.
  let confirmedAt = 0;
  let inFlight: Promise<void> | undefined;
  const isFresh = () => Date.now() - confirmedAt < CONFIRMATION_WINDOW_MS;
  const renew = () => {
    // A reply proves ownership as of the request, not as of when this consumer got to process it.
    const requestedAt = Date.now();
    inFlight ??= extend()
      .then(held => {
        if (held === false) lost = true;
        else confirmedAt = requestedAt;
      })
      .finally(() => {
        inFlight = undefined;
      });
    return inFlight;
  };
  return {
    isLost: () => lost,
    async verify() {
      if (lost) return false;
      if (settled || isFresh()) return true;
      // A broker that can't be reached does not prove another consumer holds the delivery.
      const before = confirmedAt;
      await renew().catch(() => {});
      // A reply that arrived late (for example the consumer paused while it was in flight) is no longer
      // current; ask once more rather than trust it.
      if (!lost && !settled && confirmedAt !== before && !isFresh()) await renew().catch(() => {});
      return !lost;
    },
    renew,
    settle() {
      settled = true;
    },
  };
}

const deliveryScope = new AsyncLocalStorage<DeliveryOwnership | undefined>();

/** Run `fn` with `ownership` describing the delivery it handles. */
export function runInDelivery<T>(ownership: DeliveryOwnership | undefined, fn: () => T): T {
  return deliveryScope.run(ownership, fn);
}

/** The delivery the current async context handles, if its broker can report ownership. */
export function currentDeliveryOwnership(): DeliveryOwnership | undefined {
  return deliveryScope.getStore();
}
