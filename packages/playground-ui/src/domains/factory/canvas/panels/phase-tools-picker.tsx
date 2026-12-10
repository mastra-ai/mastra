import { MAX_PHASE_TOOLS } from '@internal/factory-contract';
import { useMemo } from 'react';

import {
  accessSummary,
  lockedReason,
  lockedTools,
  toolsCanDiffer,
  usableTools,
  withToolAccess,
} from '../../tools/phase-tool-access';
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
      locked: lockedTools(phases, phase.key, ids),
    };
  }, [catalog, phase, phases]);
  const granted = phase.tools?.length ?? 0;
  if (!toolsCanDiffer(phases) && granted === 0) {
    return (
      <Txt variant="body-sm">
        This board has one working phase, so its sessions call every tool. Add another working phase to give phases
        different tools.
      </Txt>
    );
  }
  return (
    <>
      <Txt variant="body-sm">
        A tool is on when this phase&apos;s sessions can call it. Turning one off grants it to the other working phases
        instead. A tool every working phase can call is granted nowhere. Once a tool is granted, a phase added later and
        a card in a phase that runs no agent don&apos;t get it.
      </Txt>
      {granted > MAX_PHASE_TOOLS && (
        <Txt variant="meta" tone="destructive">
          {`${phase.name} grants ${granted} tools; a phase grants at most ${MAX_PHASE_TOOLS}. Turn some tools on in another phase so fewer need granting.`}
        </Txt>
      )}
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
                locked: access.locked,
                disabled,
                label: phase.name,
                onChange: usable => onChange(withToolAccess(phases, phase.key, usable, access.ids)),
              }}
              note={tool => lockedReason(phases, phase.key, tool.id) ?? accessSummary(phases, tool.id)}
            />
          </div>
        </>
      ) : null}
    </>
  );
}
