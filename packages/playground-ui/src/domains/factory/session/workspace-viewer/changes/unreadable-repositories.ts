import type { WorkspaceChanges } from '@mastra/client-js';

export function unreadableRepositories(changes: WorkspaceChanges): string[] {
  return (changes.repositories ?? []).filter(repository => !repository.available).map(repository => repository.slug);
}
