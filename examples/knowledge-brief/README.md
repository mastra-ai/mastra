# Knowledge brief example

Give an agent a bounded brief before its first model step, without adding a Knowledge API or tool.

## Run

From this directory, install with `pnpm install`, set `OPENAI_API_KEY` in your environment, then run `pnpm mastra dev`.
Open the Knowledge brief agent in Studio and ask when to harvest apples. The example seeds one demo page on startup.
The workspace overrides use the local Mastra packages; build those packages from the repository root before running the example.

## Configure

```ts
inputProcessors: [
  knowledgeBrief({
    refs: ['team:demo#welcome'],
    search: { limit: 3 }, // omit to read only named references
    budgetTokens: 1500,
  }),
];
```

Attach Knowledge normally to the Agent. The processor calls the Agent's converted `knowledge_read` and `knowledge_search` tools,
which retain the run's resolved scopes, memory identity and persona. It does not supply host principals.

Named references come first, followed by search results for the last user message. A page appears once within the brief,
even when both routes select it. Each section contains the page reference, version, and the JSON result from `knowledge_read`,
including notes and continuation hints supplied by that read. It does not fetch every continuation of a long page.
Missing or unreadable references and tool failures are omitted without exposing why. Disabled or absent tools are not called.

The processor uses `tokenx`'s approximate `estimateTokenCount`, including the brief header and section wrappers.
It stops at the first complete page-result section that would exceed `budgetTokens`. It never cuts a section to fit.
An oversized first section produces no brief; smaller later sections are not used to fill the remaining space.

Pins remain under the existing pin processor and its separate budget. The total allowance is the pin budget plus the brief budget.
Do not repeat pinned pages in `refs`: this example deduplicates references and search hits, not the existing pin block.

The processor runs once at step zero of a new turn and retains that brief for the turn's later steps.
The next turn reads again; there is no cross-turn brief cache. Resumed runs do not build a new brief.
This is example code, not a new public Core export.

## Repository tests

The colocated tests use real Agent runs with InMemoryStore and LibSQL. Their model double captures the model-visible prompt;
Knowledge reads, access checks, storage and the processor are not mocked. From the repository root, run
`pnpm exec vitest run --config examples/knowledge-brief/vitest.config.ts --bail 1 --reporter=dot`.
No model API key is needed for these tests.
