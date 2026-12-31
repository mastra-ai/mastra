import type { ReactNode } from 'react';
import { columnLabel } from './constants';
import { useExperimentsComparison } from './experiments-comparison-context';
import { comparisonCell, comparisonGridRow } from './experiments-comparison-grid';
import { cn } from '@/utils/cn';

export function ExperimentsComparisonSummaryRow({
  children,
}: {
  children: (experimentId: string, index: number) => ReactNode;
}) {
  const { experimentIds } = useExperimentsComparison();
  return (
    <div role="row" aria-label="Summary" className={cn(comparisonGridRow, 'border-b')}>
      <div role="cell" aria-label="Items" className={comparisonCell} />
      {experimentIds.map((experimentId, index) => (
        <div key={experimentId} role="cell" aria-label={columnLabel(index)} className={comparisonCell}>
          {children(experimentId, index)}
        </div>
      ))}
    </div>
  );
}
