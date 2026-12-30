---
title: Fix Timing Bugs by Removing a Writer
impact: HIGH
impactDescription: removes the race itself instead of adding a flag, ref, or effect that hides it
tags: rerender, state, useEffect, useRef, race-conditions, server-state
---

## Fix Timing Bugs by Removing a Writer

When the UI shows an old value, loses an update, or depends on which request answers first, two places usually write the same state. Before adding a flag, a ref, an effect, or a prop that makes one of them wait, find both writers and remove one.

1. List everything that writes the value: setters, effects, query results copied into state, and hooks that keep their own copy.
2. Remove a writer. Keep server answers in the query cache and combine them during render.
3. If a hook you call keeps its own copy, finish the value before you pass it in. Don't edit the copy afterwards.

Some state has two writers for a reason, such as a live stream on top of stored history. Merge them in one function that doesn't depend on which one comes first.

**Incorrect (two writers, and a flag that hides the race):**

```tsx
function OrderDetails({ order, isRefetching }: { order: Order; isRefetching: boolean }) {
  const [shownOrder, setShownOrder] = useState(order);

  // Writer 1: the latest order from the server.
  useEffect(() => setShownOrder(order), [order]);

  // Writer 2: the payment. An order that arrives later overwrites it.
  useEffect(() => {
    if (isRefetching) return; // Added to fix the race: both writers are still there.

    let cancelled = false;
    void fetchPayment(order.id).then(payment => {
      if (!cancelled) setShownOrder(current => ({ ...current, payment }));
    });

    return () => {
      cancelled = true;
    };
  }, [order.id, isRefetching]);

  return <OrderSummary order={shownOrder} />;
}
```

**Correct (no copy to write to, so the order of the answers doesn't matter):**

```tsx
function OrderDetails({ order }: { order: Order }) {
  const { data: payment } = usePayment(order.id);

  return <OrderSummary order={order} payment={payment} />;
}
```

Test what the user sees when the answers arrive in the order that used to fail. A test that checks a request was held back only locks the workaround in.

## Review Smells

- A new `isFetching`, `isReady`, or `skip` prop whose only job is to delay an effect.
- A ref or timeout added to fix the order of two updates.
- An effect that fetches, then edits state another effect or hook also sets.
- Query data copied into state, then edited.
- A bug fix that adds state, a ref, an effect, or a prop and removes none.

For values that can be computed from props or state, see `rerender-no-setstate-in-render-or-effect`. For writes the user caused, see `rerender-no-actions-in-effects`.
