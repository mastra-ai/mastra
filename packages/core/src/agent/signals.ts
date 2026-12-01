import type { FilePart, TextPart, UserModelMessage } from '@internal/ai-sdk-v5';

import { convertDataContentToBase64String } from './message-list/prompt/data-content';
import type { MastraDBMessage, MastraMessagePart, MastraProviderMetadata } from './message-list/state/types';

export type AgentSignalCategory = 'user' | 'state' | 'reactive' | 'notification';

export type AgentLegacySignalType = 'user-message' | 'system-reminder';
export type AgentSignalType = AgentSignalCategory | AgentLegacySignalType;

export type AgentSignalTagName = string;

export type SignalPart = TextPart | SignalFilePart;
type SignalFilePart = {
  type: 'file';
  data: string;
  mediaType: string;
  filename?: string;
  providerOptions?: MastraProviderMetadata;
};

export type AgentSignalContents = string | Array<TextPart | FilePart>;
export type AgentSignalAttributes = Record<string, string | number | boolean | null | undefined>;
export type MessageAuthor = { id: string; name?: string; avatarUrl?: string };
export type AgentStateSignalMode = 'snapshot' | 'delta';

export type AgentStateSignalInput = {
  id: string;
  cacheKey: string;
  contents: AgentSignalContents;
  mode?: AgentStateSignalMode;
  value?: unknown;
  delta?: unknown;
  attributes?: AgentSignalAttributes;
  metadata?: Record<string, unknown>;
  providerOptions?: MastraProviderMetadata;
  tagName?: AgentSignalTagName;
};

export type AgentMessageInput =
  | AgentSignalContents
  | {
      contents: AgentSignalContents;
      attributes?: AgentSignalAttributes;
      metadata?: Record<string, unknown>;
      author?: MessageAuthor;
      providerOptions?: MastraProviderMetadata;
    };

type AgentSignalInputBase = {
  id?: string;
  createdAt?: Date | string;
  acceptedAt?: Date | string;
  tagName?: AgentSignalTagName;
  contents: AgentSignalContents;
  attributes?: AgentSignalAttributes;
  metadata?: Record<string, unknown>;
  author?: MessageAuthor;
  /**
   * Provider options attached to the resulting prompt turn. Surfaces as `providerOptions` on the
   * `UserModelMessage` sent to the model and as `content.providerMetadata` on the persisted DB
   * message (also visible to UI consumers via `useChat` message metadata).
   */
  providerOptions?: MastraProviderMetadata;
};

export type AgentSignalInput =
  | (AgentSignalInputBase & {
      type: 'state';
      /**
       * State signals cannot be transient: they maintain cross-turn tracking
       * (version/cacheKey/activeCopies) that is rebuilt from persisted history, so a
       * delivery-only state signal would silently break dedupe.
       */
      transient?: never;
    })
  | (AgentSignalInputBase & {
      type: Exclude<AgentSignalType, 'state'>;
      /**
       * Whether this signal is transient. Defaults to `false`.
       *
       * A transient signal is delivered to the model for the current call, but it is never saved as a
       * message of the conversation, so later turns don't find it in the history. When the run keeps
       * its signals in memory storage, the signal waits there as a row that no read by thread or resource
       * returns, and the row is deleted when the run that took it ends. One no run took waits for the
       * thread's next turn. A run whose failure carries no saved progress, such as a step that runs out of
       * deliveries with `storageVersion: 2`, gives back the signals it took, and the thread's next turn
       * receives them again, so a transient signal can be seen twice. Re-send it each turn from a processor
       * to keep a single fresh copy near the latest message instead of an accumulating history.
       *
       * Transient takes precedence over `persist` delivery behaviors: combining them means the
       * signal is dropped without being stored or delivered, and the accepted result reports
       * `action: 'discard'`.
       */
      transient?: boolean;
    });

export type AgentSignalDataPart = {
  type: 'data-user-message' | 'data-signal';
  data: {
    id: string;
    type: AgentSignalCategory;
    tagName?: AgentSignalTagName;
    contents: AgentSignalContents;
    createdAt: string;
    acceptedAt?: string;
    attributes?: AgentSignalAttributes;
    metadata?: Record<string, unknown>;
    author?: MessageAuthor;
    providerOptions?: MastraProviderMetadata;
    transient?: boolean;
  };
  transient: true;
};

