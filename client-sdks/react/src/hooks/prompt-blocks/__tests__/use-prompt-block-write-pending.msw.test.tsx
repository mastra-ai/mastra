// @vitest-environment jsdom
import type {
  ActivatePromptBlockVersionResponse,
  ListPromptBlockVersionsResponse,
  StoredPromptBlockResponse,
} from '@mastra/client-js';
import { act, renderHook, waitFor } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { describe, expect, it } from 'vitest';

import { server } from '../../../test/msw-server';
import { makeWrapper, TEST_BASE_URL } from '../../../test/render';
import { useActivatePromptBlockVersion } from '../use-prompt-block-versions';
import { usePromptBlockWritePending } from '../use-prompt-block-write-pending';
import { usePublishPromptBlock } from '../use-publish-prompt-block';
import { useStoredPromptBlockMutations } from '../use-stored-prompt-blocks';

const blockUrl = (blockId: string) => `${TEST_BASE_URL}/api/stored/prompt-blocks/${blockId}`;

const block = (id: string): StoredPromptBlockResponse => ({
  id,
  status: 'published',
  activeVersionId: `${id}-v1`,
  createdAt: '2026-06-16T00:00:00.000Z',
  updatedAt: '2026-06-18T00:00:00.000Z',
  name: id,
  content: 'Be warm, brief and kind.',
});

const newestVersion: ListPromptBlockVersionsResponse = {
  versions: [
    {
      id: 'tone-v2',
      blockId: 'tone',
      versionNumber: 2,
      name: 'Tone',
      content: 'Be warm, brief and kind.',
      createdAt: '2026-06-18T00:00:00.000Z',
    },
  ],
  total: 1,
  page: 0,
  perPage: 1,
  hasMore: false,
};

const activated: ActivatePromptBlockVersionResponse = {
  success: true,
  message: 'Version activated',
  activeVersionId: 'tone-v2',
};

/** Holds every write to the server until `release` is called. */
const holdWrites = () => {
  let release: () => void = () => {};
  const released = new Promise<void>(resolve => {
    release = resolve;
  });
  server.use(
    http.patch(`${TEST_BASE_URL}/api/stored/prompt-blocks/:blockId`, async ({ params }) => {
      await released;
      return HttpResponse.json(block(String(params.blockId)));
    }),
    http.get(`${blockUrl('tone')}/versions`, () => HttpResponse.json(newestVersion)),
    http.post(`${blockUrl('tone')}/versions/:versionId/activate`, async () => {
      await released;
      return HttpResponse.json(activated);
    }),
  );
  return release;
};

/** One page's hooks, sharing a query client: the writes, and whether one is on its way to `tone`. */
const renderPage = () => {
  const { wrapper } = makeWrapper();
  return renderHook(
    () => ({
      tone: useStoredPromptBlockMutations({ blockId: 'tone' }),
      other: useStoredPromptBlockMutations({ blockId: 'other' }),
      publish: usePublishPromptBlock({ blockId: 'tone' }),
      activate: useActivatePromptBlockVersion({ blockId: 'tone' }),
      writing: usePromptBlockWritePending({ blockId: 'tone' }),
    }),
    { wrapper },
  ).result;
};

/** Starts a write to `tone` from one of the page's hooks, and checks the block reads as written to until it settles. */
const expectPendingUntilSettled = async (write: (page: ReturnType<typeof renderPage>) => Promise<unknown>) => {
  const release = holdWrites();
  const page = renderPage();

  let written: Promise<unknown> = Promise.resolve();
  act(() => {
    written = write(page);
  });

  await waitFor(() => expect(page.current.writing).toBe(true));

  release();
  await act(() => written);
  await waitFor(() => expect(page.current.writing).toBe(false));
};

describe('usePromptBlockWritePending', () => {
  describe('when nothing is being written', () => {
    it('is false', () => {
      const page = renderPage();

      expect(page.current.writing).toBe(false);
    });
  });

  describe('when a save of the block is on its way', () => {
    it('is true until it settles', () =>
      expectPendingUntilSettled(page => page.current.tone.updateStoredPromptBlock.mutateAsync({})));
  });

  describe('when a publish of the block is on its way', () => {
    it('is true until it settles', () => expectPendingUntilSettled(page => page.current.publish.mutateAsync({})));
  });

  describe('when a version publish of the block is on its way', () => {
    it('is true until it settles', () =>
      expectPendingUntilSettled(page => page.current.activate.mutateAsync('tone-v2')));
  });

  describe('when another block is being written', () => {
    it('stays false', async () => {
      const release = holdWrites();
      const page = renderPage();

      let written: Promise<unknown> = Promise.resolve();
      act(() => {
        written = page.current.other.updateStoredPromptBlock.mutateAsync({});
      });

      await waitFor(() => expect(page.current.other.updateStoredPromptBlock.isPending).toBe(true));
      expect(page.current.writing).toBe(false);

      release();
      await act(() => written);
    });
  });
});
