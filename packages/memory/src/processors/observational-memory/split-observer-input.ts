import type { MastraDBMessage } from '@mastra/core/agent';

/** Stop subdividing small fragments when the fixed prompt itself may not fit. */
const MIN_SPLIT_CHARACTERS = 2_000;

function splitText(text: string): [string, string] | undefined {
  if (text.length < MIN_SPLIT_CHARACTERS) return undefined;
  const middle = Math.floor(text.length / 2);
  const newline = text.lastIndexOf('\n', middle);
  let at = newline > text.length / 4 ? newline + 1 : middle;
  // Keep a surrogate pair in one half.
  if (/[\uD800-\uDBFF]/.test(text[at - 1]!)) at--;
  return [text.slice(0, at), text.slice(at)];
}

/** Halve Observer input: between messages, then between the parts of one message, then inside its text. */
export function splitObserverInput(messages: MastraDBMessage[]): [MastraDBMessage[], MastraDBMessage[]] | undefined {
  if (messages.length > 1) {
    const middle = Math.ceil(messages.length / 2);
    return [messages.slice(0, middle), messages.slice(middle)];
  }
  const message = messages[0];
  const parts = message?.content?.parts;
  if (!message || !parts?.length) return undefined;
  const withParts = (next: typeof parts): MastraDBMessage[] => [
    { ...message, content: { ...message.content, parts: next } },
  ];
  if (parts.length > 1) {
    const middle = Math.ceil(parts.length / 2);
    return [withParts(parts.slice(0, middle)), withParts(parts.slice(middle))];
  }
  const part = parts[0]!;
  if (part.type !== 'text') return undefined;
  const halves = splitText(part.text);
  // Token counting writes estimates into providerMetadata.mastra. A fragment must have its own cache.
  const fragment = (text: string) => withParts([structuredClone({ ...part, text })]);
  return halves && [fragment(halves[0]), fragment(halves[1])];
}
