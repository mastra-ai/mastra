import { useState } from 'react';

export interface FeaturedReviewItem {
  /** The item open in the detail panel, if any. */
  id?: string;
  open: (itemId: string) => void;
  /** Opens the item, or closes it when it is the open one (a row click). */
  toggle: (itemId: string) => void;
  close: () => void;
}

/**
 * The review item open in the detail panel. The host can ask for one (e.g. a `?review=<id>` deep link); asking for
 * another, or for none, replaces whatever the user opened since. Each pick remembers the request it was made under,
 * so a new request wins during render instead of being copied into state by an effect.
 */
export function useFeaturedReviewItem(requestedId: string | undefined): FeaturedReviewItem {
  const [pick, setPick] = useState({ request: requestedId, id: requestedId });
  const id = pick.request === requestedId ? pick.id : requestedId;
  const choose = (itemId: string | undefined) => setPick({ request: requestedId, id: itemId });

  return {
    id,
    open: choose,
    toggle: itemId => choose(itemId === id ? undefined : itemId),
    close: () => choose(undefined),
  };
}
