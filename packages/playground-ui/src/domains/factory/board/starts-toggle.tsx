import { Muted } from './phase-walkthrough';
import { Switch } from '@/ds/components/Switch';
import { Txt } from '@/ds/components/Txt';

/**
 * How a phase starts. Read-only it states it (`starts`); with `onChange` it is a "Start automatically" switch,
 * named by what turning it on does (`toggle`) rather than by the current state.
 */
export function StartsToggle({
  label,
  starts,
  toggle = 'Start automatically',
  autoStart,
  onChange,
  pending = false,
  failed = false,
}: {
  label: string;
  starts: string;
  toggle?: string;
  autoStart: boolean;
  onChange?: (on: boolean) => void;
  pending?: boolean;
  failed?: boolean;
}) {
  if (!onChange) return <Muted>{starts}</Muted>;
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
        disabled={pending}
        onCheckedChange={onChange}
      />
    </label>
  );
}
