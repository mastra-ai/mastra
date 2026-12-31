import { setAutoApprove } from './event-mapper.js';
import { createAcpSession } from './runtime.js';
import { runAcpServer } from './server.js';

/** Entry point for Mastra Code's ACP server over stdio. */
export async function acpMain(options?: {
  dangerousAutoApprove?: boolean;
  coAuthor?: { name?: string; email?: string };
}): Promise<void> {
  setAutoApprove(options?.dangerousAutoApprove === true);
  try {
    await runAcpServer(request => createAcpSession(request, { coAuthor: options?.coAuthor }));
  } catch (error) {
    process.stderr.write(`[acp] Fatal error: ${error}\n`);
    process.exit(1);
  }
}
