import { setTimeout as sleep } from 'node:timers/promises';

import { DiscordAdapter, DiscordFormatConverter } from '@chat-adapter/discord';
import { StreamingMarkdownRenderer } from 'chat';
import type { AdapterPostableMessage, FileUpload, StreamChunk, StreamOptions } from 'chat';

import { muteCommand } from '../handlers.js';
import { fitApprovalButtons } from './approval-buttons.js';
import { splitMessage } from './split-message.js';

/** How long to wait when Discord asks to slow down. The run hangs meanwhile, so a longer wait fails the request. */
const RATE_LIMIT_MAX_SECONDS = 10;
/** The least time between updates of a streamed reply. Discord doesn't publish its limit on edits. */
const STREAM_INTERVAL_MS = 1500;

/** One of the Discord messages a text is in, and what it is known to say. */
interface Part {
  id: string;
  text?: string;
}

/** Keeps the `#` of headings, which the adapter drops. Discord has three levels, so deeper ones become the third. */
class HeadingFormatConverter extends DiscordFormatConverter {
  protected override defaultNodeToText(...[node, convert]: Parameters<DiscordFormatConverter['defaultNodeToText']>) {
    const text = super.defaultNodeToText(node, convert);
    return node.type === 'heading' ? `${'#'.repeat(Math.min(node.depth, 3))} ${text}` : text;
  }
}

/**
 * The Discord adapter for a bot that gets its messages and clicks over the Gateway.
 *
 * Text over Discord's limit takes several messages. Callers see them as one, with an id such as
 * `111,222,333`, so any process can edit or delete them all. Reactions don't take such an id.
 */
export class GatewayDiscordAdapter extends DiscordAdapter {
  protected override readonly formatConverter = new HeadingFormatConverter();

  /** Nothing genuine arrives over HTTP, so this refuses everything, even with the bot token. */
  override async handleWebhook(): Promise<Response> {
    return new Response('Unauthorized', { status: 401 });
  }

  /**
   * The adapter opens a thread for every mention in a channel, and a mute would leave it empty. Told
   * that it isn't a mention, it opens none, and the Chat SDK still finds the tag in the text. A reply
   * to the bot or a mention of its role has no tag to find, so those stay mentions.
   */
  protected override async handleGatewayMessage(
    ...[message, isMentioned]: Parameters<DiscordAdapter['handleGatewayMessage']>
  ) {
    const tagsBot = new RegExp(`<@!?${this.applicationId}>`).test(message.content);
    const isMute = tagsBot && muteCommand(typedText(message.content)) !== undefined;
    await super.handleGatewayMessage(message, isMentioned && !isMute);
  }

  override async postMessage(threadId: string, message: AdapterPostableMessage) {
    const parts: Part[] = [];
    try {
      return await this.#show(threadId, parts, message);
    } catch (error) {
      if (parts.length === 0) throw error;
    }
    try {
      // Not every caller posts again, so this goes on once from where it stopped.
      return await this.#show(threadId, parts, message);
    } catch (error) {
      // A caller that does would repeat these. Not awaited, since Discord may be slow or down.
      void Promise.allSettled(parts.map(({ id }) => this.deleteMessage(threadId, id)));
      throw error;
    }
  }

  override async editMessage(threadId: string, messageId: string, message: AdapterPostableMessage) {
    const parts = messageId.split(',').map(id => ({ id }));
    return this.#show(threadId, parts, message);
  }

  override async deleteMessage(threadId: string, messageId: string) {
    // All at once, so that one someone already deleted doesn't keep the others.
    await Promise.all(messageId.split(',').map(id => waitIfLimited(() => super.deleteMessage(threadId, id))));
  }

  /**
   * Shows a reply while it is written. The Chat SDK's own loop keeps only the first id, so it would
   * post the later messages again on every update.
   */
  async stream(threadId: string, chunks: AsyncIterable<string | StreamChunk>, options?: StreamOptions) {
    const parts: Part[] = [];
    const reply = new StreamingMarkdownRenderer();
    const interval = Math.max(options?.updateIntervalMs ?? 0, STREAM_INTERVAL_MS);
    let nextUpdate = Date.now() + interval;
    for await (const chunk of chunks) {
      if (typeof chunk === 'string') reply.push(chunk);
      else if (chunk.type === 'markdown_text') reply.push(chunk.text);
      if (Date.now() < nextUpdate || !reply.render().trim()) continue;
      // The next update makes up for one that fails.
      await this.#show(threadId, parts, { markdown: reply.render() }).catch(() => {});
      nextUpdate = Date.now() + interval;
    }
    // Returning nothing would make the Chat SDK post a placeholder.
    if (!reply.getText().trim()) throw new Error('The streamed reply has no text to post.');
    const whole = { markdown: reply.getText() };
    // No update follows to make up for this one, and the caller has no text left to post again.
    return this.#show(threadId, parts, whole).catch(() => this.#show(threadId, parts, whole));
  }

  /**
   * Makes `parts` say this: edits those that differ, posts missing ones and deletes the rest. Keeps
   * `parts` up to date as it goes, so after a failure the next call knows what Discord shows.
   */
  async #show(threadId: string, parts: Part[], message: AdapterPostableMessage) {
    const rendered = this.formatConverter.renderPostable(message);
    const texts = splitMessage(rendered);
    const files = typeof message === 'object' && 'files' in message ? message.files : undefined;
    let raw: unknown;
    for (const [i, text] of texts.entries()) {
      const part = parts[i];
      if (part?.text === text) continue;
      const isLast = i === texts.length - 1;
      // What fits goes out as it came. So does a card, which renders as no text.
      const body = text === rendered ? fitApprovalButtons(message) : renderedPart(text, isLast ? files : undefined);
      const sent = await waitIfLimited(() =>
        part ? super.editMessage(threadId, part.id, body) : super.postMessage(threadId, body),
      );
      parts[i] = { id: sent.id, text };
      raw = sent.raw;
    }
    while (parts.length > texts.length) {
      await this.deleteMessage(threadId, parts.at(-1)!.id);
      parts.pop();
    }
    return { id: parts.map(({ id }) => id).join(','), threadId, raw };
  }

  /** Discord keeps what an edit leaves out, so an edit has to clear the old card and its buttons. */
  protected override buildMessagePayload(
    ...[message, options]: Parameters<DiscordAdapter['buildMessagePayload']>
  ): ReturnType<DiscordAdapter['buildMessagePayload']> {
    const built = super.buildMessagePayload(message, options);
    // Only edits set this.
    if (options?.clearContentForCard) {
      built.payload.embeds ??= [];
      built.payload.components ??= [];
    }
    return built;
  }
}

/** What the sender typed, with the mentions taken out. */
export function typedText(text: string): string {
  return text.replace(/<@[!&]?\d+>/g, ' ').trim();
}

/** Text already in Discord's markdown. An `html` node goes out as it is, and `raw` doesn't. */
function renderedPart(text: string, files?: FileUpload[]): AdapterPostableMessage {
  return { ast: { type: 'root', children: [{ type: 'html', value: text }] }, files };
}

/** Several requests in a row can hit Discord's rate limit, which the adapter doesn't wait for. */
async function waitIfLimited<T>(request: () => Promise<T>): Promise<T> {
  try {
    return await request();
  } catch (error) {
    const wait = / 429 .*"retry_after":\s*([\d.]+)/s.exec(String(error))?.[1];
    if (!wait || Number(wait) > RATE_LIMIT_MAX_SECONDS) throw error;
    await sleep(Number(wait) * 1000);
    return request();
  }
}
