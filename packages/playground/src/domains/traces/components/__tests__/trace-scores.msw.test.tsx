import { fireEvent, screen, within } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { describe, expect, it, vi } from 'vitest';

import { TraceScores } from '../trace-scores';
import { traceQueryCapabilities } from './fixtures/thread-traces';
import { buildScore, scoresResponse } from './fixtures/trace-scores';
import { server } from '@/test/msw-server';
import { renderWithProviders, TEST_BASE_URL } from '@/test/render';

const SCORES_URL = `${TEST_BASE_URL}/api/observability/traces/trace-1/scores`;

function renderScores() {
  const onScoreSelect = vi.fn<(scoreId: string) => void>();
  server.use(
    http.get(`${TEST_BASE_URL}/api/observability/capabilities`, () => HttpResponse.json(traceQueryCapabilities)),
  );
  renderWithProviders(<TraceScores traceId="trace-1" onScoreSelect={onScoreSelect} />);
  return { onScoreSelect };
}

describe('TraceScores', () => {
  describe('when the trace has scores', () => {
    it('lists each scorer against its formatted score', async () => {
      server.use(
        http.get(SCORES_URL, () =>
          HttpResponse.json(
            scoresResponse([
              buildScore({ id: 'score-1', score: 0.8567 }),
              buildScore({ id: 'score-2', scorerId: 'toxicity', scorer: {}, score: 0 }),
            ]),
          ),
        ),
      );
      renderScores();

      const terms = await screen.findAllByRole('term');
      expect(terms.map(term => term.textContent)).toEqual(['Answer relevancy', 'toxicity']);
      expect(screen.getAllByRole('definition').map(value => value.textContent)).toEqual(['0.86', '0.00']);
    });

    it('opens the score that was clicked', async () => {
      server.use(http.get(SCORES_URL, () => HttpResponse.json(scoresResponse([buildScore({ id: 'score-42' })]))));
      const { onScoreSelect } = renderScores();

      fireEvent.click(await screen.findByRole('button', { name: 'Open Answer relevancy score' }));

      expect(onScoreSelect).toHaveBeenCalledWith('score-42');
    });

    it('offers the reason on hover only for scores that have one', async () => {
      server.use(
        http.get(SCORES_URL, () =>
          HttpResponse.json(
            scoresResponse([
              buildScore({ id: 'score-1', reason: 'The answer stays **on topic**.' }),
              buildScore({ id: 'score-2', scorerId: 'toxicity', scorer: {}, reason: '  ' }),
            ]),
          ),
        ),
      );
      renderScores();

      const [withReason, withoutReason] = await screen.findAllByRole('definition');
      expect(within(withoutReason).queryByRole('button')).toBeNull();

      fireEvent.mouseEnter(within(withReason).getByRole('button', { name: 'Show Answer relevancy reason' }));
      expect(await screen.findByText('on topic')).toBeTruthy();
    });
  });

  describe('when the trace has no scores', () => {
    it('says there is nothing yet', async () => {
      server.use(http.get(SCORES_URL, () => HttpResponse.json(scoresResponse([]))));
      renderScores();

      expect(await screen.findByText('No scores yet. Score this trace to see results here.')).toBeTruthy();
    });
  });

  describe('when the scores request fails', () => {
    it('shows the empty list', async () => {
      server.use(http.get(SCORES_URL, () => HttpResponse.json({ error: 'Bad request' }, { status: 400 })));
      renderScores();

      expect(await screen.findByText('No scores yet. Score this trace to see results here.')).toBeTruthy();
    });
  });

  describe('when there are more scores than one page', () => {
    it('pages through them', async () => {
      server.use(
        http.get(SCORES_URL, ({ request }) => {
          const page = Number(new URL(request.url).searchParams.get('page') ?? 0);
          const response =
            page === 0
              ? scoresResponse([buildScore({ id: 'score-1' })], true)
              : scoresResponse([buildScore({ id: 'score-2', scorerId: 'toxicity', scorer: {} })], false, 1);
          return HttpResponse.json(response);
        }),
      );
      renderScores();

      await screen.findByText('Answer relevancy');
      fireEvent.click(screen.getByRole('button', { name: /next/i }));

      expect(await screen.findByText('toxicity')).toBeTruthy();
      expect(screen.queryByText('Answer relevancy')).toBeNull();
    });
  });
});