type CreatedAgentSignalBase = Omit<AgentSignalInputBase, 'id' | 'createdAt' | 'acceptedAt'> & {
  __isCreatedSignal: true;
  id: string;
  createdAt: Date;
  acceptedAt?: Date;
  toDBMessage: (options?: { threadId?: string; resourceId?: string }) => MastraDBMessage;
  toLLMMessage: () => UserModelMessage;
  toDataPart: () => AgentSignalDataPart;
};

/**
 * A signal created and validated by `createSignal`.
 */
export type CreatedAgentSignal =
  | (CreatedAgentSignalBase & { type: 'state'; transient?: never })
  | (CreatedAgentSignalBase & {
      type: Exclude<AgentSignalCategory, 'state'>;
      transient?: boolean;
    });

export function isMastraSignalMessage(message: MastraDBMessage): message is MastraDBMessage & { role: 'signal' } {
  return message.role === 'signal';
}

/**
 * True for a message the human wrote. A live agent-controller session persists
 * chat messages (and steers) as `user` signals rather than `user` rows, so a
 * plain `role === 'user'` check misses every message such a session received.
 */
export function isUserAuthoredMessage(message: MastraDBMessage): boolean {
  if (message.role === 'user') return true;
  if (message.role !== 'signal') return false;
  const signal = message.content?.metadata?.signal;
  if (typeof signal !== 'object' || signal === null || !('type' in signal)) return false;
  return signal.type === 'user' || signal.type === 'user-message';
}

function parseMessageAuthor(author: unknown): MessageAuthor | undefined {
  if (!author || typeof author !== 'object' || Array.isArray(author)) return undefined;
  const { id, name, avatarUrl } = author as Partial<Record<keyof MessageAuthor, unknown>>;
  if (typeof id !== 'string' || !id) return undefined;
  return {
    id,
    ...(typeof name === 'string' ? { name } : {}),
    ...(typeof avatarUrl === 'string' ? { avatarUrl } : {}),
  };
}

/** Returns the authenticated author stamped on a persisted user signal. */
export function getMessageAuthor(message: MastraDBMessage): MessageAuthor | undefined {
  const signal = message.content?.metadata?.signal;
  const canonicalAuthor =
    signal && typeof signal === 'object' && !Array.isArray(signal)
      ? parseMessageAuthor((signal as Record<string, unknown>).author)
      : undefined;
  if (canonicalAuthor) return canonicalAuthor;

  const mastra = message.content?.providerMetadata?.mastra;
  return mastra && typeof mastra === 'object' && !Array.isArray(mastra)
    ? parseMessageAuthor((mastra as Record<string, unknown>).author)
    : undefined;
}

/**
 * True for a signal DB message created with `transient: true`.
 *
 * @mastra/memory keeps a matching local predicate because its peer range includes core versions
 * without this export. Keep both copies in sync until that peer range can be tightened.
 */
export function isTransientSignalMessage(message: MastraDBMessage): boolean {
  if (message.role !== 'signal') return false;
  const metadata = message.content?.metadata;
  if (!metadata || typeof metadata !== 'object') return false;
  const signal = (metadata as Record<string, unknown>).signal;
  return (
    !!signal &&
    typeof signal === 'object' &&
    !Array.isArray(signal) &&
    (signal as Record<string, unknown>).transient === true
  );
}

function normalizeSignalType(input: Pick<AgentSignalInput, 'type' | 'tagName'>): {
  type: AgentSignalCategory;
  tagName: AgentSignalTagName;
} {
  if (input.type === 'user-message') {
    return { type: 'user', tagName: input.tagName ?? 'user' };
  }

  if (input.type === 'system-reminder') {
    return { type: 'reactive', tagName: input.tagName ?? 'system-reminder' };
  }

  if (input.type === 'user' || input.type === 'state' || input.type === 'notification') {
    return { type: input.type, tagName: input.tagName ?? input.type };
  }

  if (input.type === 'reactive') {
    return { type: 'reactive', tagName: input.tagName ?? 'system-reminder' };
  }

  throw new Error(
    `Invalid signal type: ${input.type}. Use a supported signal type and set tagName for custom XML tags.`,
  );
}

function normalizeSignal(signal: AgentSignalInput | CreatedAgentSignal) {
  const { type, tagName } = normalizeSignalType(signal);
  return {
    ...signal,
    type,
    tagName,
    id: signal.id ?? crypto.randomUUID(),
    createdAt:
      signal.createdAt instanceof Date ? signal.createdAt : signal.createdAt ? new Date(signal.createdAt) : new Date(),
    acceptedAt:
      signal.acceptedAt instanceof Date
        ? signal.acceptedAt
        : signal.acceptedAt
          ? new Date(signal.acceptedAt)
          : undefined,
  };
}

