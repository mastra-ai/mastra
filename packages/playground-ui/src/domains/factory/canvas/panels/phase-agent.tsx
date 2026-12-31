import { useId } from 'react';
import { PanelRow } from '../panel-parts';
import type { PanelAgent } from './types';
import { Badge } from '@/ds/components/Badge';
import { Select, SelectContent, SelectItem, SelectTrigger } from '@/ds/components/Select';

const DEFAULT_AGENT = '__default__';

/**
 * The agent that works a phase: the default one, or another the phase names among those the project lists.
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
  /** The default agent first. Undefined until they load, when they fail to, and from a server that lists none. */
  agents: readonly PanelAgent[] | undefined;
  disabled: boolean;
  /** Undefined puts the phase back on the default agent. */
  onChange: (agentId: string | undefined) => void;
}) {
  const notFoundId = useId();
  const defaultAgent = agents?.[0];
  const others = agents?.slice(1) ?? [];
  // The agent the phase names; the default one is stored as none.
  const named = agentId === defaultAgent?.id ? undefined : agentId;
  const listed = others.find(agent => agent.id === named);
  // Only a list that came can lack an agent, so none is flagged missing early.
  const missing = named !== undefined && defaultAgent !== undefined && !listed;
  const options = [
    // Without the list the default agent has no name to show yet.
    { value: DEFAULT_AGENT, label: defaultAgent ? agentLabel(defaultAgent) : 'Default agent' },
    ...others.map(agent => ({ value: agent.id, label: agentLabel(agent) })),
    // An agent out of the list stays picked, so the picker shows what the phase points at.
    ...(named !== undefined && !listed ? [{ value: named, label: named }] : []),
  ];
  const picked = named ?? DEFAULT_AGENT;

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
            const next = options.find(option => option.value === value);
            if (!next || next.value === picked) return;
            onChange(next.value === DEFAULT_AGENT ? undefined : next.value);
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
            <span className="min-w-0 flex-1">{options.find(option => option.value === picked)?.label}</span>
          </SelectTrigger>
          <SelectContent align="end">
            {options.map(option => (
              <SelectItem key={option.value} value={option.value}>
                {option.label}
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
