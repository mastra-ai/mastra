---
'@mastra/playground-ui': minor
---

Added `LoadErrorState`, one error state for a page or tab whose data failed to load. It says what went wrong in plain words instead of the raw `HTTP error! status: 502`, shows a drawing for the cause beside the text, and offers Retry only when retrying can help (a dropped connection, a busy or failing server). A 403 names the resource, and a 401 shows the host's session expired state.

```tsx
import { LoadErrorState } from '@mastra/playground-ui/components/LoadErrorState';

<LoadErrorState
  title="Couldn’t load prompts"
  error={query.error}
  resource="prompts"
  art="prompts"
  onRetry={() => void query.refetch()}
  retrying={query.isRefetching}
  sessionExpired={<SessionExpired variant="fill" onLogIn={logIn} />}
/>;
```

Full-page empty and error states now use the split layout with an `EmptyStateArt` drawing: Prompts, Agents, Datasets, Experiments, Logs, Traces, Scorers and more. `PermissionDenied` and `SessionExpired` with `variant="fill"` do too; small states inside panels, tables and dialogs stay compact.

`sources.css` now also scans the components' own stylesheets, so the theme variables they read (like the failed drawing's red) are kept by your Tailwind build.

**Removed** (use `LoadErrorState` and `EmptyStateArt` instead):

- `EmptyStateIllustration` and `EmptyStateIllustrationName` from `@mastra/playground-ui/components/EmptyState`
- `LoadError` from the datasets domain and `TracesErrorContent` from the traces domain

```tsx
// Before
<LoadError error={query.error} resource="datasets" title="Failed to load datasets" />
<TracesErrorContent error={query.error} resource="traces" errorTitle="Failed to load traces" />

// After
<LoadErrorState title="Failed to load traces" error={query.error} resource="traces" art="traces" onRetry={() => void query.refetch()} />

// Before
<EmptyState iconSlot={<EmptyStateIllustration name="traces" />} titleSlot="No traces yet" />

// After
<EmptyState layout="split" iconSlot={<EmptyStateArt name="traces" />} titleSlot="No traces yet" />
```

**Changed props:** `LogsErrorContent` takes `title`, `onRetry` and `retrying` (was `errorTitle`). `ObservabilityCapabilityGateError` now requires the `error`. `CardDraftView.Error` takes `error` instead of `message`, and an optional `sessionExpired`.

```tsx
// Before
<LogsErrorContent error={logs.error} resource="logs" errorTitle="Failed to load logs" />
<CardDraftView.Error message={message} onRetry={retry} />

// After
<LogsErrorContent error={logs.error} resource="logs" title="Failed to load logs" onRetry={() => void logs.refetch()} retrying={logs.isRefetching} />
<CardDraftView.Error error={error} onRetry={retry} />
```
