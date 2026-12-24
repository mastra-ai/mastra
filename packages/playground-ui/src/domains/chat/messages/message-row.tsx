import { memo } from 'react';
import { MessageRowView } from './message-row-view';
import type { MessageRowViewProps } from './message-row-view';
import type { ToolPartFields } from './renderers/tool-part';
import { ToolCallEffects } from '@/domains/chat/tools/tool-call-effects';
import { ToolCard } from '@/domains/chat/tools/tool-card';
import type { ToolCardProps } from '@/domains/chat/tools/tool-card';

export type MessageRowProps = Omit<MessageRowViewProps, 'renderToolCard' | 'renderToolEffects' | 'readOnly'>;

const renderLiveToolCard = (props: ToolCardProps) => <ToolCard {...props} />;
const renderLiveToolEffects = (call: ToolPartFields) => <ToolCallEffects {...call} />;

/**
 * A chat's message: its tool calls draw the live cards and do what they do to the page. A record read back
 * elsewhere (a trace) draws `MessageRowView` with `readOnly` and its own `renderToolCard`.
 */
export const MessageRow = memo(function MessageRow(props: MessageRowProps) {
  return <MessageRowView {...props} renderToolCard={renderLiveToolCard} renderToolEffects={renderLiveToolEffects} />;
});
