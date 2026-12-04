import type { ReactNode } from 'react';
import { memo } from 'react';
import { MessageRowView } from './message-row-view';
import type { MessageRowViewProps } from './message-row-view';
import type { ToolPartFields } from './renderers/tool-part';
import { ToolCallEffects } from '@/domains/chat/tools/tool-call-effects';
import { ToolCard } from '@/domains/chat/tools/tool-card';
import type { ToolCardProps } from '@/domains/chat/tools/tool-card';

export interface MessageRowProps extends Omit<MessageRowViewProps, 'renderToolCard' | 'renderToolEffects'> {
  /** Draws each tool call; defaults to the live `ToolCard` of a chat. */
  renderToolCard?: (props: ToolCardProps) => ReactNode;
}

const renderLiveToolCard = (props: ToolCardProps) => <ToolCard {...props} />;
const renderLiveToolEffects = (call: ToolPartFields) => <ToolCallEffects {...call} />;

/** A chat's message: its tool calls draw the live cards, and do what they do to the page unless `readOnly`. */
export const MessageRow = memo(function MessageRow({ renderToolCard, readOnly, ...props }: MessageRowProps) {
  return (
    <MessageRowView
      {...props}
      readOnly={readOnly}
      renderToolCard={renderToolCard ?? renderLiveToolCard}
      // A call read back has nothing to do to the page: its effects belong to the live chat.
      renderToolEffects={readOnly ? undefined : renderLiveToolEffects}
    />
  );
});
