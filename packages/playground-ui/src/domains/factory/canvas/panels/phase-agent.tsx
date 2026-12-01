import { useId } from 'react';
import { PanelRow } from '../panel-parts';
import type { PanelAgent } from './types';
import { Badge } from '@/ds/components/Badge';
import { Select, SelectContent, SelectItem, SelectTrigger } from '@/ds/components/Select';

/**
 * The agent that works a phase, picked among the ones the project lists. Nothing shows while there is nothing to
 * pick: one agent listed, or none yet.
 */
export function PhaseAgent({
  phaseName,
  agentId,
  agents,
  disabled,
  onChange,
}: {
  phaseName: string;
  /** Unset on the default agent. */
  agentId: string | undefined;
  /** The default agent first; undefined until they load, and from a server that lists none. */
  agents: readonly PanelAgent[] | undefined;
  disabled: boolean;
  /** Undefined puts the phase back on the default agent. */
  onChange: (agentId: string | undefined) => void;
}) {
  const notFoundId = useId();
  const defaultAgent = agents?.[0];
  if (!agents || !defaultAgent) return null;
  const picked = agentId ?? defaultAgent.id;
  const missing = !agents.some(agent => agent.id === picked);
  // The save refuses a phase on an agent the project dropped, so that phase keeps its picker with one agent left.
  if (agents.length < 2 && !missing) return null;
  // A missing agent stays picked, so the picker shows what the phase points at.
  const options = missing ? [...agents, { id: picked }] : agents;
  const pickedAgent = options.find(agent => agent.id === picked);

  return (
    <PanelRow label="Agent">
      {/* Takes the row's free width, so a long name truncates and the label keeps its own. */}
      <div className="flex min-w-0 flex-1 items-center justify-end gap-1">
        {missing && (
          <Badge id={notFoundId} variant="destructive" size="sm">
            Not found
          </Badge>
        )}
        <Select
          value={picked}
          disabled={disabled}
          onValueChange={value => {
            // The select repeats its value as its items change under it: only a different pick is a change.
            const next = options.find(agent => agent.id === value);
            if (!next || next.id === picked) return;
            onChange(next.id === defaultAgent.id ? undefined : next.id);
          }}
        >
          <SelectTrigger
            size="sm"
            variant="ghost"
            aria-label={`${phaseName} agent`}
            aria-describedby={missing ? notFoundId : undefined}
            className="w-auto min-w-0"
          >
            {/* Takes the trigger's shrinking, so the chevron keeps its size. */}
            <span className="min-w-0 flex-1">{pickedAgent ? agentLabel(pickedAgent) : picked}</span>
          </SelectTrigger>
          <SelectContent align="end">
            {options.map(agent => (
              <SelectItem key={agent.id} value={agent.id}>
                {agentLabel(agent)}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
    </PanelRow>
  );
}

function agentLabel(agent: PanelAgent): string {
  return agent.name || agent.id;
}
