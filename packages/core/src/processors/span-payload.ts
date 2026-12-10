import { toolPartLabel } from '../observability/span-previews';
import type { ProcessorMessageSummary } from '../observability/types/tracing';

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }

  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function readString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

type ProcessorToolSummary = {
  id: string;
  name: string;
  description?: string;
};

type ActiveToolSummary = {
  id: string;
  name: string;
};

function summarizeProcessorToolEntry(key: string, value: unknown): ProcessorToolSummary {
  if (!isPlainObject(value)) {
    return {
      id: key,
      name: key,
    };
  }

  const id = readString(value.id) ?? key;
  const name = readString(value.name) ?? id;
  const description = readString(value.description);

  return {
    id,
    name,
    ...(description !== undefined ? { description } : {}),
  };
}

export function summarizeProcessorModelForSpan(value: unknown):
  | {
      modelId?: string;
      provider?: string;
      specificationVersion?: string;
    }
  | undefined {
  if (!isPlainObject(value)) {
    return undefined;
  }

  const modelId = readString(value.modelId) ?? readString(value.id);
  const provider = readString(value.provider);
  const specificationVersion = readString(value.specificationVersion);

  if (modelId === undefined && provider === undefined && specificationVersion === undefined) {
    return undefined;
  }

  return {
    ...(modelId !== undefined ? { modelId } : {}),
    ...(provider !== undefined ? { provider } : {}),
    ...(specificationVersion !== undefined ? { specificationVersion } : {}),
  };
}

export function summarizeProcessorToolsForSpan(tools: unknown): ProcessorToolSummary[] | undefined {
  if (!isPlainObject(tools)) {
    return undefined;
  }

  return Object.entries(tools).map(([key, value]) => summarizeProcessorToolEntry(key, value));
}

function summarizeProcessorToolRegistry(
  tools: unknown,
): Array<{ registryKey: string; summary: ProcessorToolSummary }> | undefined {
  if (!isPlainObject(tools)) {
    return undefined;
  }

  const summaries = summarizeProcessorToolsForSpan(tools);
  if (!summaries) {
    return undefined;
  }

  return Object.keys(tools).map((registryKey, index) => ({
    registryKey,
    summary: summaries[index]!,
  }));
}

function resolveToolInRegistry(
  toolRegistry: Array<{ registryKey: string; summary: ProcessorToolSummary }>,
  toolKey: string,
) {
  return toolRegistry.find(
    candidate =>
      candidate.summary.id === toolKey || candidate.summary.name === toolKey || candidate.registryKey === toolKey,
  );
}

export function summarizeActiveToolsForSpan(activeTools: unknown, tools?: unknown): ActiveToolSummary[] | undefined {
  if (!Array.isArray(activeTools)) {
    return undefined;
  }

  const toolRegistry = summarizeProcessorToolRegistry(tools) ?? [];
  const summaries = activeTools
    .map(tool => {
      const toolKey = readString(tool);
      if (toolKey === undefined) {
        return undefined;
      }

      const match = resolveToolInRegistry(toolRegistry, toolKey);
      return {
        id: match?.summary.id ?? toolKey,
        name: match?.summary.name ?? toolKey,
      };
    })
    .filter((tool): tool is ActiveToolSummary => tool !== undefined);

  return summaries;
}

export function summarizeToolChoiceForSpan(
  toolChoice: unknown,
  tools?: unknown,
):
  | {
      type: string;
      tool?: ActiveToolSummary;
    }
  | undefined {
  if (typeof toolChoice === 'string') {
    return { type: toolChoice };
  }

  if (!isPlainObject(toolChoice)) {
    return undefined;
  }

  const type = readString(toolChoice.type);
  if (type === undefined) {
    return undefined;
  }

  if (type !== 'tool') {
    return { type };
  }

  const toolKey = readString(toolChoice.toolName) ?? readString(toolChoice.toolId);
  if (toolKey === undefined) {
    return { type };
  }

  const toolRegistry = summarizeProcessorToolRegistry(tools) ?? [];
  const match = resolveToolInRegistry(toolRegistry, toolKey);
  const fallbackToolId = readString(toolChoice.toolId) ?? toolKey;
  const fallbackToolName = readString(toolChoice.toolName) ?? toolKey;

  return {
    type,
    tool: match
      ? {
          id: match.summary.id,
          name: match.summary.name,
        }
      : {
          id: fallbackToolId,
          name: fallbackToolName,
        },
  };
}

/**
 * Longest latest-message preview kept on a processor span. Previews shown in a
 * trace are shorter still; this leaves room for a formatter to cut its own way.
 */
export const PROCESSOR_MESSAGE_PREVIEW_MAX_LENGTH = 200;

/** Most distinct roles a processor span lists before it just reports the count. */
const PROCESSOR_MESSAGE_ROLE_LIMIT = 8;

function readBoundedText(value: unknown, maxLength: number): string | undefined {
  const text = readString(value)?.trim();
  if (!text) {
    return undefined;
  }
  return text.length <= maxLength ? text : `${text.slice(0, maxLength)}…`;
}

