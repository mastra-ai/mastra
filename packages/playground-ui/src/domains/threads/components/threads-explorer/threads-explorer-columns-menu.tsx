import { useThreadsExplorer } from './threads-explorer-context';
import { ColumnsMenu } from '@/domains/traces/components/columns-menu';
import type { ColumnsMenuSupport } from '@/domains/traces/components/columns-menu';

/** The "Columns" picker of the threads list, over the explorer's columns. */
export function ThreadsExplorerColumnsMenu({ support }: { support: ColumnsMenuSupport }) {
  const { columns, onColumnsChange } = useThreadsExplorer();
  return <ColumnsMenu scope="threads" value={columns} onChange={onColumnsChange} support={support} />;
}
