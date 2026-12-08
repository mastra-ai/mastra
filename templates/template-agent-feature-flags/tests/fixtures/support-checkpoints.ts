import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { supportWorkflowIds } from '../../src/mastra/core/feature-flags/protected-actions.ts';
import { mastra } from '../../src/mastra/index.ts';
import { createSupportWorkflowContext } from '../../src/mastra/workflows/support-workflow.ts';

// Each invocation is a new process opening the real persisted workflow store.
const workflow = mastra.getWorkflow('supportWorkflow');
const store = await mastra.getStorage()?.getStore('workflows');
assert.ok(store);
const [operation, serialized = '{}'] = process.argv.slice(2);
const args = JSON.parse(serialized);
const subject = args.subject ?? { userId: 'alice', organizationId: 'acme' };
const context = () => createSupportWorkflowContext(subject);
const selection = (runId: string) => ({ workflowName: workflow.id, runId });
const load = (runId: string) => store.loadWorkflowSnapshot(selection(runId));
let payload: unknown;
if (operation === 'start') {
  const run = await workflow.createRun({ resourceId: subject.userId });
  const result = await run.start({
    inputData: {
      message: args.message ?? 'Help me troubleshoot a failed sync.',
      pauseBeforeResponse: args.pause ?? true,
    },
    requestContext: context(),
  });
  payload = { runId: run.runId, result, snapshot: await load(run.runId) };
} else if (operation === 'resume' || operation === 'resume-cancel') {
  const run = await workflow.createRun({ runId: args.runId });
  try {
    const pending = run.resume({ resumeData: { proceed: true }, requestContext: context() });
    if (operation === 'resume-cancel') {
      const observer = new AbortController();
      try {
        const checkpoint = (async () => {
          const endpoint =
            args.modelCount === undefined
              ? `/wait-for-critical?count=${args.criticalCount}`
              : `/wait-for-model?count=${args.modelCount}`;
          const response = await fetch(new URL(endpoint, process.env.POSTHOG_HOST), {
            signal: AbortSignal.any([observer.signal, AbortSignal.timeout(12_000)]),
          });
          assert.equal(response.status, 204);
        })();
        const outcome = await Promise.race([
          pending.then(() => ({ observed: false }) as const),
          checkpoint.then(
            () => ({ observed: true }) as const,
            (error: unknown) => ({ observed: false, error }) as const,
          ),
        ]);
        if ('error' in outcome) {
          await Promise.allSettled([run.cancel(), pending]);
          throw outcome.error;
        }
        if (!outcome.observed) throw new Error('Resume finished before the cancellation checkpoint was observed.');
        await run.cancel();
      } finally {
        observer.abort();
      }
    }
    const result = await pending;
    payload = { result, snapshot: await load(args.runId) };
  } catch (error) {
    payload = { error: error instanceof Error ? error.message : String(error), snapshot: await load(args.runId) };
  }
} else if (operation === 'cancel') {
  await (await workflow.createRun({ runId: args.runId })).cancel();
  payload = await load(args.runId);
} else if (operation === 'import') {
  // Unmodified native F8 snapshots, captured at c9a13083a6a4338107bafcbd2c3458fb320aa962.
  // The original run IDs, step graph, indices, payloads and timestamps are retained.
  const snapshot = JSON.parse(await readFile(new URL(`./support-v1-${args.variant}.json`, import.meta.url), 'utf8'));
  await store.persistWorkflowSnapshot({ ...selection(snapshot.runId), resourceId: 'alice', snapshot });
  payload = { runId: snapshot.runId, snapshot: await load(snapshot.runId) };
} else if (operation === 'corrupt') {
  const snapshot = await load(args.runId);
  assert.ok(snapshot);
  const value = structuredClone(snapshot.value) as Record<string, any>;
  if (args.kind === 'missing') delete value.checkpoint;
  if (args.kind === 'invalid') value.checkpoint.snapshot.decisions['experimental-model'].value = 'unknown';
  if (args.kind === 'mismatch') {
    value.checkpoint.workflowId =
      value.checkpoint.workflowId === supportWorkflowIds.stable ? supportWorkflowIds.beta : supportWorkflowIds.stable;
  }
  if (args.kind === 'foreign') value.checkpoint.userId = 'bob';
  await store.persistWorkflowSnapshot({ ...selection(args.runId), snapshot: { ...snapshot, value } });
  payload = await load(args.runId);
} else {
  payload = await load(args.runId);
}
await mastra.shutdown();
console.log(JSON.stringify(payload));
