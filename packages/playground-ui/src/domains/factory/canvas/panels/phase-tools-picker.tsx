import { useMemo } from 'react';

import { accessSummary, soleTools, usableTools, withToolAccess } from '../../tools/phase-tool-access';
import type { PhaseToolChanges } from '../../tools/phase-tool-access';
import { catalogGroups } from '../../tools/tool-catalog';
import type { ToolCatalogState } from '../../tools/tool-catalog';
import { ToolCatalogPicker } from '../../tools/tool-catalog-picker';
import type { PanelPhase } from './types';
import { Button } from '@/ds/components/Button';
import { Txt } from '@/ds/components/Txt';

/**
 * The session tools a working phase may call, one switch each. A phase can call a tool when it grants it or when no
 * phase of the board does; a change here rewrites the board's grants to match (see `withToolAccess`).
 */
export function PhaseToolsPicker({
  phase,
  phases,
  catalog,
  disabled,
  onChange,
}: {
  phase: PanelPhase;
  phases: readonly PanelPhase[];
  catalog: ToolCatalogState;
  disabled: boolean;
  onChange: (changes: PhaseToolChanges) => void;
}) {
  const access = useMemo(() => {
    if (catalog.status !== 'success') return undefined;
    const groups = catalogGroups(catalog.tools, {
      granted: phase.tools ?? [],
      connections: catalog.connections,
      partial: Boolean(catalog.problem),
    });
    // Sessions get only the listed tools; a granted one they don't get (not available, not checked) is only taken back.
    const ids = groups
      .flatMap(group => group.tools.filter(tool => !tool.unavailable && !tool.unchecked))
      .map(tool => tool.id);
    return {
      ids,
      groups,
      usable: usableTools(phases, phase.key, ids),
      sole: soleTools(phases, phase.key, ids),
    };
  }, [catalog, phase, phases]);
  return (
    <>
      <Txt variant="body-sm">
        Turn a tool off to keep this phase&apos;s sessions from calling it; the phases that keep it then grant it. A
        tool every phase keeps is granted nowhere.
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
      ) : access ? (
        <>
          {catalog.problem && (
            <Txt variant="meta" tone="muted">
              {catalog.problem}
            </Txt>
          )}
          <div className="border-border rounded-lg border">
            <ToolCatalogPicker
              groups={access.groups}
              selection={{
                selected: access.usable,
                locked: access.sole,
                disabled,
                label: phase.name,
                onChange: usable => onChange(withToolAccess(phases, phase.key, usable, access.ids)),
              }}
              note={tool =>
                access.sole.includes(tool.id)
                  ? 'Only this phase may call it, so it stays on.'
                  : accessSummary(phases, tool.id)
              }
            />
          </div>
        </>
      ) : null}
    </>
  );
}
