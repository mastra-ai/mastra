import { useTracesListContext } from './traces-list-context';
import { TracesDataList } from '@/ds/components/DataList';

export type TracesListEmptyProps = {
  /** What to say, e.g. `No traces found yet`, or `No traces found for applied filters` when filters narrow it. */
  message: string;
};

/** Says the list is empty, while it has no rows; renders nothing once it has some. */
export function TracesListEmpty({ message }: TracesListEmptyProps) {
  const { rows } = useTracesListContext();
  if (rows.length > 0) return null;
  return <TracesDataList.NoMatch message={message} />;
}
