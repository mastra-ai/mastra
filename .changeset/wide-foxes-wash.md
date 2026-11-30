---
'@mastra/core': patch
---

Fixed `.map()` losing its return type in workflows. A function passed to `.map()` now sets the input type of the next step, so TypeScript reports an error when that step expects a different shape. Synchronous mapping functions are now accepted too. `.dowhile()`, `.dountil()` and `.foreach()` now check the previous output the same way `.then()` does (the previous output must satisfy the step's input); they used to check the reverse, which rejected steps with optional input fields.

```ts
workflow
  .map(async ({ inputData }) => ({ wrong: inputData.value }))
  // Before: compiled. Now: type error, the step expects { name: string }
  .then(stepNeedingName);
```

Chains that compiled only because `.map()` returned `any` now fail type checking; return the shape the next step expects. The check uses the next step's parsed schema type, so a field with a Zod `.default()` counts as required: return it from the mapper, or drop the schema default. Object-form mappings (`.map({ key: { step, path } })`) still produce `any`.

Because loops now check the same direction as `.then()`, a loop step that needs fields the previous step does not produce is rejected even without `.map()`. These chains used to compile and then failed input validation at runtime:

```ts
workflow
  .then(producesName) // outputs { name: string }
  // Before: compiled, failed at runtime. Now: type error, the step expects { name: string; age: number }
  .dountil(needsNameAndAge, async () => true);
```

A `.map()` function's `requestContext` is now typed from the workflow's `requestContextSchema`, so reading a key the schema does not declare is a type error. `.agent('agent-id')` now checks the previous output against `{ prompt: string }`, like `.agent(agent)` already did.

Fixes #6751
