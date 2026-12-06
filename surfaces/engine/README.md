# @mastra/surface-engine

Renderer-agnostic core shared by Mastra surfaces (`@mastra/tui`, and later desktop and mobile).

- `AgentChatSession`: follows one agent thread (messages, tool calls, approvals, active run) for a local `Agent` or a `PlatformAgent`. Several clients can share a thread.
- `listAgentThreads`, `timeAgo`: list a user's past conversations with an agent.
- `PlatformAuth` (`@mastra/surface-engine/platform`): Mastra Platform sign-in, saved credentials, and an authenticated `MastraPlatform` client.

Surfaces only render `session.state` and call session methods; they don't talk to the agent directly.

## Platform navigation

`PlatformFlow` (from `@mastra/surface-engine/platform`) runs the Platform journey without any rendering: home → sign in → project → agent → chat. A surface subscribes, draws the current `step`, and calls actions in response to input.

```typescript
import { PlatformAuth, PlatformFlow } from '@mastra/surface-engine/platform';

const flow = new PlatformFlow(new PlatformAuth());
flow.subscribe(step => draw(step)); // 'home' | 'sign-in' | 'projects' | 'agents' | 'new-agent' | 'threads' | 'chat' | ...
await flow.start();

await flow.enter(); // from home: saved account or browser sign-in
await flow.pickProject(project); // or 'new', then flow.createProject(name)
await flow.pickAgent(agentId); // resumes the latest thread; or 'new', then flow.submitAgent(name), flow.submitAgent(instructions)
await flow.showThreads(); // from chat
await flow.back();
```

In the `chat` step, `step.session` is a started `AgentChatSession`. The flow closes it when you move to another step.

For tests, `@mastra/surface-engine/platform/testing` exports `FakeAuth`, which serves projects, agents and threads from memory through the real `MastraPlatform` client.
