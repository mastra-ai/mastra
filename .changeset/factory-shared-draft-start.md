---
'@mastra/playground-ui': minor
---

New session drafts and card drafts now start their session the same way. `useDraftSessionStart` from `@mastra/playground-ui/domains/factory/session/thread` gives `SessionView` its `start`: the first prompt shows in the draft at once, your `createSession` creates the session under the draft's id, and the thread opens only once the session exists, with the prompt sent once. If the create fails, the draft stays, the prompt goes back into the composer, and an error notice says why. The next attempt clears that notice, so a retry that works doesn't leave an old error under the message.

```tsx
const start = useDraftSessionStart({
  ready: repositoryId !== undefined,
  createSession: async ({ draftId, prompt }) => {
    const session = await createMySession({ id: draftId, title: prompt });
    queryClient.setQueryData(mySessionKey(draftId), session);
    return { sessionId: draftId, threadId: draftId };
  },
});
return <SessionView start={start} emptyState={<MyDraftHeading />} />;
```

`useCardDraftStart` now runs on the same start, so it behaves the same way. Mount either hook once per draft, keyed by the draft's id.

`Composer` no longer creates the person's session on a user draft itself. If your host relied on that through `SessionHostData.createUserSession`, pass a start to `SessionView`'s `start` (or provide `DraftSessionStartContext`) instead.

Also:

- `SessionHostData.createUserSession` is now optional and deprecated, along with `useCreateUserSessionFromDraft`, `DraftSessionCreateError`, `FailedDraft`, `failedDraftState` and `readFailedDraft`. Nothing calls them now.
- `ChatTranscriptApi.pushNotice` takes an optional `id`, and the new optional `dismissNotice(id)` removes that notice and leaves the others.
- `DraftSessionStart.start` now rejects only after it has shown why in the transcript, so `Composer` no longer adds its own notice for a failed start.