/** Text preview of a content array: text parts in order, with non-text parts named. */
function contentPreview(parts: unknown, maxLength: number): string | undefined {
  if (typeof parts === 'string') {
    return readBoundedText(parts, maxLength);
  }
  if (!Array.isArray(parts)) {
    return undefined;
  }

  const pieces: string[] = [];
  let length = 0;
  for (const part of parts) {
    let piece: string | undefined;
    if (typeof part === 'string') {
      piece = part;
    } else if (isPlainObject(part)) {
      const type = readString(part.type);
      const toolLabel = toolPartLabel(part);
      if (type === 'text' || type === 'reasoning') {
        piece = readString(part.text) ?? readString(part.reasoning);
      } else if (toolLabel) {
        piece = toolLabel;
      } else if (type === 'image' || type === 'image_url' || type === 'input_image') {
        piece = '[image]';
      } else if (type === 'audio' || type === 'input_audio') {
        piece = '[audio]';
      } else if (type === 'file' || type === 'resource' || type === 'resource_link') {
        piece = `[${type}]`;
      }
    }
    if (!piece?.trim()) {
      continue;
    }
    pieces.push(piece.trim());
    length += piece.length + 1;
    if (length > maxLength) {
      break;
    }
  }

  return pieces.length > 0 ? readBoundedText(pieces.join(' '), maxLength) : undefined;
}

/** Preview of one recorded message or agent signal. */
function messagePreview(message: unknown, maxLength: number): string | undefined {
  if (typeof message === 'string') {
    return readBoundedText(message, maxLength);
  }
  if (!isPlainObject(message)) {
    return undefined;
  }

  // `MastraDBMessage.content` is an object with `parts`; provider-format and older
  // shapes carry the parts array or a plain string directly. Agent signals carry `contents`.
  const content = message.content;
  if (isPlainObject(content)) {
    return contentPreview(content.parts ?? content.content, maxLength) ?? readBoundedText(content.text, maxLength);
  }
  return (
    contentPreview(content, maxLength) ??
    contentPreview(message.contents, maxLength) ??
    readBoundedText(message.text, maxLength) ??
    readBoundedText(message.message, maxLength)
  );
}

/** Newest accepted entry's preview. Walks from the end so a long list costs one pass at most. */
function lastPreview(list: unknown[] | undefined, accept: (message: unknown) => boolean): string | undefined {
  for (let index = (list?.length ?? 0) - 1; index >= 0; index--) {
    const message = list![index];
    if (!accept(message)) {
      continue;
    }
    const preview = messagePreview(message, PROCESSOR_MESSAGE_PREVIEW_MAX_LENGTH);
    if (preview !== undefined) {
      return preview;
    }
  }
  return undefined;
}

function isSystemRole(message: unknown): boolean {
  const role = isPlainObject(message) ? readString(message.role) : undefined;
  return role === 'system' || role === 'developer';
}

/**
 * Summarize the message list a processor span saw, instead of recording it.
 * Returns `undefined` when neither argument is a list, so callers can leave the
 * key off entirely.
 *
 * The summary is bounded regardless of conversation size: a role list capped at
 * a handful of entries and one shortened preview per side. That keeps a
 * processor span's payload roughly constant instead of proportional to the
 * conversation, and keeps span processing (deep-clean, redaction) off the
 * full history on every processor hook.
 */
export function summarizeProcessorMessagesForSpan(
  messages: unknown,
  systemMessages?: unknown,
): ProcessorMessageSummary | undefined {
  const messageList = Array.isArray(messages) ? messages : undefined;
  const systemList = Array.isArray(systemMessages) ? systemMessages : undefined;
  if (!messageList && !systemList) {
    return undefined;
  }

  const roles: string[] = [];
  for (const message of messageList ?? []) {
    const role = isPlainObject(message) ? readString(message.role)?.trim() : undefined;
    if (role && !roles.includes(role)) {
      roles.push(role);
      if (roles.length === PROCESSOR_MESSAGE_ROLE_LIMIT) {
        break;
      }
    }
  }

  const latest = lastPreview(messageList, message => !isSystemRole(message));
  const latestSystem = lastPreview(systemList, () => true);

  return {
    count: messageList?.length ?? 0,
    roles,
    ...(latest !== undefined ? { latest } : {}),
    ...(systemList ? { systemCount: systemList.length } : {}),
    ...(latestSystem !== undefined ? { latestSystem } : {}),
  };
}

export function summarizeProcessorResultForSpan(value: unknown): Record<string, unknown> | undefined {
  if (!isPlainObject(value)) {
    return undefined;
  }

  const projected: Record<string, unknown> = {};
  for (const key of [
    'text',
    'object',
    'finishReason',
    'toolCalls',
    'toolResults',
    'warnings',
    'files',
    'sources',
    'reasoning',
    'reasoningText',
    'tripwire',
  ] as const) {
    if (value[key] !== undefined) {
      projected[key] = value[key];
    }
  }

  if (Array.isArray(value.steps)) {
    projected.stepCount = value.steps.length;
  }

  return Object.keys(projected).length > 0 ? projected : undefined;
}

function copyMessagePart(part: unknown): unknown {
  if (!isPlainObject(part)) return part;
  return isPlainObject(part.providerOptions) ? { ...part, providerOptions: { ...part.providerOptions } } : { ...part };
}

/**
 * Copies a system message list as it is now, so a span can record the prompt a processor received.
 * Each message and its content parts are copied too: a hook that edits a message in place
 * (`systemMessages[0].content = '...'`) would otherwise rewrite the recorded "before" list.
 */
export function snapshotProcessorSystemMessages<T>(messages: readonly T[]): T[] {
  return messages.map(message => {
    if (!isPlainObject(message)) return message;
    const content = message.content;
    return {
      ...message,
      content: Array.isArray(content) ? content.map(copyMessagePart) : content,
    } as T;
  });
}
