---
'@mastra/playground-ui': minor
'@mastra/react': minor
---

Added a shared start for a Factory card's draft, so a host no longer writes its own `CardDraftStart`. `useCardDraftStart(item, { ready, createSession, bindSession? })` from `@mastra/playground-ui/domains/factory/card-session` shows the first prompt at once, calls the host's `createSession`, records the session on the card with the card's branch, and opens the session's thread in place with the prompt handed off to it. A failed start takes the prompt back off the transcript and throws why; the draft keeps owning a session its failed start created. Someone who left the draft while its session started stays where they went.

`useBindCardSession(factoryProjectId)` from `@mastra/react/hooks/factory` records a session on a card as its chat session. Pass it as `bindSession`. Hosts whose `createSession` already records the session on the card omit the value.

Before:

```tsx
const bind = useUpdateWorkItemMutation(factoryProjectId);
const start: CardDraftStart = {
  ready: !opening && !bind.isPending,
  start: async ({ prompt, files }) => {
    const session = await createSession();
    await bind.mutateAsync({
      id: item.id,
      patch: {
        sessions: {
          chat: { sessionId: session.threadId, threadId: session.threadId, branch: itemSessionSpec(item).branch },
        },
      },
    });
    stashHandoffFiles(session.threadId, files);
    navigate(threadHref(session.threadId), {
      replace: true,
      state: startPromptHandoff(session.threadId, prompt, { modelSelection }),
    });
  },
  ownsSession: sessionId => sessionId === draftId,
};
```

After:

```tsx
const start = useCardDraftStart(item, {
  ready: !opening,
  createSession: async () => {
    const session = await createSession();
    return { sessionId: session.threadId, threadId: session.threadId };
  },
  bindSession: useBindCardSession(factoryProjectId),
});

<CardDraftView item={item} board={board} start={start} controls={controls} emptyThreadState={<EmptyThreadState />} />;
```

`createSession(item, created)` gets a `created(session)` callback: call it once the session has an id, before anything that could record it on the card, so a start that fails after that still owns the session. The new types are `CardDraftStartOptions`, `CardDraftSession` and `CardSessionBinding`.
