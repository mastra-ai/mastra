import { act, renderHook } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { expect, it, onTestFinished, vi } from 'vitest';
import { runbookSearch } from '../../../pages/knowledge/__tests__/fixtures/knowledge';
import { server } from '../../../test/msw-server';
import { makeWrapper, TEST_BASE_URL } from '../../../test/render';
import { useKnowledgeSearch } from '../use-studio-knowledge';

const pass = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));

function typing() {
  vi.useFakeTimers();
  const { queryClient, wrapper } = makeWrapper();
  onTestFinished(() => {
    queryClient.clear();
    vi.useRealTimers();
  });
  const requests: Request[] = [];
  let finishOld!: () => void;
  const old = new Promise<void>(resolve => {
    finishOld = resolve;
  });
  server.use(
    http.get(`${TEST_BASE_URL}/api/knowledge/main/search`, async ({ request }) => {
      requests.push(request);
      const q = new URL(request.url).searchParams.get('q');
      if (q === 'old') await old;
      return HttpResponse.json(q === 'old' ? { results: [] } : runbookSearch);
    }),
  );
  const { result, rerender } = renderHook((query: string) => useKnowledgeSearch('main', query), {
    initialProps: '',
    wrapper,
  });
  return { result, type: rerender, requests, finishOld };
}

it('searches once after a pause in typing, without reporting an empty answer while waiting', async () => {
  const { type, requests, result } = typing();
  for (const part of ['r', 're', 'ref', 'refu', 'refun']) {
    type(part);
    await pass(90);
  }
  type(' refund & fees ');
  await pass(349);
  expect(requests).toHaveLength(0);
  expect(result.current.isFetching).toBe(true);
  expect(result.current.data).toBeUndefined();
  await pass(10);
  expect(requests.map(request => new URL(request.url).searchParams.get('q'))).toEqual(['refund & fees']);
  expect(result.current.data).toEqual(runbookSearch);
  type('next');
  expect(result.current.isPlaceholderData).toBe(true);
});

it('clears immediately and cancels both pending and running searches', async () => {
  const { type, requests, result, finishOld } = typing();
  type('refund');
  await pass(100);
  type('');
  expect(result.current.isFetching).toBe(false);
  await pass(400);
  expect(requests).toHaveLength(0);
  type('old');
  await pass(400);
  type('');
  finishOld();
  expect(requests[0]?.signal.aborted).toBe(true);
  expect(result.current.isFetching).toBe(false);
  await pass(50);
  expect(result.current.data).toBeUndefined();
});

it('aborts on the next keystroke and ignores a late answer for older text', async () => {
  const { type, requests, result, finishOld } = typing();
  type('old');
  await pass(400);
  type('older');
  const abortedImmediately = requests[0]?.signal.aborted;
  await pass(400);
  expect(result.current.data).toEqual(runbookSearch);
  finishOld();
  await pass(50);
  expect(result.current.data).toEqual(runbookSearch);
  expect(abortedImmediately).toBe(true);
});

it('does not show the previous answer again after clearing and starting another search', async () => {
  const { type, result } = typing();
  type('refund');
  await pass(400);
  expect(result.current.data).toEqual(runbookSearch);
  type('');
  type('i');
  type('invoice');
  expect(result.current.data).toBeUndefined();
  await pass(400);
  expect(result.current.data).toEqual(runbookSearch);
});
