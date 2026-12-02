import { TracesErrorContent } from '@/domains/traces/components/traces-error-content';

export type ThreadsExplorerListErrorProps = {
  /** The error the host's list request failed with. */
  error: unknown;
};

/** The list failed to load: pass it as `ThreadsExplorer.Body`'s `fallback`. Session and access errors read as such. */
export function ThreadsExplorerListError({ error }: ThreadsExplorerListErrorProps) {
  return <TracesErrorContent error={error} resource="threads" errorTitle="Failed to load threads" />;
}
