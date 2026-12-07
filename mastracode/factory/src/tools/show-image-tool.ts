import type { AgentControllerRequestContext } from '@mastra/core/agent-controller';
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

export const SHOW_IMAGE_TOOL_NAME = 'factory_show_image';

/** The message part the Factory transcript draws as an image. */
export const FACTORY_IMAGE_PART_TYPE = 'data-factory-image';

/** The image is stored with the message as base64, so keep it small. */
export const SHOW_IMAGE_MAX_BYTES = 5 * 1024 * 1024;

const IMAGE_SIGNATURES: ReadonlyArray<[mediaType: string, matches: (bytes: Uint8Array) => boolean]> = [
  ['image/png', bytes => startsWith(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])],
  ['image/jpeg', bytes => startsWith(bytes, [0xff, 0xd8, 0xff])],
  ['image/gif', bytes => startsWith(bytes, [0x47, 0x49, 0x46, 0x38])],
  [
    'image/webp',
    bytes => startsWith(bytes, [0x52, 0x49, 0x46, 0x46]) && startsWith(bytes.subarray(8), [0x57, 0x45, 0x42, 0x50]),
  ],
];

function startsWith(bytes: Uint8Array, prefix: number[]): boolean {
  return prefix.every((byte, index) => bytes[index] === byte);
}

/** The image type the bytes show, whatever the file is named. */
export function imageMediaType(bytes: Uint8Array): string | undefined {
  return IMAGE_SIGNATURES.find(([, matches]) => matches(bytes))?.[0];
}

/**
 * Shows an image from the workspace in the Factory chat. The image travels as a
 * `data-*` part on the assistant message, which the transcript draws and the
 * model never sees again; the tool result only names it.
 */
export function createShowImageTool() {
  return createTool({
    id: SHOW_IMAGE_TOOL_NAME,
    description: [
      'Show an image file from your workspace (a screenshot, chart, diagram) to the person you are working with, inline in this chat.',
      'This is the only way they can see an image you produced: they cannot open workspace paths, and image links in your reply do not load.',
      `PNG, JPEG, GIF and WebP up to ${SHOW_IMAGE_MAX_BYTES / 1024 / 1024} MB.`,
      'The image shows where you call the tool; describe it briefly in your reply.',
    ].join(' '),
    inputSchema: z
      .object({
        path: z.string().min(1).describe('Path of the image file in the workspace.'),
        alt: z.string().max(300).optional().describe('A short description of the image, read out by screen readers.'),
      })
      .strict(),
    execute: async ({ path, alt }, context) => {
      const controller = context?.requestContext?.get('controller') as AgentControllerRequestContext | undefined;
      const fs = (controller?.workspace ?? context?.workspace)?.filesystem;
      if (!fs) throw new Error('No workspace filesystem is attached to this session.');
      const stat = await fs.stat(path);
      if (stat.type === 'directory') throw new Error(`${path} is a directory, not an image.`);
      if (stat.size > SHOW_IMAGE_MAX_BYTES) {
        throw new Error(`${path} is ${stat.size} bytes; the limit is ${SHOW_IMAGE_MAX_BYTES} bytes.`);
      }
      const raw = await fs.readFile(path);
      const bytes = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
      // The file can change between stat and read; the bytes held are what count.
      if (bytes.length > SHOW_IMAGE_MAX_BYTES) {
        throw new Error(`${path} is ${bytes.length} bytes; the limit is ${SHOW_IMAGE_MAX_BYTES} bytes.`);
      }
      const mediaType = imageMediaType(bytes);
      if (!mediaType) throw new Error(`${path} is not a PNG, JPEG, GIF or WebP image.`);
      const filename = path.split('/').pop() || 'image';
      if (!context?.writer) throw new Error('This run cannot show images.');
      await context.writer.custom({
        type: FACTORY_IMAGE_PART_TYPE,
        data: { filename, mediaType, data: bytes.toString('base64'), ...(alt ? { alt } : {}) },
      });
      return { shown: true, filename, mediaType, bytes: bytes.length };
    },
  });
}
