---
title: Fire User Actions from Handlers, Never from Effects
impact: HIGH
impactDescription: prevents duplicate writes, dropped mutation callbacks, and spinners that never resolve
tags: rerender, useEffect, useRef, event-handlers, strict-mode, mutations
---

## Fire User Actions from Handlers, Never from Effects

A user action is a write the user caused: a create mutation, a POST, a delete, a "start session". It belongs to the event that caused it. Fire it from the event handler, or from a route `action` when the user submits a form. Never fire it from a `useEffect` that runs because a component mounted.

An effect runs because the component rendered, not because the user did something. React is free to run it more than once. `StrictMode` does so on purpose in development: it mounts the component, runs the cleanup, and mounts it again. A write in an effect therefore runs twice. A `useRef` guard stops the second run, but the write still fires on every visit, not on what the user did.

With `mutate`, the guard also hangs the UI. TanStack Query's `useMutation` detaches its observer from the in-flight mutation during the simulated unmount, and the remount does not reattach it. The callbacks passed to `mutate(vars, { onSuccess, onError })` never fire, and `isPending` and `error` never update. The request succeeds on the server while the UI shows its spinner forever.

Effects are for synchronizing with an external system: a subscription, a socket, a DOM API. Such an effect must survive mount, cleanup, mount. Its cleanup undoes its setup, so running the pair twice leaves the same state as running it once. If an effect only works when it runs exactly once, it is not an effect.

The test is what caused the write. A write caused by the component being shown, such as a view impression sent to analytics, may live in an effect (see `rerender-no-usememo-usecallback`): showing the component is its cause, and a duplicate impression in development breaks nothing. A write caused by a user interaction never does.

**Incorrect (a route that creates on mount, with a run-once guard):**

```tsx
function NewSessionRoute({ projectId }: { projectId: string }) {
  const navigate = useNavigate();
  const createSession = useCreateSession(projectId);
  const started = useRef(false);

  useEffect(() => {
    if (started.current) return;
    started.current = true;
    createSession.mutate(undefined, {
      // Dropped after the StrictMode cleanup: this never runs.
      onSuccess: ({ sessionId }) => void navigate(`/sessions/${sessionId}`, { replace: true }),
    });
  }, [createSession, navigate]);

  return <Spinner label="Starting session" />;
}
```

**Correct (the handler that caused the action fires it):**

```tsx
function NewSessionButton({ projectId }: { projectId: string }) {
  const createSession = useCreateSession(projectId);

  const handleClick = async () => {
    try {
      await createSession.mutateAsync();
    } catch (error) {
      toast.error(getErrorMessage(error));
    }
  };

  return (
    <Button onClick={handleClick} disabled={createSession.isPending}>
      New session
    </Button>
  );
}
```

`mutateAsync` resolves from the mutation itself, not from the component's observer, so StrictMode or an unmount cannot drop the result. The component owns the failure feedback, in a `try/catch` around `mutateAsync` (see "Hooks don't own UI toasts" in `testing-bdd-no-mocks`). No route that writes on mount is needed. When the URL must stay an entry point, such as a sidebar link, a bookmark, or an email link, render the button on that page instead of writing on arrival. Never `navigate` after the `await`: the user may have moved on, and the late redirect pulls them back. To land on the new session, use a route `action`.

**Correct (a route `action` fires it when the user submits a form):**

```tsx
// Route /projects/:projectId/sessions/new. The form's POST runs this action; a link or GET visit does not.
export async function newSessionAction({ params }: ActionFunctionArgs) {
  if (!params.projectId) throw new Response('Project not found', { status: 404 });
  const { sessionId } = await createSession(params.projectId);
  return redirect(`/sessions/${sessionId}`);
}

function NewSessionForm() {
  return (
    <Form method="post" action="new">
      <Button type="submit">New session</Button>
    </Form>
  );
}
```

If the user navigates elsewhere before the action finishes, React Router drops the redirect. Use a route `action`, not a `loader`, for a write. A loader can run again on navigation and after a successful action, so a write in it can repeat.

**Correct (an effect that survives mount, cleanup, mount):**

```tsx
function useSessionEvents(sessionId: string, onEvent: (event: MessageEvent<string>) => void) {
  const handleEvent = useEffectEvent(onEvent);

  useEffect(() => {
    const source = new EventSource(`/api/sessions/${sessionId}/events`);
    source.onmessage = event => handleEvent(event);

    return () => source.close();
  }, [sessionId]);
}
```

StrictMode opens, closes, and opens again, and ends with one live connection. The Effect Event reads the latest `onEvent` without reconnecting when the caller passes a new function (`rerender-useeffect-function-calls`).

## Review Smells

- `mutate(...)`, `mutateAsync(...)`, `fetch(..., { method: 'POST' })`, or any create/update/delete call inside `useEffect` or `useLayoutEffect`, unless showing the component is the cause, as with a view impression.
- A `useRef` flag such as `started`, `didRun`, `hasFired`, or `initialized` checked at the top of an effect.
- A route or page whose only job is to perform a write on mount and redirect: a `/new` URL that creates something when visited.
- A write in a `loader` instead of an `action`.
- An effect with no cleanup that opens a connection, subscribes, or starts a timer.
- A bug that reproduces only in development, or disappears when `StrictMode` is removed.

References:

- [Synchronizing with Effects: Don't use refs to prevent Effects from firing](https://react.dev/learn/synchronizing-with-effects#dont-use-refs-to-prevent-effects-from-firing)
- [Synchronizing with Effects: Not an Effect, buying a product](https://react.dev/learn/synchronizing-with-effects#not-an-effect-buying-a-product)
- [You Might Not Need an Effect: Sending a POST request](https://react.dev/learn/you-might-not-need-an-effect#sending-a-post-request)
- [useEffectEvent: Using Effect Events in custom Hooks](https://react.dev/reference/react/useEffectEvent#using-effect-events-in-custom-hooks)
- [TanStack Query: Mutations, per-call callbacks and unmount](https://tanstack.com/query/latest/docs/framework/react/guides/mutations)
- [React Router: Actions](https://reactrouter.com/start/data/actions)
