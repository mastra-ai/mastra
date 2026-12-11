import type { CoreMessage, Message } from '@internal/ai-sdk-v4';
import type * as AIV5 from '@internal/ai-sdk-v5';
import type * as AIV6 from '@internal/ai-v6';
import type * as AIV7 from '@internal/ai-v7';

import type { CreatedAgentSignal } from '../signals';
import type { MastraDBMessage, MastraMessageV1, UIMessageWithMetadata } from './state/types';

// Re-export AI SDK types
export type { CoreMessage as CoreMessageV4, UIMessage as UIMessageV4 } from '@internal/ai-sdk-v4';
export type * as AIV4Type from '@internal/ai-sdk-v4';
export type * as AIV5Type from '@internal/ai-sdk-v5';
export type * as AIV6Type from '@internal/ai-v6';
export type * as AIV7Type from '@internal/ai-v7';

// Re-export all message types from state/types for convenience
export type {
  MastraDBMessage,
  MastraMessageV1,
  MastraMessageContentV2,
  MastraMessagePart,
  MastraCustomPart,
  MastraErrorPart,
  UIMessageV4Part,
  MessageSource,
  MemoryInfo,
  UIMessageWithMetadata,
} from './state/types';

// MessageList input types
export type AIV5ResponseMessage = AIV5.AssistantModelMessage | AIV5.ToolModelMessage;
export type AIV6ResponseMessage = AIV6.AssistantModelMessage | AIV6.ToolModelMessage;

/**
 * v7 UIMessage typed by a newer `ai` than core's vendored copy. `ai` adds part
 * types in patch releases (e.g. `SteeringMessageUIPart` in 7.0.163), and any part
 * missing from the vendored copy made the whole `UIMessage[]` unassignable.
 *
 * The loose `{ type: string }` part is deliberate: core cannot know the shape of
 * a part that did not exist when it was built, and it does not act on such parts
 * at runtime. Object literals are still checked strictly, because excess property
 * checks reject a literal part against `{ type: string }` and leave only
 * `AIV7.UIMessage`.
 *
 * See https://github.com/mastra-ai/mastra/issues/29575
 */
export type AIV7ForwardCompatibleUIMessage = Omit<AIV7.UIMessage, 'parts'> & { parts: Array<{ type: string }> };

/**
 * Plain-text chat messages can have a union-typed role that TypeScript cannot
 * match against the individual variants of the larger MessageInput union.
 * See https://github.com/mastra-ai/mastra/issues/32853
 */
export type SimpleChatMessage = { role: 'system' | 'user' | 'assistant'; content: string };

export type MessageInput =
  | SimpleChatMessage
  | AIV7.UIMessage
  | AIV7ForwardCompatibleUIMessage
  | AIV7.ModelMessage
  | AIV6.UIMessage
  | AIV6.ModelMessage
  | AIV5.UIMessage
  | AIV5.ModelMessage
  | UIMessageWithMetadata
  | Message
  | CoreMessage
  | MastraMessageV1
  | MastraDBMessage;

export type BaseMessageListItem = string | MessageInput;
export type BaseMessageListInput = string | MessageInput | BaseMessageListItem[];
export type MessageListItem = BaseMessageListItem | CreatedAgentSignal;
export type MessageListInput = BaseMessageListInput | CreatedAgentSignal | MessageListItem[];
