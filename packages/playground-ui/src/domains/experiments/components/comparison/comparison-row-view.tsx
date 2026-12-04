import { useState } from 'react';
import type { MouseEvent } from 'react';
import type { ComparisonRow } from './build-comparison-rows';
import { ComparisonItemPayload } from './comparison-item-payload';
import { sectionStackClass } from './comparison-section';
import { columnLabel } from './constants';
import { useExperimentsComparison } from './experiments-comparison-context';
import { comparisonCell, comparisonGridRow } from './experiments-comparison-grid';
import type { ExperimentsComparisonRowsProps } from './experiments-comparison-rows';
import { focusRingInset } from '@/ds/primitives/transitions';
import { cn } from '@/utils/cn';

export type ExpandableSection = 'input' | 'groundTruth' | 'output';

/** One item of the comparison. Expanding a section expands the same section in every column of the row. */
export function ComparisonRowView({ row, side }: { row: ComparisonRow; side: ExperimentsComparisonRowsProps['side'] }) {
  const { openItem, showTrace } = useExperimentsComparison();
  const [expanded, setExpanded] = useState<Record<ExpandableSection, boolean>>({
    input: false,
    groundTruth: false,
    output: false,
  });
  const expandedProps = (section: ExpandableSection) => ({
    expanded: expanded[section],
    onExpandedChange: (value: boolean) => setExpanded(current => ({ ...current, [section]: value })),
  });
  const onOpen = openItem ? () => openItem(row.itemId) : undefined;

  return (
    <div
      role="row"
      aria-label={row.itemId}
      tabIndex={onOpen ? 0 : undefined}
      onClick={event => {
        if (!onOpen || isFromControl(event) || hasTextSelection()) return;
        onOpen();
      }}
      onKeyDown={event => {
        if (!onOpen || event.target !== event.currentTarget || (event.key !== 'Enter' && event.key !== ' ')) return;
        event.preventDefault();
        onOpen();
      }}
      className={cn(
        comparisonGridRow,
        'border-b',
        onOpen && 'cursor-pointer transition-colors duration-normal ease-out-custom hover:bg-fill-subtle',
        onOpen && focusRingInset,
      )}
    >
      <div role="cell" className={cn(comparisonCell, sectionStackClass)}>
        <ComparisonItemPayload label="Input" value={row.input} {...expandedProps('input')} />
        <ComparisonItemPayload label="Ground truth" value={row.groundTruth} {...expandedProps('groundTruth')} />
      </div>

      {row.sides.map((column, index) => (
        <div key={column.experimentId} role="cell" aria-label={columnLabel(index)} className={comparisonCell}>
          {side(column, {
            outputExpanded: expanded.output,
            onOutputExpandedChange: expandedProps('output').onExpandedChange,
            onShowTrace: showTrace,
          })}
        </div>
      ))}
    </div>
  );
}

/**
 * Rows open on click, but their buttons, links and fields keep their own behaviour. Portaled
 * content (tooltips, popovers) bubbles through React yet sits outside the row in the DOM.
 */
const isFromControl = (event: MouseEvent<HTMLElement>) =>
  !(event.target instanceof Element) ||
  !event.currentTarget.contains(event.target) ||
  event.target.closest(
    'a, button, input, select, textarea, [role="button"], [role="link"], [data-slot="collapsible-box-fade"]',
  ) !== null;

/** Selecting text to copy it shouldn't open the item. */
const hasTextSelection = () => Boolean(window.getSelection()?.toString());
