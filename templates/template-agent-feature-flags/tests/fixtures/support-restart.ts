import assert from 'node:assert/strict';
import { mastra } from '../../src/mastra/index.ts';
import { supportRouteSchema } from '../../src/configs/support-routing.ts';
import { createSupportWorkflowContext } from '../../src/mastra/workflows/support-workflow.ts';

const workflow = mastra.getWorkflow('supportWorkflow');
const subject = { userId: 'alice', organizationId: 'acme' };
const context = () => createSupportWorkflowContext(subject);

async function suspendSupportRequest() {
  const run = await workflow.createRun();
  const result = await run.start({
    inputData: { message: 'Help me troubleshoot a failed sync.', pauseBeforeResponse: true },
    requestContext: context(),
  });
  assert.equal(result.status, 'suspended');
  const suspendedStep = result.steps['respond-to-support-request'];
  assert.equal(suspendedStep.status, 'suspended');
  const preview = supportRouteSchema.parse(suspendedStep.suspendPayload);
  assert.equal(preview.agentId, 'support-agent-v2');
  assert.equal(preview.decisions.modelVariant, 'beta');
  return run.runId;
}

async function resume(runId: string) {
  const run = await workflow.createRun({ runId });
  return run.resume({ resumeData: { proceed: true }, requestContext: context() });
}

let payload: unknown;
if (process.argv[2] === 'suspend') {
  const runIds = [];
  for (let index = 0; index < 3; index++) runIds.push(await suspendSupportRequest());
  // Let the local PostHog server observe SDK delivery before ending this process.
  const exposure = await fetch(new URL('/wait-for-exposure', process.env.POSTHOG_HOST), {
    signal: AbortSignal.timeout(12_000),
  });
  assert.equal(exposure.status, 204);
  payload = runIds;
} else {
  const [, , , originalId, invalidId, unrelatedId] = process.argv;
  const store = await mastra.getStorage()?.getStore('workflows');
  assert.ok(store);
  const selection = { workflowName: workflow.id, runId: invalidId };
  const snapshot = await store.loadWorkflowSnapshot(selection);
  assert.ok(snapshot);
  // Keep the suspended run valid and remove only the support checkpoint.
  await store.persistWorkflowSnapshot({ ...selection, snapshot: { ...snapshot, value: {} } });

  const original = await resume(originalId);
  assert.equal(original.status, 'success');
  const invalid = await resume(invalidId);
  assert.equal(invalid.status, 'failed');
  assert.match(invalid.error.message, /stored support assignment is invalid/);
  const unrelated = await resume(unrelatedId);
  assert.equal(unrelated.status, 'success');

  const fresh = await (
    await workflow.createRun()
  ).start({
    inputData: { message: 'Help me troubleshoot a failed sync.' },
    requestContext: context(),
  });
  assert.equal(fresh.status, 'success');
  payload = { original: original.result, unrelated: unrelated.result, fresh: fresh.result };
}

await mastra.shutdown();
console.log(JSON.stringify(payload));
