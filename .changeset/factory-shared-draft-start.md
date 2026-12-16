---
'@mastra/playground-ui': minor
---

Added `useDraftSessionStart` to `@mastra/playground-ui/domains/factory/session/thread`, so new session drafts and card drafts start their session the same way. It gives `SessionView` its `start`: the first prompt shows in the draft at once, your `createSession` creates the session, and the thread opens only once the session exists, with the prompt sent once. If the create fails, the draft stays, the prompt goes back into the composer, and an error notice says why.

```tsx
const start = useDraftSessionStart({
  ready: repositoryId !== undefined,
  createSession: async ({ draftId, prompt }) => {
    const session = await createMySession({ id: draftId, title: prompt });
    queryClient.setQueryData(mySessionKey(session.id), session);
    return { sessionId: session.id, threadId: session.threadId };
  },
});
return <SessionView start={start} emptyState={<MyDraftHeading />} />;
```

For a card's draft, pass the card too: `useDraftSessionStart({ ready, createSession, card: { item, bindSession } })`. The hook needs a `QueryClientProvider` above it and `SessionHost.draftSessionId` set on the draft, and is mounted once per draft, e.g. `<Draft key={draftId} />`.

If someone leaves a draft and presses Back while the session is starting, the draft route can wait for `awaitDraftSessionStart(queryClient, draftId, signal)` before opening the thread. If creation fails while the draft is closed, supply `takeFailedStart: () => takeFailedDraftStart(queryClient, draftId)` on `start` to restore the prompt, images, model and thinking setting for retry.

`ChatTranscriptApi.pushNotice` takes an optional `id`, and the new optional `dismissNotice(id)` removes that notice and leaves the others.

Fixed a failed start's error staying under the message after a retry worked: a start that rejects shows its error's message in the transcript, and the next attempt takes that notice back. This holds for any `start` a host provides, on a transcript with `dismissNotice`, which `ManagedAgentSessionProvider` now has.

Deprecated, and removed at the next major; each keeps working as before:

- `useCardDraftStart`: use `useDraftSessionStart` with its `card`.
- `Composer` creating the person's session on a user draft through `SessionHostData.createUserSession` when the host provides no start: pass a start to `SessionView`'s `start` (or provide `DraftSessionStartContext`) instead.
- `SessionHostData.createUserSession`, `useCreateUserSessionFromDraft`, `DraftSessionCreateError`, `FailedDraft`, `failedDraftState` and `readFailedDraft`, which serve only that path.
