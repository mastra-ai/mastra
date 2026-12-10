import { useMemo } from 'react';

import { catalogGroups } from '../../tools/tool-catalog';
import type { ToolCatalogState } from '../../tools/tool-catalog';
import { ToolCatalogPicker } from '../../tools/tool-catalog-picker';
import { Button } from '@/ds/components/Button';
import { Txt } from '@/ds/components/Txt';

/**
 * The session tools a working phase grants. Once any phase of the board grants a tool, sessions may call it only for
 * cards in a phase that grants it; a board that grants it nowhere leaves it to every phase.
 */
export function PhaseToolsPicker({
  phaseName,
  catalog,
  granted,
  disabled,
  onChange,
}: {
  phaseName: string;
  catalog: ToolCatalogState;
  granted: readonly string[];
  disabled: boolean;
  onChange: (tools: string[]) => void;
}) {
  const groups = useMemo(
    () =>
      catalog.status === 'success'
        ? catalogGroups(catalog.tools, {
            granted,
            connections: catalog.connections,
            partial: Boolean(catalog.problem),
          })
        : [],
    [catalog, granted],
  );
  return (
    <>
      <Txt variant="body-sm">
        Once a phase grants a tool, sessions can only call it for cards in a phase that grants it. Grant it nowhere to
        leave it to every phase.
      </Txt>
      {catalog.status === 'pending' ? (
        <Txt variant="meta" tone="muted">
          Loading tools…
        </Txt>
      ) : catalog.status === 'error' ? (
        <div className="flex items-center gap-2">
          <Txt variant="meta" tone="destructive">
            Couldn&apos;t load the tools.
          </Txt>
          <Button size="sm" onClick={catalog.onRetry}>
            Retry
          </Button>
        </div>
      ) : (
        <>
          {catalog.problem && (
            <Txt variant="meta" tone="muted">
              {catalog.problem}
            </Txt>
          )}
          <div className="border-border rounded-lg border">
            <ToolCatalogPicker
              groups={groups}
              selection={{ selected: granted, onChange, disabled, label: phaseName }}
            />
          </div>
        </>
      )}
    </>
  );
}
