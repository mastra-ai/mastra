/** @license Mastra Enterprise License - see ee/LICENSE */
/** A workload acts for no one else, so it can never pick up a user's or an agent's grants. */
export function assertPrincipal({
  userId,
  agentId,
  workloadId,
}: {
  userId?: string;
  agentId?: string;
  workloadId?: string;
}) {
  if (workloadId === undefined) return;
  if (!workloadId || typeof workloadId !== 'string') throw new TypeError('Vault workloadId must be a non-empty string');
  if (userId !== undefined || agentId !== undefined)
    throw new TypeError('A Vault workload cannot act as a user or agent');
}