function escapeXml(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

function escapeXmlAttribute(value: string): string {
  return escapeXml(value).replaceAll('"', '&quot;');
}

const XML_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_.-]*$/;

function assertXmlName(name: string, label: string): void {
  if (!XML_NAME_PATTERN.test(name)) {
    throw new Error(`Invalid signal XML ${label}: ${name}`);
  }
}

function signalAttributesToXml(attributes?: AgentSignalAttributes): string {
  if (!attributes) {
    return '';
  }

  const serialized = Object.entries(attributes)
    .filter((entry): entry is [string, string | number | boolean] => entry[1] !== null && entry[1] !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([key, value]) => {
      assertXmlName(key, 'attribute name');
      return `${key}="${escapeXmlAttribute(String(value))}"`;
    })
    .join(' ');

  return serialized ? ` ${serialized}` : '';
}

export function signalToXmlMarkup(
  signal: Pick<AgentSignalInput, 'type' | 'tagName' | 'attributes'> & { contents?: string },
): string {
  const tagName = signal.tagName ?? normalizeSignalType(signal).tagName;
  assertXmlName(tagName, 'tag name');
  const attributesXml = signalAttributesToXml(signal.attributes);
  if (!signal.contents) return `<${tagName}${attributesXml} />`;
  // Contents reach the model as written. Only the signal's own closing tag is escaped,
  // so contents can't end the wrapper early.
  const closingTag = new RegExp(`</${tagName.replaceAll('.', '\\.')}\\s*>`, 'gi');
  return `<${tagName}${attributesXml}>${signal.contents.replace(closingTag, escapeXml)}</${tagName}>`;
}

// Recover legacy metadata.signal.contents shapes (pre-narrowing) into the current
// AgentSignalContents. Older rows could stash any of:
//   - string                                          (most signals)
//   - Array<TextPart | FilePart> with mediaType       (TUI image messages)
//   - { role: 'user', content: string | Array<...> } (TUI createUserSignalContent)
//   - CoreUserMessage[] / string[]                    (React hook BaseMessageListInput)
// Anything that doesn't decode cleanly returns undefined so the caller can fall back to
// the canonical content.parts projection.
function legacyContentsToSignalContents(value: unknown): AgentSignalContents | undefined {
  if (typeof value === 'string') return value;

  if (Array.isArray(value)) {
    const parts: Array<TextPart | FilePart> = [];
    for (const entry of value) {
      if (typeof entry === 'string') {
        parts.push({ type: 'text', text: entry });
        continue;
      }
      const decoded = legacyEntryToParts(entry);
      if (!decoded) return undefined;
      parts.push(...decoded);
    }
    return collapseLegacyParts(parts);
  }

  const decoded = legacyEntryToParts(value);
  return decoded ? collapseLegacyParts(decoded) : undefined;
}

function legacyEntryToParts(entry: unknown): Array<TextPart | FilePart> | undefined {
  if (!entry || typeof entry !== 'object') return undefined;
  const record = entry as Record<string, unknown>;

  // CoreUserMessage wrapper: { role: 'user', content: string | Array<...> }.
  if (record.role === 'user' && 'content' in record) {
    const content = record.content;
    if (typeof content === 'string') return [{ type: 'text', text: content }];
    if (Array.isArray(content)) {
      const inner: Array<TextPart | FilePart> = [];
      for (const part of content) {
        const decoded = legacyPartToSignalPart(part);
        if (!decoded) return undefined;
        inner.push(decoded);
      }
      return inner;
    }
    return undefined;
  }

  // Bare TextPart / FilePart / ImagePart.
  const part = legacyPartToSignalPart(record);
  return part ? [part] : undefined;
}

