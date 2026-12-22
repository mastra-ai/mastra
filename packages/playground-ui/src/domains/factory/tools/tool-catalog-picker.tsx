import type { ReactNode } from 'react';

import { groupSelection, toggleGroup } from './tool-catalog';
import type { CatalogPickerGroup, CatalogPickerTool } from './tool-catalog';
import { Badge } from '@/ds/components/Badge';
import { Checkbox } from '@/ds/components/Checkbox';
import { ClampedText } from '@/ds/components/ClampedText';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/ds/components/Collapsible';
import { DisclosureChevron } from '@/ds/components/DisclosureChevron';
import { Switch } from '@/ds/components/Switch';
import { Txt } from '@/ds/components/Txt';

/** Picking tools: the ids picked, and what a change picks. */
export interface ToolCatalogSelection {
  selected: readonly string[];
  onChange: (selected: string[]) => void;
  disabled?: boolean;
  /** Tools whose switch can't change, such as one only this phase may call. */
  locked?: readonly string[];
  /** Names the switches and group checkboxes for assistive tech, such as the phase they grant to. */
  label: string;
}

/**
 * The tool catalog in collapsible groups, each with an "N of M" count. With a selection, a group checkbox picks or
 * clears the whole group and each tool has a switch; without one, it lists the tools with `note` beside each.
 */
export function ToolCatalogPicker({
  groups,
  selection,
  note,
}: {
  groups: readonly CatalogPickerGroup[];
  selection?: ToolCatalogSelection;
  /** Shown under a tool's description, such as the phases that grant it. */
  note?: (tool: CatalogPickerTool) => ReactNode;
}) {
  return (
    <div className="flex flex-col divide-y divide-border">
      {groups.map(group => (
        <ToolGroup key={group.key} group={group} selection={selection} note={note} />
      ))}
    </div>
  );
}

function ToolGroup({
  group,
  selection,
  note,
}: {
  group: CatalogPickerGroup;
  selection?: ToolCatalogSelection;
  note?: (tool: CatalogPickerTool) => ReactNode;
}) {
  const total = group.tools.length;
  const picked = selection ? groupSelection(group, selection.selected) : undefined;
  const count = picked ? `${picked.count} of ${total}` : total === 1 ? '1 tool' : `${total} tools`;
  // The checkbox turns the group's changeable tools on or off; a locked tool keeps its state.
  const changeable = selection?.locked
    ? { ...group, tools: group.tools.filter(tool => !selection.locked?.includes(tool.id)) }
    : group;
  const checkbox = selection ? groupSelection(changeable, selection.selected) : undefined;
  return (
    // A group with a picked tool starts open, so what a phase grants shows without a click.
    <Collapsible defaultOpen={(picked?.count ?? 0) > 0}>
      <div className="group/disclosure flex items-center gap-2 px-3 py-2">
        {selection && checkbox && (
          <Checkbox
            aria-label={`${selection.label}: all ${group.label.toLowerCase()} tools`}
            checked={checkbox.checked}
            disabled={selection.disabled || changeable.tools.length === 0}
            onCheckedChange={() => selection.onChange(toggleGroup(changeable, selection.selected))}
          />
        )}
        <CollapsibleTrigger
          variant="body-sm"
          tone="ink"
          aria-label={`${group.label}: ${count}`}
          className="min-w-0 flex-1"
        >
          <Txt as="span" variant="body-sm" tone="ink" truncate>
            {group.label}
          </Txt>
          <Txt as="span" variant="meta" tone="muted" numeric>
            {count}
          </Txt>
          <DisclosureChevron tone="muted" className="ml-auto size-icon-sm" />
        </CollapsibleTrigger>
      </div>
      <CollapsibleContent gap="list">
        <ul className="flex flex-col gap-3 px-3 pb-3">
          {group.tools.map(tool => (
            <li key={tool.id} className="flex items-start gap-3">
              <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                <div className="flex min-w-0 flex-wrap items-center gap-2">
                  <Txt as="span" variant="body-sm" tone="ink" wrap="anywhere" className="min-w-0">
                    {tool.label}
                  </Txt>
                  {tool.unavailable && (
                    <Badge size="xs" variant="warning" emphasis="subtle">
                      Not available
                    </Badge>
                  )}
                </div>
                {tool.label !== tool.id && (
                  <Txt as="span" font="mono" variant="meta" tone="muted" wrap="anywhere">
                    {tool.id}
                  </Txt>
                )}
                {tool.description && (
                  <ClampedText variant="meta" tone="muted" lines={2}>
                    {tool.description}
                  </ClampedText>
                )}
                {tool.unavailable && (
                  <Txt as="span" variant="meta" tone="muted">
                    No session gets this tool now. Turn it off to stop granting it.
                  </Txt>
                )}
                {tool.unchecked && (
                  <Txt as="span" variant="meta" tone="muted">
                    Couldn&apos;t check this tool while some tools failed to load. The grant stays.
                  </Txt>
                )}
                {note && (
                  <Txt as="span" variant="meta" tone="muted">
                    {note(tool)}
                  </Txt>
                )}
              </div>
              {selection && (
                <Switch
                  aria-label={`${selection.label}: ${tool.label.toLowerCase()}`}
                  checked={selection.selected.includes(tool.id)}
                  disabled={selection.disabled || selection.locked?.includes(tool.id)}
                  onCheckedChange={checked =>
                    selection.onChange(
                      checked ? [...selection.selected, tool.id] : selection.selected.filter(id => id !== tool.id),
                    )
                  }
                />
              )}
            </li>
          ))}
        </ul>
      </CollapsibleContent>
    </Collapsible>
  );
}
