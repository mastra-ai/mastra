---
'@mastra/react': minor
'@mastra/client-js': minor
---

Added composite Factory session hooks to `@mastra/react/hooks/factory`, so any app hosting a Factory session can read the same values without copying Factory's code:

- `useChatModelCatalogRead(chat, project)` reads the model catalog a chat offers, along with its scope and catalog target. `newChatCatalogTarget` names the catalog a new chat reads.
- `useSessionVoice(factoryProjectId)` returns the composer's voice input once the project's voice settings are read.
- `usePlanFileReader(workspacePath)` reads a `submit_plan` call's plan file. `useSubmittedPlanFile` reads it for a card that shows it.
- `useWorkspaceRefresh()` marks a workspace's changes and files stale after a run or a file-changing tool call. `refreshWorkspaceAfterRun` and `refreshWorkspaceFiles` do the same with a given `QueryClient`.
- `useSessionSubscriptions(sessionId, threadId, session)` returns the open session's repository and the pull requests its thread follows, the card panel's `sessionSubscriptions`. `useThreadSubscriptions` reads one thread's, and `FactoryWeb.pullRequestSubscriptions` in `@mastra/client-js` is the read behind them.
- `pullRequestSubscriptionsQueryOptions`, `planFileQueryOptions` and `voiceSettingsQueryOptions` let a route loader start these reads.

```tsx
import { usePlanFileReader, useSessionVoice, useWorkspaceRefresh } from '@mastra/react/hooks/factory';

const voice = useSessionVoice(factoryProjectId);
const readPlanFile = usePlanFileReader(workspacePath);
const { onWorkspaceRunCompleted, onWorkspaceFilesChanged } = useWorkspaceRefresh();
```
