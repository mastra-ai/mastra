---
'@mastra/factory': minor
---

A board phase can now set what the code agent runs it on, with `runner.model`: one of the project's model packs, or one model at a thinking level, the same choice a person makes in a session. A card switches model when it moves to the next phase. A model picked in the session still wins, and a phase without one runs on the default pack.

```ts
runner: { context: 'work', model: { kind: 'pack', packId: 'cheap' } }
```

A host that serves boards from Factory storage enables it by passing `projectModelPacks: projectModelPacksOf(projectsStorage)` to `ProjectBoardCache`.

`resolveModelSelection()` from `@mastra/factory/model-packs` now takes the phase's model and returns the route a run follows instead of a pack. Read its models in order with `modelRouteModels(route)`, which returns `[]` for no route.

```ts
// Before
const models = resolveModelSelection(set, stored, sessionModelId)?.models ?? [];
// After
const models = modelRouteModels(resolveModelSelection(set, stored, sessionModelId, phaseModel));
```
