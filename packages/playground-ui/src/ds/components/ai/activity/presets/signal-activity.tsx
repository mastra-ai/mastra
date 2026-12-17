import { ToolCallOutput } from '../../tool-call/tool-call-output';
import { messagePreviewShowsAll } from './message-preview';
import { SignalLine } from './signal-line';
import { agentGlyph } from '@/ds/components/AgentIndicator';
import { Txt } from '@/ds/components/Txt';
import { humanize } from '@/lib/string';

export interface SignalActivityProps {
  kind: 'state' | 'reactive' | 'reminder';
  label: string;
  message: string;
  detail?: string;
  mode?: string;
  defaultOpen?: boolean;
  /** The opened line shows the message the way a tool call shows its output, with a copy for it. */
  copyable?: boolean;
}

const signalIcons = {
  state: agentGlyph('context'),
  reactive: agentGlyph('notice'),
  reminder: agentGlyph('notice'),
} as const;

/** A signal by name, its mode beside it. A message short enough to read in the line has no body to open. */
export function SignalActivity({ kind, label, message, detail, mode, defaultOpen, copyable }: SignalActivityProps) {
  const Icon = signalIcons[kind];
  const name = humanize(label);
  const lineHoldsMessage = detail === undefined && messagePreviewShowsAll(message);

  return (
    <SignalLine
      icon={<Icon aria-hidden />}
      label={name}
      notes={mode ? [mode] : undefined}
      detail={lineHoldsMessage ? message || undefined : detail}
      defaultOpen={defaultOpen}
      data-signal-kind={kind}
      aria-label={`Signal: ${name}`}
    >
      {lineHoldsMessage ? undefined : <SignalMessage message={message} copyable={copyable} />}
    </SignalLine>
  );
}

function SignalMessage({ message, copyable }: { message: string; copyable?: boolean }) {
  if (copyable) return <ToolCallOutput text={message.trim()} />;
  return (
    <Txt tone="muted" className="break-words whitespace-pre-wrap">
      {message}
    </Txt>
  );
}
