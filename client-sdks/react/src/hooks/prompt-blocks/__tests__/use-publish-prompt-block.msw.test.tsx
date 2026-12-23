// @vitest-environment jsdom
import type {
  ActivatePromptBlockVersionResponse,
  ListPromptBlockVersionsResponse,
  ListStoredPromptBlocksResponse,
  PromptBlockVersionResponse,
  StoredPromptBlockResponse,
} from '@mastra/client-js';
import { renderHook, waitFor } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { beforeEach, describe, expect, it } from 'vitest';

import { server } from '../../../test/msw-server';
import { makeWrapper, TEST_BASE_URL } from '../../../test/render';
import { useActivatePromptBlockVersion } from '../use-prompt-block-versions';
import { usePublishPromptBlock } from '../use-publish-prompt-block';

const BLOCK_URL = `${TEST_BASE_URL}/api/stored/prompt-blocks/tone`;

const toneBlock: StoredPromptBlockResponse = {
  id: 'tone',
  status: 'published',
  activeVersionId: 'tone-v1',
  createdAt: '2026-06-16T00:00:00.000Z',
  updatedAt: '2026-06-18T00:00:00.000Z',
  name: 'Tone',
  content: 'Be warm, brief and kind.',
};

const toneV2: PromptBlockVersionResponse = {
  id: 'tone-v2',
  blockId: 'tone',
  versionNumber: 2,
  name: 'Tone',
  content: 'Be warm, brief and kind.',
  createdAt: '2026-06-18T00:00:00.000Z',
};

const newestVersion = (versions: PromptBlockVersionResponse[]): ListPromptBlockVersionsResponse => ({
  versions,
  total: versions.length,
  page: 0,
  perPage: 1,
  hasMore: false,
});

const activated = (versionId: string): ActivatePromptBlockVersionResponse => ({
  success: true,
  message: 'Version activated',
  activeVersionId: versionId,
});

const blockList: ListStoredPromptBlocksResponse = {
  promptBlocks: [toneBlock],
  total: 1,
  page: 0,
  perPage: 50,
  hasMore: false,
};

let calls: string[] = [];

const stubServer = (versions: PromptBlockVersionResponse[]) => {
  server.use(
    http.patch(BLOCK_URL, () => {
      calls.push('save');
      return HttpResponse.json(toneBlock);
    }),
    http.get(`${BLOCK_URL}/versions`, ({ request }) => {
      calls.push(`list versions perPage=${new URL(request.url).searchParams.get('perPage')}`);
      return HttpResponse.json(newestVersion(versions));
    }),
    http.post(`${BLOCK_URL}/versions/:versionId/activate`, ({ params }) => {
      calls.push(`publish ${String(params.versionId)}`);
      return HttpResponse.json(activated(String(params.versionId)));
    }),
  );
};

/** Seeds the caches a publish should refresh, so a test can see which went stale. */
const seedCaches = (queryClient: ReturnType<typeof makeWrapper>['queryClient']) => {
  const keys = {
    list: ['stored-prompt-blocks', {}, undefined],
    block: ['stored-prompt-block', 'tone', 'draft', undefined],
    versions: ['prompt-block-versions', 'tone', undefined, undefined],
  };
  queryClient.setQueryData(keys.list, blockList);
  queryClient.setQueryData(keys.block, toneBlock);
  queryClient.setQueryData(keys.versions, newestVersion([toneV2]));
  return (key: keyof typeof keys) => queryClient.getQueryState(keys[key])?.isInvalidated;
};

beforeEach(() => {
  calls = [];
});

describe('usePublishPromptBlock', () => {
  describe('when the save makes a version', () => {
    it('saves the edits, then publishes the newest version', async () => {
      stubServer([toneV2]);
      const { wrapper } = makeWrapper();
      const { result } = renderHook(() => usePublishPromptBlock({ blockId: 'tone' }), { wrapper });

      await result.current.mutateAsync({ content: 'Be warm, brief and kind.' });

      expect(calls).toEqual(['save', 'list versions perPage=1', 'publish tone-v2']);
    });

    it('marks the list, the block and its versions stale', async () => {
      stubServer([toneV2]);
      const { wrapper, queryClient } = makeWrapper();
      const isStale = seedCaches(queryClient);
      const { result } = renderHook(() => usePublishPromptBlock({ blockId: 'tone' }), { wrapper });

      await result.current.mutateAsync({ content: 'Be warm, brief and kind.' });

      await waitFor(() => expect(isStale('list')).toBe(true));
      expect(isStale('block')).toBe(true);
      expect(isStale('versions')).toBe(true);
    });
  });

  describe('when the block has no version to publish', () => {
    it('fails without publishing', async () => {
      stubServer([]);
      const { wrapper } = makeWrapper();
      const { result } = renderHook(() => usePublishPromptBlock({ blockId: 'tone' }), { wrapper });

      await expect(result.current.mutateAsync({ content: 'Be warm.' })).rejects.toThrow('No version found to publish');
      expect(calls).toEqual(['save', 'list versions perPage=1']);
    });
  });
});

describe('useActivatePromptBlockVersion', () => {
  describe('when a version is published', () => {
    it('marks the list stale too, so it shows the published version', async () => {
      stubServer([toneV2]);
      const { wrapper, queryClient } = makeWrapper();
      const isStale = seedCaches(queryClient);
      const { result } = renderHook(() => useActivatePromptBlockVersion({ blockId: 'tone' }), { wrapper });

      await result.current.mutateAsync('tone-v2');

      await waitFor(() => expect(isStale('list')).toBe(true));
      expect(isStale('block')).toBe(true);
      expect(isStale('versions')).toBe(true);
    });
  });
});
