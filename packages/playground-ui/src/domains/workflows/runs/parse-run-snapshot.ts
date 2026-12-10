import type { ListWorkflowRunsResponse } from '@mastra/client-js';
import { z } from 'zod';

const runSnapshotSchema = z.object({
  status: z.enum(['running', 'failed', 'canceled', 'pending', 'waiting', 'paused', 'suspended', 'success']),
  timestamp: z.number().optional(),
});

export type RunSnapshot = z.infer<typeof runSnapshotSchema>;

/** Reads the status and time a listed run carries, whether its snapshot is a summary or the full state. */
export function parseRunSnapshot(
  snapshot: ListWorkflowRunsResponse['runs'][number]['snapshot'],
): RunSnapshot | undefined {
  const result = runSnapshotSchema.safeParse(snapshot);
  return result.success ? result.data : undefined;
}