function legacyPartToSignalPart(part: unknown): TextPart | FilePart | undefined {
  if (!part || typeof part !== 'object') return undefined;
  const record = part as Record<string, unknown>;
  const providerOptions =
    record.providerOptions && typeof record.providerOptions === 'object' && !Array.isArray(record.providerOptions)
      ? (record.providerOptions as MastraProviderMetadata)
      : undefined;

  if (record.type === 'text' && typeof record.text === 'string') {
    return { type: 'text', text: record.text, ...(providerOptions ? { providerOptions } : {}) };
  }

  // Accept both shapes here: rows written by main + the v4-shaped narrowed branch used
  // `mimeType`; rows that came in as v5 user input (and current canonical) use `mediaType`.
  if (record.type === 'file' || record.type === 'image') {
    const data = record.type === 'image' ? (record.image ?? record.data) : record.data;
    if (typeof data !== 'string') return undefined;
    const mediaType =
      typeof record.mediaType === 'string'
        ? record.mediaType
        : typeof record.mimeType === 'string'
          ? record.mimeType
          : record.type === 'image'
            ? 'image/png'
            : '';
    if (!mediaType) return undefined;
    return {
      type: 'file',
      data,
      mediaType,
      ...(typeof record.filename === 'string' ? { filename: record.filename } : {}),
      ...(providerOptions ? { providerOptions } : {}),
    };
  }

  return undefined;
}

function collapseLegacyParts(parts: Array<TextPart | FilePart>): AgentSignalContents | undefined {
  if (parts.length === 0) return undefined;
  const first = parts[0];
  if (parts.length === 1 && first?.type === 'text') return first.text;
  return parts;
}

function contentsToSignalParts(contents: AgentSignalContents): SignalPart[] {
  if (typeof contents === 'string') return [{ type: 'text', text: contents }];
  return contents.map(part => {
    if (part.type === 'file') {
      const data = part.data instanceof URL ? part.data.toString() : convertDataContentToBase64String(part.data);
      return {
        type: 'file',
        data,
        mediaType: part.mediaType,
        ...(part.filename ? { filename: part.filename } : {}),
        ...(part.providerOptions ? { providerOptions: part.providerOptions as MastraProviderMetadata } : {}),
      };
    }
    return {
      type: 'text',
      text: part.text,
      ...(part.providerOptions ? { providerOptions: part.providerOptions as MastraProviderMetadata } : {}),
    };
  });
}

// Narrow a storage parts array down to SignalPart. Signal rows should only ever contain text/file
// parts (that's what contentsToSignalParts produces), but the storage type permits richer parts —
// so the read boundary filters defensively.
function storagePartsToSignalParts(parts: MastraMessagePart[]): SignalPart[] {
  const out: SignalPart[] = [];
  for (const part of parts) {
    const providerOptions = (part as { providerMetadata?: MastraProviderMetadata }).providerMetadata;
    if (part.type === 'text') {
      out.push({
        type: 'text',
        text: part.text,
        ...(providerOptions ? { providerOptions } : {}),
      });
    } else if (part.type === 'file' && typeof (part as { data?: unknown }).data === 'string') {
      const file = part as { data: string; mimeType?: string; filename?: string };
      out.push({
        type: 'file',
        data: file.data,
        mediaType: typeof file.mimeType === 'string' ? file.mimeType : '',
        ...(typeof file.filename === 'string' ? { filename: file.filename } : {}),
        ...(providerOptions ? { providerOptions } : {}),
      });
    }
  }
  return out;
}

// Project canonical signal parts back into the public AgentSignalContents shape. Collapses a
// single text part to a bare string; otherwise returns the parts unchanged (both internal
// SignalPart and the public v5 FilePart use `mediaType`).
function partsToSignalContents(parts: SignalPart[]): AgentSignalContents {
  if (parts.length === 1 && parts[0]?.type === 'text' && !parts[0].providerOptions) return parts[0].text;
  return parts.map<TextPart | FilePart>(part =>
    part.type === 'file'
      ? {
          type: 'file',
          data: part.data,
          mediaType: part.mediaType,
          ...(part.filename ? { filename: part.filename } : {}),
          ...(part.providerOptions ? { providerOptions: part.providerOptions } : {}),
        }
      : {
          type: 'text',
          text: part.text,
          ...(part.providerOptions ? { providerOptions: part.providerOptions } : {}),
        },
  );
}

function hasMeaningfulAttributes(attributes?: AgentSignalAttributes): boolean {
  if (!attributes) return false;
  return Object.keys(attributes).some(key => {
    const value = attributes[key];
    return value !== null && value !== undefined;
  });
}

