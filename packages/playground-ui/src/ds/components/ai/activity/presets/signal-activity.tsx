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
  /** The opened row shows the message the way a tool call shows its output, with a copy for it. */
  copyable?: boolean;
}

const signalKinds = {
  state: {
    Icon: agentGlyph('context'),
    body: { variant: 'caption' },
  },
  reactive: {
    Icon: agentGlyph('notice'),
    body: { variant: 'caption' },
  },
  reminder: {
    Icon: agentGlyph('notice'),
    body: { variant: 'meta', font: 'mono' },
  },
} as const;

export function SignalActivity({ kind, label, message, detail, mode, defaultOpen, copyable }: SignalActivityProps) {
  const { Icon, body } = signalKinds[kind];
  const name = humanize(label);
  const lineHoldsMessage = detail === undefined && messagePreviewShowsAll(message);

  return (
    <Activity
      foldable={!lineHoldsMessage}
      defaultOpen={defaultOpen}
      data-signal-kind={kind}
      aria-label={`Signal: ${name}`}
    >
      <ActivityTrigger>
        <ActivityHeader>
          <ActivityIcon className="[&_svg]:size-icon-md">
            <Icon />
          </ActivityIcon>
          <ActivityLabel className="text-subheading">{name}</ActivityLabel>
          {mode && <ActivityLabel className="text-body-sm">{mode}</ActivityLabel>}
          {detail && <ActivityDetail className="text-body-sm">{detail}</ActivityDetail>}
          {lineHoldsMessage && message && (
            <ActivityLabel wrap className="text-body-sm">
              {message}
            </ActivityLabel>
          )}
          <ActivityDisclosure />
        </ActivityHeader>
      </ActivityTrigger>
      {!lineHoldsMessage && (
        <ActivityContent>
          {copyable ? (
            <ToolCallOutput text={message.trim()} />
          ) : (
            <Txt {...body} tone="muted" className="break-words whitespace-pre-wrap">
              {message}
            </Txt>
          )}
        </ActivityContent>
      )}
    </Activity>
  );
}
