---
'@mastra/factory': minor
---

A board phase can now name the model pack its runs use, in `runner.modelPackId`. A card entering the phase runs on that pack's models and fallback order. When the card moves on, the next phase's pack takes over, even when both phases share a session. A phase that names no pack runs on the default pack, and a pack or model a person picks in the session still wins.

A phase names a pack only where the project's work-item runs share one pack set, under the `factory` and `hybrid` model scopes. Storing a board that names a pack the project doesn't have is refused with `422 unknown_model_pack`. When a pack is deleted later, the phase's runs use the default pack and the board catalog lists the problem. The catalog now also returns `modelPacks` and `defaultModelPackId`, and a run queued for another agent carries the phase's `modelPackId` for the host that runs it.

A host that serves boards from Factory storage passes each project's pack set with the new `projectModelPacks` option of `ProjectBoardCache`:

```ts
import { projectModelPacksOf } from '@mastra/factory/boards/board-model-packs';
import { ProjectBoardCache } from '@mastra/factory/boards/project-boards';

const boards = new ProjectBoardCache({
  ...options,
  projectModelPacks: projectModelPacksOf(projectsStorage),
});
```

Without the option, the catalog has no `modelPacks` and a board naming a pack is refused. Boards that name no pack work as before.