// Inline-wrap the first text part with the signal's XML tag. If there's no text part, prepend
// a self-closing marker as a synthetic first part so attributes still surface alongside the
// file/image payload on the same turn.
function injectMarkerInline(
  signal: Pick<AgentSignalInput, 'type' | 'tagName' | 'attributes'>,
  parts: SignalPart[],
): SignalPart[] {
  let wrapped = false;
  const out: SignalPart[] = [];
  for (const part of parts) {
    if (!wrapped && part.type === 'text') {
      wrapped = true;
      out.push({ ...part, text: signalToXmlMarkup({ ...signal, contents: part.text }) });
    } else {
      out.push(part);
    }
  }
  if (!wrapped) {
    const markerText = signalToXmlMarkup({ type: signal.type, tagName: signal.tagName, attributes: signal.attributes });
    out.unshift({ type: 'text', text: markerText });
  }
  return out;
}

// Build the LLM-facing projection from the canonical parts. Returns a v5 UserModelMessage
// (a prompt turn the model sees, not a signal row). The XML wrapper carries the attributes
// inline so there's no metadata.signal here.
function signalToLLMMessage(
  signal: Pick<AgentSignalInput, 'type' | 'tagName' | 'attributes' | 'providerOptions'>,
  parts: SignalPart[],
): UserModelMessage {
  const isUserMessage = signal.type === 'user';
  const hasAttrs = hasMeaningfulAttributes(signal.attributes);

  const anyPartProviderOptions = parts.some(part => part.providerOptions);

  let content: UserModelMessage['content'];
  if (isUserMessage && !hasAttrs) {
    // user-message with no attributes — pass parts through unchanged. Collapse a single text
    // part to a bare string so providers get their natural prompt shape (unless the part
    // carries providerOptions, in which case we keep the parts array to preserve them).
    content = parts.length === 1 && parts[0]?.type === 'text' && !parts[0].providerOptions ? parts[0].text : parts;
  } else if (parts.every(part => part.type === 'text') && !anyPartProviderOptions) {
    // Text-only with no per-part providerOptions: flatten to one wrapped string.
    content = signalToXmlMarkup({ ...signal, contents: parts.map(part => part.text).join('\n') });
  } else {
    // Multimodal or per-part providerOptions present: inline-wrap the marker alongside the
    // payload so each part (and its providerOptions) is preserved.
    content = injectMarkerInline(signal, parts);
  }

  return {
    role: 'user',
    content,
    ...(signal.providerOptions ? { providerOptions: signal.providerOptions } : {}),
  };
}

function signalToDataPart(signal: ReturnType<typeof normalizeSignal>, parts: SignalPart[]): AgentSignalDataPart {
  return {
    type: signal.type === 'user' ? 'data-user-message' : 'data-signal',
    data: {
      id: signal.id,
      type: signal.type,
      tagName: signal.tagName,
      contents: partsToSignalContents(parts),
      createdAt: signal.createdAt.toISOString(),
      ...(signal.acceptedAt ? { acceptedAt: signal.acceptedAt.toISOString() } : {}),
      ...(signal.attributes ? { attributes: signal.attributes } : {}),
      ...(signal.metadata ? { metadata: signal.metadata } : {}),
      ...(signal.author ? { author: signal.author } : {}),
      ...(signal.providerOptions ? { providerOptions: signal.providerOptions } : {}),
      ...(signal.transient ? { transient: true } : {}),
    },
    transient: true,
  };
}

/**
 * Shallow keys on a state signal's stored row, so storage can find a lane's latest snapshot and
 * the deltas after it with a `listMessages` metadata filter once they leave the context window.
 */
export const STATE_SIGNAL_ID_KEY = 'mastraStateSignalId';
export const STATE_SIGNAL_MODE_KEY = 'mastraStateSignalMode';

function stateSignalRowKeys(signal: ReturnType<typeof normalizeSignal>): Record<string, string> {
  if (signal.type !== 'state') return {};
  const state = signal.metadata?.state;
  if (!state || typeof state !== 'object' || Array.isArray(state)) return {};
  const { id, mode } = state as { id?: unknown; mode?: unknown };
  if (typeof id !== 'string') return {};
  return {
    [STATE_SIGNAL_ID_KEY]: id,
    ...(mode === 'snapshot' || mode === 'delta' ? { [STATE_SIGNAL_MODE_KEY]: mode } : {}),
  };
}

