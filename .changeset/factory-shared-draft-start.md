---
'@mastra/playground-ui': minor
---

New session drafts and card drafts now start their session the same way. `useDraftSessionStart` from `@mastra/playground-ui/domains/factory/session/thread` gives `SessionView` its `start`: the first prompt shows in the draft at once, your `createSession` creates the session, and the thread opens only once the session exists, with the prompt sent once. If the create fails, the draft stays, the prompt goes back into the composer, and an error notice says why.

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

`useCardDraftStart` now runs on the same start. Before, it needed only the card and your `createSession`. Now it needs, like `useDraftSessionStart`:

- a `QueryClientProvider` above it;
- `SessionHost.draftSessionId` set on the draft, or the start rejects;
- one mount per draft, keyed by the draft's id, e.g. `<CardDraft key={draftId} />`.

`Composer` no longer creates the person's session on a user draft itself. If your host relied on that through `SessionHostData.createUserSession`, pass a start to `SessionView`'s `start` (or provide `DraftSessionStartContext`) instead.

A start that rejects shows its error's message in the transcript, and the next attempt takes that notice back, so a retry that works doesn't leave an old error under the message. This holds for any `start` a host provides.

Also:

- `SessionHostData.createUserSession`, `useCreateUserSessionFromDraft`, `DraftSessionCreateError`, `FailedDraft`, `failedDraftState` and `readFailedDraft` are deprecated. Nothing in this package calls them now.
- `ChatTranscriptApi.pushNotice` takes an optional `id`, and the new optional `dismissNotice(id)` removes that notice and leaves the others.
