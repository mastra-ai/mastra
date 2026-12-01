---
'@mastra/factory': minor
---

A board phase can now pick what the code agent runs it on, in `runner.model`: one of the project's model packs, or a single model at a thinking level, the same choice a person makes in a session.

```ts
runner: { context: 'work', model: { kind: 'pack', packId: 'cheap' } }
runner: { context: 'review', model: { kind: 'model', modelId: 'anthropic/claude-opus-4-6', thinkingLevel: 'high' } }
```

A card entering the phase runs on that pack's models and fallback order, or on that one model. When the card moves on, the next phase's model takes over, even when both phases share a session. A phase that names none runs on the default pack, and a pack or model a person picks in the session still wins. Another agent working the phase runs on its own models.

A phase names a model only where the project's work-item runs share one pack set, under the `factory` and `hybrid` model scopes. Storing a board that names a pack the project doesn't have, or any model where the project shares no packs, is refused with `422 unknown_model_pack`. When a pack is deleted later, the phase's runs use the default pack and the board catalog lists the problem. The catalog now also returns `modelPacks`, with each pack's models, and `defaultModelPackId`.

`resolveModelSelection()` from `@mastra/factory/model-packs` now takes the phase's model and returns the route a run follows (`{ kind: 'pack', pack }` or `{ kind: 'model', model }`) instead of a pack. Read the models it runs in order with `modelRouteModels(route)`.

A host that serves boards from Factory storage passes each project's pack set with the new `projectModelPacks` option of `ProjectBoardCache`:

```ts
import { projectModelPacksOf } from '@mastra/factory/boards/board-model-packs';
import { ProjectBoardCache } from '@mastra/factory/boards/project-boards';

const boards = new ProjectBoardCache({
  ...options,
  projectModelPacks: projectModelPacksOf(projectsStorage),
});
```

Without the option, the catalog has no `modelPacks` and a board naming a model is refused. Boards that name none work as before.