function signalToDBMessage(
  signal: ReturnType<typeof normalizeSignal>,
  parts: SignalPart[],
  options?: { threadId?: string; resourceId?: string },
): MastraDBMessage {
  const storageParts: MastraMessagePart[] =
    parts.length > 0
      ? parts.map(part =>
          part.type === 'file'
            ? {
                type: 'file',
                data: part.data,
                mimeType: part.mediaType,
                ...(part.filename ? { filename: part.filename } : {}),
                ...(part.providerOptions ? { providerMetadata: part.providerOptions } : {}),
              }
            : {
                type: 'text',
                text: part.text,
                ...(part.providerOptions ? { providerMetadata: part.providerOptions } : {}),
              },
        )
      : [{ type: 'text', text: '' }];
  return {
    id: signal.id,
    role: 'signal',
    createdAt: signal.createdAt,
    threadId: options?.threadId,
    resourceId: options?.resourceId,
    type: signal.tagName,
    content: {
      format: 2,
      parts: storageParts,
      ...(signal.providerOptions ? { providerMetadata: signal.providerOptions } : {}),
      metadata: {
        ...stateSignalRowKeys(signal),
        signal: {
          id: signal.id,
          type: signal.type,
          tagName: signal.tagName,
          createdAt: signal.createdAt.toISOString(),
          ...(signal.acceptedAt ? { acceptedAt: signal.acceptedAt.toISOString() } : {}),
          ...(signal.attributes ? { attributes: signal.attributes } : {}),
          ...(signal.metadata ? { metadata: signal.metadata } : {}),
          ...(signal.author ? { author: signal.author } : {}),
          ...(signal.transient ? { transient: true } : {}),
        },
      },
    },
  };
}

export function isCreatedAgentSignal(input: unknown): input is CreatedAgentSignal {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return false;

  const candidate = input as Partial<CreatedAgentSignal>;
  return candidate.__isCreatedSignal === true;
}

/**
 * Typed `AGENT_RUN` span attributes describing the signal that started a run. Returns
 * `undefined` when the run input is not a created signal. Contents stay in the span input.
 */
export function signalSpanAttributes(input: unknown):
  | {
      id: string;
      type: string;
      tagName?: string;
      attributes?: Record<string, string | number | boolean | null>;
    }
  | undefined {
  if (!isCreatedAgentSignal(input)) return undefined;
  const attributes = input.attributes
    ? Object.fromEntries(Object.entries(input.attributes).filter(([, value]) => value !== undefined))
    : undefined;
  return {
    id: input.id,
    type: input.type,
    ...(input.tagName ? { tagName: input.tagName } : {}),
    ...(attributes && Object.keys(attributes).length > 0
      ? { attributes: attributes as Record<string, string | number | boolean | null> }
      : {}),
  };
}

export function createSignal(
  input: Extract<AgentSignalInput, { type: 'state' }>,
): Extract<CreatedAgentSignal, { type: 'state' }>;
export function createSignal(
  input: Extract<AgentSignalInput, { type: Exclude<AgentSignalType, 'state'> }>,
): Extract<CreatedAgentSignal, { type: Exclude<AgentSignalCategory, 'state'> }>;
export function createSignal(input: AgentSignalInput): CreatedAgentSignal;
export function createSignal(input: AgentSignalInput): CreatedAgentSignal {
  if (input.type === 'state' && input.transient !== undefined) {
    // State signals maintain cross-turn tracking (version/cacheKey/activeCopies) that is
    // rebuilt from persisted history — a delivery-only state signal would silently break
    // dedupe and leave tracking pointing at messages that were never stored.
    throw new Error('state signals cannot be transient');
  }
  const signal = normalizeSignal(input);
  const parts = contentsToSignalParts(signal.contents);

  const created = {
    ...signal,
    __isCreatedSignal: true as const,
    toDBMessage: (options?: { threadId?: string; resourceId?: string }) => signalToDBMessage(signal, parts, options),
    toLLMMessage: () => signalToLLMMessage(signal, parts),
    toDataPart: () => signalToDataPart(signal, parts),
  };

  if (created.type === 'state') {
    const { transient: _transient, ...stateSignal } = created;
    return { ...stateSignal, type: created.type };
  }

  return { ...created, type: created.type };
}

/**
 * Resolve delivery option attributes into concrete `attributes` on a signal.
 * Returns a new signal with the selected branch's `attributes` merged into
 * top-level `attributes`.
 */
export function resolveDeliveryAttributes(
  signal: CreatedAgentSignal,
  attributes: AgentSignalAttributes | undefined,
): CreatedAgentSignal {
  if (!attributes || Object.keys(attributes).length === 0) return signal;

  return createSignal({
    ...signal,
    attributes: { ...signal.attributes, ...attributes },
  });
}

