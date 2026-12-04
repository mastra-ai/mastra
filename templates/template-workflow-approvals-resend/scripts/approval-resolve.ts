import { createApprovalRuntime } from '../src/mastra/bootstrap.ts';
import { approvalRuntimeOptions } from '../src/mastra/runtime.ts';

const [id, action, ...extra] = process.argv.slice(2);
if (
  !id ||
  !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(id) ||
  (action !== 'approve' && action !== 'cancel') ||
  extra.length > 0
) {
  console.error('Usage: npm run approval:resolve -- <approval-id> <approve|cancel>');
  process.exitCode = 1;
} else {
  let runtime: ReturnType<typeof createApprovalRuntime> | undefined;
  try {
    runtime = createApprovalRuntime({
      ...approvalRuntimeOptions(),
      logger: false,
      log: event => console.log(JSON.stringify(event)),
    });
    // Importing the runtime never starts a worker. The command only records durable work.
    const result = await runtime.getApprovals().service.intervene(id, action);
    console.log(JSON.stringify({ approvalId: id, ...result }));
    if (result.status !== 'recorded') process.exitCode = 1;
  } catch {
    console.error(
      'Approval intervention unavailable. Check local configuration, database access and the stored checkpoint.',
    );
    process.exitCode = 1;
  } finally {
    if (runtime) {
      try {
        try {
          await runtime.mastra.shutdown();
        } finally {
          await runtime.storage.close();
        }
      } catch {
        console.error('Unable to close the local approval storage cleanly.');
        process.exitCode = 1;
      }
    }
  }
}
