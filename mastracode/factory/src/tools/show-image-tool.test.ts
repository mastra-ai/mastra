import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { LocalFilesystem, Workspace } from '@mastra/core/workspace';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  FACTORY_IMAGE_PART_TYPE,
  SHOW_IMAGE_MAX_BYTES,
  createShowImageTool,
  imageMediaType,
} from './show-image-tool.js';

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
);

let dir: string;
let workspace: Workspace;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'show-image-'));
  workspace = new Workspace({ filesystem: new LocalFilesystem({ basePath: dir }) });
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function run(input: { path: string; alt?: string }) {
  const chunks: unknown[] = [];
  const tool = createShowImageTool();
  const result = (tool.execute as (input: unknown, context: unknown) => Promise<unknown>)(input, {
    workspace,
    writer: { custom: async (chunk: unknown) => void chunks.push(chunk) },
  });
  return { result, chunks };
}

describe('factory_show_image', () => {
  it('sends the image as a data part and keeps its bytes out of the result', async () => {
    // Named .jpg on purpose: the bytes decide the type.
    await writeFile(join(dir, 'shot.jpg'), PNG);

    const { result, chunks } = run({ path: 'shot.jpg', alt: 'A one-pixel test image' });

    await expect(result).resolves.toEqual({
      shown: true,
      filename: 'shot.jpg',
      mediaType: 'image/png',
      bytes: PNG.length,
    });
    expect(chunks).toEqual([
      {
        type: FACTORY_IMAGE_PART_TYPE,
        data: {
          filename: 'shot.jpg',
          mediaType: 'image/png',
          data: PNG.toString('base64'),
          alt: 'A one-pixel test image',
        },
      },
    ]);
  });

  it('refuses files that are not images', async () => {
    await writeFile(join(dir, 'notes.png'), '<svg onload="alert(1)"></svg>');
    const { result, chunks } = run({ path: 'notes.png' });
    await expect(result).rejects.toThrow('is not a PNG, JPEG, GIF or WebP image');
    expect(chunks).toEqual([]);
  });

  it('refuses images over the size limit', async () => {
    await writeFile(join(dir, 'big.png'), Buffer.concat([PNG, Buffer.alloc(SHOW_IMAGE_MAX_BYTES)]));
    const { result, chunks } = run({ path: 'big.png' });
    await expect(result).rejects.toThrow('the limit is');
    expect(chunks).toEqual([]);
  });

  it('refuses directories', async () => {
    await mkdir(join(dir, 'shots'));
    const { result } = run({ path: 'shots' });
    await expect(result).rejects.toThrow('is a directory');
  });
});

describe('imageMediaType', () => {
  it.each([
    ['image/png', PNG],
    ['image/jpeg', Buffer.from([0xff, 0xd8, 0xff, 0xe0])],
    ['image/gif', Buffer.from('GIF89a')],
    ['image/webp', Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBP')])],
    [undefined, Buffer.from('RIFF\0\0\0\0WAVE')],
  ])('reads %s from the bytes', (mediaType, bytes) => {
    expect(imageMediaType(bytes)).toBe(mediaType);
  });
});