export function signalToMessage(signal: AgentSignalInput | CreatedAgentSignal): UserModelMessage {
  return createSignal(signal).toLLMMessage();
}

export function signalToMastraDBMessage(
  signal: AgentSignalInput | CreatedAgentSignal,
  options?: { threadId?: string; resourceId?: string },
): MastraDBMessage {
  return createSignal(signal).toDBMessage(options);
}

export function signalToDataPartFormat(signal: AgentSignalInput | CreatedAgentSignal): AgentSignalDataPart {
  return createSignal(signal).toDataPart();
}

export function mastraDBMessageToSignal(message: MastraDBMessage): CreatedAgentSignal {
  const metadataSignal = message.content.metadata?.signal;
  const signalMetadata =
    metadataSignal && typeof metadataSignal === 'object' && !Array.isArray(metadataSignal)
      ? (metadataSignal as Record<string, unknown>)
      : undefined;

  const rawType = typeof signalMetadata?.type === 'string' ? signalMetadata.type : (message.type ?? 'user-message');
  const type = rawType as AgentSignalType;
  const tagName = typeof signalMetadata?.tagName === 'string' ? signalMetadata.tagName : undefined;
  // Reconstruct contents from content.parts — the canonical source. Legacy rows (pre stash
  // removal) preserved the original input shape on metadata.signal.contents; recover whatever
  // we can from it (string, parts array, CoreUserMessage wrapper, CoreUserMessage[]) so files
  // and other non-text payloads keep loading. If the stash is unrecognisable, fall back to the
  // canonical parts projection.
  const rawLegacyContents = signalMetadata && 'contents' in signalMetadata ? signalMetadata.contents : undefined;
  const legacyContents = legacyContentsToSignalContents(rawLegacyContents);
  const partsContents = partsToSignalContents(storagePartsToSignalParts(message.content.parts));
  const contents = legacyContents ?? partsContents;
  const providerMetadata = message.content.providerMetadata;
  const base = {
    id: typeof signalMetadata?.id === 'string' ? signalMetadata.id : message.id,
    createdAt: typeof signalMetadata?.createdAt === 'string' ? signalMetadata.createdAt : message.createdAt,
    acceptedAt: typeof signalMetadata?.acceptedAt === 'string' ? signalMetadata.acceptedAt : undefined,
    attributes:
      signalMetadata?.attributes &&
      typeof signalMetadata.attributes === 'object' &&
      !Array.isArray(signalMetadata.attributes)
        ? (signalMetadata.attributes as AgentSignalAttributes)
        : undefined,
    metadata:
      signalMetadata?.metadata && typeof signalMetadata.metadata === 'object' && !Array.isArray(signalMetadata.metadata)
        ? (signalMetadata.metadata as AgentSignalInput['metadata'])
        : undefined,
    author: getMessageAuthor(message),
    providerOptions:
      providerMetadata && typeof providerMetadata === 'object' && !Array.isArray(providerMetadata)
        ? (providerMetadata as MastraProviderMetadata)
        : undefined,
  };

  if (type === 'state' && signalMetadata?.transient !== undefined) {
    throw new Error('state signals cannot be transient');
  }

  return type === 'state'
    ? createSignal({ ...base, type, tagName, contents })
    : createSignal({
        ...base,
        type,
        tagName,
        contents,
        transient: signalMetadata?.transient === true ? true : undefined,
      });
}

export function createMessageSignal(
  input: AgentMessageInput,
  options?: Pick<AgentSignalInput, 'id' | 'createdAt' | 'acceptedAt'>,
): CreatedAgentSignal {
  const message = typeof input === 'string' || Array.isArray(input) ? { contents: input } : input;
  return createSignal({
    ...message,
    ...options,
    type: 'user',
    tagName: 'user',
  });
}

export function dataPartToSignal(part: AgentSignalDataPart): CreatedAgentSignal {
  if (part.data.type === 'state') {
    if (part.data.transient !== undefined) throw new Error('state signals cannot be transient');
    const { transient: _transient, ...data } = part.data;
    return createSignal({ ...data, type: 'state' });
  }

  return createSignal({ ...part.data, type: part.data.type });
}

/** @internal Notification of input admitted to the owning run. Optional for older listeners. */
export type PendingSignalListener = (signals?: AgentSignalDataPart['data'][]) => void;
