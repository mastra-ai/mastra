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

/**
 * A signal by name, its mode beside it. It opens only when it has more to show than its line: a message short enough
 * to read there, or none at all, leaves nothing to open.
 */
export function SignalActivity({ kind, label, message, detail, mode, defaultOpen, copyable }: SignalActivityProps) {
  const Icon = signalIcons[kind];
  const name = humanize(label);
  const hasMessage = message.trim() !== '';
  const lineHoldsMessage = detail === undefined && messagePreviewShowsAll(message);
  const folds = hasMessage && !lineHoldsMessage;

  return (
    <SignalLine
      icon={<Icon aria-hidden />}
      label={name}
      notes={mode ? [mode] : undefined}
      detail={lineHoldsMessage ? (hasMessage ? message : undefined) : detail}
      // A message keeps its paths as written; only an explicit detail reads relative to the working directory.
      verbatimDetail={lineHoldsMessage}
      defaultOpen={defaultOpen}
      data-signal-kind={kind}
      aria-label={`Signal: ${name}`}
    >
      {folds ? <SignalBody detail={detail} message={message} copyable={copyable} /> : undefined}
    </SignalLine>
  );
}

/** The detail the line may cut, read whole, then the message. */
function SignalBody({ detail, message, copyable }: { detail?: string; message: string; copyable?: boolean }) {
  return (
    <>
      {detail && (
        <Txt variant="meta" font="mono" tone="muted" className="break-all">
          {detail}
        </Txt>
      )}
      {copyable ? (
        <ToolCallOutput text={message.trim()} />
      ) : (
        <Txt tone="muted" className="break-words whitespace-pre-wrap">
          {message}
        </Txt>
      )}
    </>
  );
}
