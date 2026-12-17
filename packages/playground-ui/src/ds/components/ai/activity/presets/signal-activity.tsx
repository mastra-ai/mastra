import { ToolCallOutput } from '../../tool-call/tool-call-output';
import {
  Activity,
  ActivityContent,
  ActivityDetail,
  ActivityDisclosure,
  ActivityHeader,
  ActivityIcon,
  ActivityLabel,
  ActivityTrigger,
} from '../activity';
import { messagePreviewShowsAll } from './message-preview';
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

/** A signal read like the agent's own lines: their glyph, type and weight, the message as prose. */
export function SignalActivity({ kind, label, message, detail, mode, defaultOpen, copyable }: SignalActivityProps) {
  const Icon = signalIcons[kind];
  const name = humanize(label);
  const hasMessage = message.trim() !== '';
  const lineHoldsMessage = detail === undefined && messagePreviewShowsAll(message);
  // Only a message the line can't hold opens: a signal with nothing more to say stays a plain line.
  const folds = hasMessage && !lineHoldsMessage;

  return (
    <Activity foldable={folds} defaultOpen={defaultOpen} data-signal-kind={kind} aria-label={`Signal: ${name}`}>
      <ActivityTrigger>
        <ActivityHeader>
          <ActivityIcon className="[&_svg]:size-icon-md">
            <Icon />
          </ActivityIcon>
          <ActivityLabel className="text-subheading">{name}</ActivityLabel>
          {mode && <ActivityLabel className="shrink-0 text-body-sm">{mode}</ActivityLabel>}
          {/* With nothing to open, the line is the only place the detail is read, so it wraps rather than cuts. */}
          {detail && (
            <ActivityDetail wrap={!folds} className="text-body-sm">
              {detail}
            </ActivityDetail>
          )}
          {lineHoldsMessage && hasMessage && (
            <ActivityDetail wrap verbatim className="text-body-sm">
              {message}
            </ActivityDetail>
          )}
          <ActivityDisclosure />
        </ActivityHeader>
      </ActivityTrigger>
      {folds && (
        <ActivityContent>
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
        </ActivityContent>
      )}
    </Activity>
  );
}
