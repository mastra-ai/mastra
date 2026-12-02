import { TracesErrorContent } from '@/domains/traces/components/traces-error-content';

export type ThreadsExplorerListErrorProps = {
  /** The failed thread query's error. */
  error: unknown;
};

/** The list failed to load: pass it as `ThreadsExplorer.Body`'s `fallback`. */
export function ThreadsExplorerListError({ error }: ThreadsExplorerListErrorProps) {
  return <TracesErrorContent error={error} resource="threads" errorTitle="Failed to load threads" />;
}
