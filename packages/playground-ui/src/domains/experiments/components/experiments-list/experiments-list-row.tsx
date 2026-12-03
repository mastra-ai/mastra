import type { DatasetExperiment } from '@mastra/client-js';
import type { MouseEvent, ReactNode, SyntheticEvent } from 'react';
import { useRef } from 'react';
import type { ExperimentsListRowProps } from './experiments-list-context';
import { DataList } from '@/ds/components/DataList';
import { useLinkComponent } from '@/lib/framework';

/**
 * The wrapper owns focus, roving and activation so the whole row activates; the link or button and the
 * delete button stop propagation to avoid a double activation.
 */
export function ExperimentsListRow({
  experiment,
  rowProps,
  onSelect,
  featured,
  leadingCell,
  actions,
  children,
}: {
  experiment: DatasetExperiment;
  rowProps: ExperimentsListRowProps;
  onSelect?: () => void;
  featured: boolean;
  /** Rendered in the first column (the selection checkbox); shifts the row content one column right. */
  leadingCell?: ReactNode;
  actions?: ReactNode;
  children: ReactNode;
}) {
  const colStart = leadingCell ? 2 : undefined;
  const { paths, Link } = useLinkComponent();
  const linkRef = useRef<HTMLAnchorElement>(null);

  return (
    <DataList.RowWrapper {...rowProps} onSelectRow={onSelect ?? (() => linkRef.current?.click())}>
      {leadingCell}
      {onSelect ? (
        <DataList.RowButton
          colStart={colStart}
          colEnd={-2}
          featured={featured}
          tabIndex={-1}
          onClick={(event: MouseEvent) => {
            event.stopPropagation();
            onSelect();
          }}
        >
          {children}
        </DataList.RowButton>
      ) : (
        <DataList.RowLink
          ref={linkRef}
          colStart={colStart}
          colEnd={-2}
          featured={featured}
          to={paths.experimentLink(experiment.id)}
          LinkComponent={Link}
          tabIndex={-1}
          onClick={stopPropagation}
        >
          {children}
        </DataList.RowLink>
      )}
      <DataList.ActionsCell className="pl-2">{actions}</DataList.ActionsCell>
    </DataList.RowWrapper>
  );
}

const stopPropagation = (event: SyntheticEvent) => event.stopPropagation();
