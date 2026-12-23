---
'@mastra/platform': patch
---

Fixed traces in the Workstation needing `MASTRA_PLATFORM_OBSERVABILITY_ENDPOINTS` on the production Platform. `project.getObservability()` now uses the Platform's own trace endpoints when the API is the production Platform; other Platform APIs still need the setting.

Added `project.withAccessToken(accessToken)`: the same project and organization reading with another credential. Knowledge, file systems, sandboxes and browser sessions accept organization API keys but not a person's CLI sign-in, so a tool signed in as a person can read them with a key:

```ts
const keyed = project.withAccessToken(process.env.MASTRA_ORG_API_KEY!);
const files = await keyed.inspectFilesystem('fs_123');
```

Added `project.requestMcp(init)`, which sends a request to the Platform's hosted MCP server with the client's credentials and returns the response unread, so a host can relay it to an MCP client that holds no credentials of its own.

Added `agent.getThreadSandbox(threadId, { resourceId })`: the live sandbox a managed agent runs commands in for one of the end user's threads, or `null` until it has run one there. It only looks the sandbox up, so it never starts one, and only the thread's owner can read it:

```ts
const sandbox = await agent.getThreadSandbox('thread_123', { resourceId: 'user_1' });
if (sandbox) await project.sandboxes.exec(sandbox.id, 'git status');
```
