import { PanelRow } from '../panel-parts';
import type { PanelPhaseTool } from './types';
import { Switch } from '@/ds/components/Switch';
import { Txt } from '@/ds/components/Txt';

/**
 * The restricted tools a working phase grants. Once any phase of the board grants a tool, sessions may call it
 * only for cards in a phase that grants it; a board that grants it nowhere leaves it to every phase.
 */
export function PhaseToolsPicker({
  phaseName,
  tools,
  granted,
  disabled,
  onChange,
}: {
  phaseName: string;
  /** The tools a phase can grant. */
  tools: readonly PanelPhaseTool[];
  granted: readonly string[];
  disabled: boolean;
  onChange: (tools: string[]) => void;
}) {
  return (
    <>
      <Txt variant="body-sm">
        Once a phase grants a tool, sessions can only call it for cards in a phase that grants it. Grant it nowhere to
        leave it to every phase.
      </Txt>
      {tools.map(tool => (
        <PanelRow key={tool.id} label={tool.label}>
          <Switch
            aria-label={`${phaseName}: ${tool.label.toLowerCase()}`}
            checked={granted.includes(tool.id)}
            disabled={disabled}
            onCheckedChange={checked =>
              onChange(checked ? [...granted, tool.id] : granted.filter(name => name !== tool.id))
            }
          />
        </PanelRow>
      ))}
    </>
  );
}
