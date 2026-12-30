/**
 * Core feature flags for @mastra/core
 *
 * This set tracks which features are available in the current version of @mastra/core.
 * Dependent packages can check for feature availability to ensure compatibility.
 *
 * @example
 * ```ts
 * import { coreFeatures } from "@mastra/core/features"
 *
 * if (coreFeatures.has('workspaces-v1')) {
 *   // Workspace features available
 * }
 * ```
 */
// Add feature flags here as new features are introduced
export const coreFeatures = new Set<string>([
  'observationalMemory',
  'asyncBuffering',
  'request-response-id-rotation',
  'workspaces-v1',
  'datasets',
  // Dataset item data can be permanently purged from history and linked experiment results.
  'dataset-item-purge',
  'dataset-item-version-check',
  'observability:v1.13.2',
  'observability-delta-polling',
  // Shared span-type-aware input, output, and error preview formatting.
  'observability-span-previews',
  'observability-trace-query-tenant-scope',
  'channels',
  'deploy-diagnosis',
  'model-inference-span',
  'execution-outcomes',
  'internal-usage-rollup',
  'json-prompt-injection:inline',
  'observability-signal-deletion',
  'knowledge-v2',
  // Knowledge schema 4 (pages, notes, stamps, mentions, pins) and its shared bound helpers.
  'knowledge-pages',
  'knowledge-page-limits',
  // KnowledgeStorage.importers: importer bookkeeping beside the pages, and its error classes.
  'knowledge-importers',
  'knowledge-sequences',
  'knowledge-page-records-v1',
  // Experiments can be deleted, including experiments orphaned by dataset
  // deletion, and the deletion cascades to the experiment's observability traces.
  'experiment-deletion',
  // compareExperiments filters by organizationId and projectId. Older cores
  // accept those arguments and ignore them, so callers must fail closed on a
  // scoped comparison unless this flag is present.
  'experiment-comparison-tenancy',
  // Processors can declare the span type they are traced as, and the built-in
  // subsystems declare theirs: SKILL_ACTION, AGENT_SIGNAL, and the memory and
  // workspace types for skills, state signals, memory and workspace
  // instructions.
  //
  // A dependent that only needs to know whether one SpanType member exists
  // should test that member for `undefined` instead of importing this set:
  // `@mastra/core/features` is itself a recent subpath, so importing it raises
  // the oldest core the dependent can load against.
  'processor-span-types',
  // A suspending workflow run saves its sampling decision and trace state
  // (`getWorkflowResumeTracingContext`), and its resume repeats that decision
  // instead of sampling again.
  'workflow-resume-sampling',
  // A resumed or recovered durable run carries the span pair it reports under
  // on the request context (`carrySegmentSpans`), and every durable step ends
  // that pair instead of the run's first one (`segmentSpanData`).
  'durable-segment-spans',
  // Channels accept a `dispatchAgent` hook that picks the agent for each
  // thread. Older cores accept the option and ignore it, so channel providers
  // must refuse it unless this flag is present.
  'channel-dispatch-agent',
  // Core backs off and closes channel connections. Older cores reconnect a
  // failing gateway with no delay and cannot stop it, so a provider must not
  // hand them its gateway unless this flag is present.
  'channel-connection-lifecycle',
]);
