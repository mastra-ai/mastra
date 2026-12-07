import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { loadEnvFile } from 'node:process';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { exampleProfiles } from '../src/configs/profiles.ts';
import { supportAgentIds } from '../src/configs/support-settings.ts';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const owner = 'support-checkpoint-demo:alice';
const prefix = 'support-checkpoint-demo-';
const runIdSchema = z
  .string()
  .regex(/^support-checkpoint-demo-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);
const { userId, organizationId } = exampleProfiles.alice;
const subject = { userId, organizationId };
class CommandError extends Error {}
let mastra;
let provider;
let storage;

try {
  const [operation, runId, ...extra] = process.argv.slice(2);
  if (
    !['start', 'inspect', 'resume'].includes(operation) ||
    extra.length ||
    (operation === 'start' ? runId : !runIdSchema.safeParse(runId).success)
  ) {
    throw new CommandError('Use node scripts/checkpoint-demo.mjs start | inspect <runId> | resume <runId>.');
  }
  if (existsSync(resolve(root, '.env'))) loadEnvFile(resolve(root, '.env'));
  // Resolve the command's default storage relative to the template directory.
  process.chdir(root);
  process.env.MASTRA_PROJECT_ROOT = root;
  ({ mastra } = await import('../src/mastra/index.ts'));
  const { createSupportWorkflowContext } = await import('../src/mastra/workflows/support-workflow.ts');
  const { supportRouteSchema, supportRouter } = await import('../src/configs/support-routing.ts');
  const { supportWorkflowIds, supportWorkflowIdSchema, protectedStopSchema } =
    await import('../src/mastra/core/feature-flags/protected-actions.ts');
  const { criticalReasons } = await import('../src/mastra/core/feature-flags/critical-control.ts');
  const { getPostHogCriticalProvider } = await import('../src/mastra/core/feature-flags/posthog.ts');
  provider = getPostHogCriticalProvider();
  storage = mastra.getStorage();
  const workflow = mastra.getWorkflow('supportWorkflow');
  const store = await storage?.getStore('workflows');
  if (!store) throw new CommandError('Workflow storage is required.');
  const checkpointSchema = z.object({
    version: z.literal(2),
    userId: z.literal(userId),
    organizationId: z.literal(organizationId),
    agentId: supportRouteSchema.shape.agentId,
    workflowId: supportWorkflowIdSchema,
  });
  const auditSchema = z.strictObject({
    workflowId: supportWorkflowIdSchema,
    checkpoint: z.enum(['workflow-response', 'document-analysis']),
    action: z.enum(['completed', 'blocked']),
    reason: z.enum(criticalReasons),
  });

  async function inspect(id) {
    runIdSchema.parse(id);
    const record = await store.getWorkflowRunById({ workflowName: workflow.id, runId: id });
    if (!record || record.resourceId !== owner || record.workflowName !== workflow.id || record.runId !== id) {
      throw new CommandError('This run does not belong to the checkpoint demo.');
    }
    const saved = typeof record.snapshot === 'string' ? JSON.parse(record.snapshot) : record.snapshot;
    if (saved.runId !== id) throw new CommandError('The saved checkpoint is invalid.');
    const checkpoint = checkpointSchema.parse(saved.value?.checkpoint);
    // Project only bounded fields. Native resume validates the complete saved assignment.
    const route = supportRouteSchema.parse(supportRouter.select(saved.value.checkpoint.snapshot));
    return {
      runId: id,
      nativeStatus: z
        .enum([
          'running',
          'success',
          'failed',
          'tripwire',
          'suspended',
          'waiting',
          'pending',
          'canceled',
          'bailed',
          'paused',
          'skipped',
        ])
        .parse(saved.status),
      assignment: { workflowId: checkpoint.workflowId, ...route },
      ...(saved.value.audit ? { audit: auditSchema.parse(saved.value.audit) } : {}),
      ...(saved.result?.stop ? { stop: protectedStopSchema.parse(saved.result.stop) } : {}),
    };
  }
  const isBeta = output =>
    output.assignment.workflowId === supportWorkflowIds.beta &&
    output.assignment.decisions.workflowVariant === 'beta' &&
    output.assignment.decisions.modelVariant === 'beta' &&
    output.assignment.decisions.documentAnalysis &&
    output.assignment.agentId === supportAgentIds.beta;
  let output;
  if (operation === 'start') {
    const run = await workflow.createRun({ runId: prefix + randomUUID(), resourceId: owner });
    await run.start({
      inputData: { message: 'Help me troubleshoot a failed sync.', pauseBeforeResponse: true },
      requestContext: createSupportWorkflowContext(subject),
    });
    output = await inspect(run.runId);
    output.betaReady = output.nativeStatus === 'suspended' && isBeta(output);
    if (!output.betaReady) {
      output.error =
        'Beta checkpoint precondition failed. Configure the Alice flag matrix and a fresh critical permit, then start a new run.';
      process.exitCode = 2;
    }
  } else {
    output = await inspect(runId);
    if (operation === 'resume') {
      if (output.nativeStatus !== 'suspended' || output.audit || !isBeta(output)) {
        throw new CommandError('Resume requires an unused suspended beta checkpoint from this command.');
      }
      const run = await workflow.createRun({ runId, resourceId: owner });
      await run.resume({ resumeData: { proceed: true }, requestContext: createSupportWorkflowContext(subject) });
      output = await inspect(runId);
    }
  }
  console.log(JSON.stringify(output));
} catch (error) {
  console.error(
    JSON.stringify({
      error:
        error instanceof CommandError
          ? error.message
          : 'Checkpoint command failed. Check configuration and stored run validity.',
    }),
  );
  process.exitCode = 1;
} finally {
  const results = await Promise.allSettled([mastra?.shutdown(), provider?.shutdown?.()]);
  results.push(...(await Promise.allSettled([storage?.close()])));
  if (results.some(result => result.status === 'rejected')) {
    console.error(JSON.stringify({ error: 'Checkpoint cleanup failed.' }));
    process.exitCode = 1;
  }
}
