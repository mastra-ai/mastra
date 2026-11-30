---
'@mastra/factory': minor
---

A board phase can now name the agent that works it, for hosts that serve boards from Factory storage and run the cards themselves. `defineBoard()` and stored boards accept any agent ID in `runner.agentId`. Before, `defineBoard()` threw for every agent but `code-agent`, and a stored board could not name one.

Factory stores the agent on the phase and on the run queued when a card enters it, and lists it in the board catalog: `GET /web/factory/projects/:id/boards` now answers `agents`, the agents a phase of the project may name, and the `agentId` of each working phase. A phase on another agent needs no skill. Without one, its run is a plain prompt built from the card and the runner's `instructions`, and it keeps the phase's `goal`.

A host lists each project's agents with the new `projectAgents` option of `ProjectBoardCache`. A board that names an agent its project does not have is refused with `422 unknown_agent`.

```ts
import type { BoardAgent } from '@mastra/factory';
import { ProjectBoardCache } from '@mastra/factory/boards/project-boards';

const supportAgents: BoardAgent[] = [{ id: 'support-agent', name: 'Support' }];

const boards = new ProjectBoardCache({
  ...options,
  projectAgents: { list: async ({ orgId, factoryProjectId }) => supportAgents },
});
```

Factory itself still runs only `code-agent`, and has no API yet for a host to take over a run. In a `MastraFactory`:

- `new MastraFactory()` throws for a code board that names another agent.
- Storing one, through the boards API or `upsertBoard()`, is refused with `unknown_agent`.
- A queued run for another agent fails with `unsupported_agent` and never starts on `code-agent`.

Boards that name no agent, or `code-agent`, work as before.
