/**
 * Whether the block has edits newer than its published version: its latest version is not the
 * published one, or nothing is published yet. With no versions, there is nothing to publish.
 */
export function promptBlockHasDraft(activeVersionId: string | undefined, latestVersionId: string | undefined) {
  if (!latestVersionId) return false;
  return latestVersionId !== activeVersionId;
}
