import { useState } from 'react';
import { Muted } from './phase-walkthrough';
import { Switch } from '@/ds/components/Switch';
import { Txt } from '@/ds/components/Txt';

/**
 * How a phase starts. Read-only it states it (`starts`); with `onChange` it is a "Start automatically" switch,
 * named by what turning it on does (`toggle`) rather than by the current state. The switch holds while the
 * change saves, and says so when it did not.
 */
export function StartsToggle({
  label,
  starts,
  toggle = 'Start automatically',
  autoStart,
  onChange,
}: {
  label: string;
  starts: string;
  toggle?: string;
  autoStart: boolean;
  /** Saves the change; a rejection shows the switch's failure until the next change. */
  onChange?: (on: boolean) => Promise<unknown>;
}) {
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);
  if (!onChange) return <Muted>{starts}</Muted>;
  const change = (on: boolean) => {
    setSaving(true);
    setFailed(false);
    onChange(on).then(
      () => setSaving(false),
      () => {
        setSaving(false);
        setFailed(true);
      },
    );
  };
  return (
    <label className="flex cursor-pointer items-center gap-3">
      <span className="min-w-0 flex-1">
        {failed ? (
          <Txt as="span" variant="caption" className="text-destructive-foreground">
            Didn’t save, try again
          </Txt>
        ) : (
          <Muted>{toggle}</Muted>
        )}
      </span>
      <Switch
        aria-label={`${label}: start automatically`}
        checked={autoStart}
        disabled={saving}
        onCheckedChange={change}
      />
    </label>
  );
}
