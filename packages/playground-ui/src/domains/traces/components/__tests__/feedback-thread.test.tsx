// @vitest-environment jsdom
import type { FeedbackListResponse } from '@mastra/react/hooks/feedback';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

import { afterEach, describe, expect, it, vi } from 'vitest';
import { feedbackRecord, listFeedbackResponse } from '../../hooks/__tests__/fixtures/trace-feedback';
import { FeedbackThread } from '../feedback-thread';
import type { FeedbackThreadComposerProps, FeedbackThreadItemsProps, FeedbackThreadProps } from '../feedback-thread';

afterEach(() => cleanup());

type ThreadProps = Pick<FeedbackThreadProps, 'variant'> &
  FeedbackThreadComposerProps &
  Omit<FeedbackThreadItemsProps, 'items'> & {
    feedbackData: FeedbackListResponse;
    onPageChange?: (page: number) => void;
  };

/** The thread with a loaded page: the composer, the page's feedback and its paging, as a host composes them. */
function Thread({ variant, onSubmit, feedbackData, onPageChange = () => {}, onDelete, onMarkReviewed }: ThreadProps) {
  return (
    <FeedbackThread variant={variant}>
      <FeedbackThread.Composer onSubmit={onSubmit} />
      <FeedbackThread.Items items={feedbackData.feedback} onDelete={onDelete} onMarkReviewed={onMarkReviewed} />
      <FeedbackThread.Pagination
        page={feedbackData.pagination.page}
        hasMore={feedbackData.pagination.hasMore}
        onPageChange={onPageChange}
      />
    </FeedbackThread>
  );
}

const getInput = () => screen.getByRole<HTMLInputElement>('textbox', { name: 'Leave feedback' });
const getSubmit = () => screen.getByRole<HTMLButtonElement>('button', { name: 'Send feedback' });
const type = (value: string) => fireEvent.change(getInput(), { target: { value } });
const openActions = async (row = 0) => {
  const trigger = screen.getAllByRole('button', { name: 'Feedback actions' }).at(row);
  if (!trigger) throw new Error(`No feedback actions on row ${row}`);
  fireEvent.click(trigger);
  return screen.findByRole('menu');
};
const markReviewedItem = () => screen.getByRole('menuitem', { name: 'Mark reviewed' });
const closeMenu = async () => {
  fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });
  await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
};
const requestDelete = async () => {
  await openActions();
  fireEvent.click(screen.getByRole('menuitem', { name: 'Delete feedback' }));
};

/** A promise the test settles by hand, to hold an action in flight. */
function deferred() {
  let resolve: () => void = () => {};
  let reject: (error: Error) => void = () => {};
  const promise = new Promise<void>((onResolve, onReject) => {
    resolve = onResolve;
    reject = onReject;
  });
  return { promise, resolve, reject };
}

const comment = feedbackRecord({
  feedbackId: 'fb-1',
  feedbackType: 'comment',
  feedbackSource: 'user',
  value: 'this span looks wrong',
  timestamp: new Date('2026-08-26T09:00:00Z'),
});
const feedbackData = listFeedbackResponse([comment]);
const withAuthor = (author: { id: string; name?: string; email?: string; avatarUrl?: string }) =>
  listFeedbackResponse([{ ...comment, author }]);
const withReviewStatus = (reviewStatus: 'needs-review' | 'reviewed') =>
  listFeedbackResponse([{ ...comment, reviewStatus }]);

describe('FeedbackThread', () => {
  it('renders existing feedback as comments', () => {
    render(<Thread feedbackData={feedbackData} onSubmit={vi.fn()} />);

    expect(screen.getByText('this span looks wrong')).toBeTruthy();
    expect(screen.queryByText('user')).toBeNull();
    expect(document.querySelector('[data-slot="comment-item-author"]')).toBeNull();
    // No author means no avatar gutter, otherwise the row is indented by an empty 24px column.
    expect(document.querySelector('[data-slot="comment-item-avatar"]')).toBeNull();
  });

  it('renders the author avatar and name when the feedback has an author', () => {
    render(
      <Thread
        feedbackData={withAuthor({ id: 'u1', name: 'Marvin Frachet', avatarUrl: 'https://example.com/a.png' })}
        onSubmit={vi.fn()}
      />,
    );

    expect(screen.getByText('Marvin Frachet').getAttribute('data-slot')).toBe('comment-item-author');
    const img = screen.getByAltText<HTMLImageElement>('Marvin Frachet');
    expect(img.closest('[data-slot="comment-item-avatar"]')).toBeTruthy();
    expect(img.src).toBe('https://example.com/a.png');
  });

  it('puts the avatar inline in the header for the embed variant', () => {
    render(
      <Thread
        variant="embed"
        feedbackData={withAuthor({ id: 'u1', name: 'Marvin Frachet', avatarUrl: 'https://example.com/a.png' })}
        onSubmit={vi.fn()}
      />,
    );

    const img = screen.getByAltText('Marvin Frachet');
    expect(img.closest('[data-slot="comment-item-header"]')).toBeTruthy();
    expect(document.querySelector('[data-slot="comment-item-avatar"]')).toBeNull();
  });

  it('falls back to email, then id, when the author has no name', () => {
    const { rerender } = render(<Thread feedbackData={withAuthor({ id: 'u1', email: 'm@x.io' })} onSubmit={vi.fn()} />);
    expect(screen.getByText('m@x.io').getAttribute('data-slot')).toBe('comment-item-author');

    rerender(<Thread feedbackData={withAuthor({ id: 'u1' })} onSubmit={vi.fn()} />);
    expect(screen.getByText('u1').getAttribute('data-slot')).toBe('comment-item-author');
    // No image: the avatar falls back to the initial.
    expect(document.querySelector('[data-slot="comment-item-avatar"]')?.textContent).toBe('U');
  });

  it('shows an empty state when there is no feedback', () => {
    render(<Thread feedbackData={listFeedbackResponse([])} onSubmit={vi.fn()} />);

    expect(screen.getByText('No feedback yet')).toBeTruthy();
  });

  it('places the composer above the feedback list', () => {
    render(<Thread feedbackData={withAuthor({ id: 'u1' })} onSubmit={vi.fn()} />);

    const composer = screen.getByRole('form', { name: 'Leave feedback' });
    const item = screen.getByText('u1');
    expect(composer.compareDocumentPosition(item) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('disables the send button while the input is empty or whitespace-only', () => {
    render(<Thread feedbackData={feedbackData} onSubmit={vi.fn()} />);

    expect(getSubmit().disabled).toBe(true);
    type('   ');
    expect(getSubmit().disabled).toBe(true);
  });

  it('pages through feedback when there is more than one page', () => {
    const onPageChange = vi.fn();
    render(
      <Thread
        feedbackData={{ ...feedbackData, pagination: { page: 0, perPage: 10, total: 20, hasMore: true } }}
        onPageChange={onPageChange}
        onSubmit={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Next' }));

    expect(onPageChange).toHaveBeenCalledWith(1);
  });

  describe('when a submission succeeds', () => {
    it('sends the typed text', () => {
      const onSubmit = vi.fn().mockResolvedValue(undefined);
      render(<Thread feedbackData={feedbackData} onSubmit={onSubmit} />);

      type('looks good');
      fireEvent.click(getSubmit());

      expect(onSubmit).toHaveBeenCalledWith('looks good');
    });

    it('clears the composer', async () => {
      render(<Thread feedbackData={feedbackData} onSubmit={vi.fn().mockResolvedValue(undefined)} />);

      type('looks good');
      fireEvent.click(getSubmit());

      await waitFor(() => expect(getInput().value).toBe(''));
    });

    it('sends text typed with surrounding spaces trimmed, and still clears the composer', async () => {
      const onSubmit = vi.fn().mockResolvedValue(undefined);
      render(<Thread feedbackData={feedbackData} onSubmit={onSubmit} />);

      type('  looks good  ');
      fireEvent.click(getSubmit());

      expect(onSubmit).toHaveBeenCalledWith('looks good');
      await waitFor(() => expect(getInput().value).toBe(''));
    });
  });

  describe('when a submission is in flight', () => {
    it('disables the send button until it settles', async () => {
      const submission = deferred();
      render(<Thread feedbackData={feedbackData} onSubmit={() => submission.promise} />);

      type('hello');
      fireEvent.click(getSubmit());
      await waitFor(() => expect(getSubmit().disabled).toBe(true));

      submission.resolve();
      await waitFor(() => expect(getInput().value).toBe(''));
      type('again');
      expect(getSubmit().disabled).toBe(false);
    });

    it('keeps what the user typed after sending, once the sent comment is saved', async () => {
      const submission = deferred();
      const onSubmit = vi.fn(() => submission.promise);
      render(<Thread feedbackData={feedbackData} onSubmit={onSubmit} />);

      type('first note');
      fireEvent.click(getSubmit());
      type('second note');

      submission.resolve();
      await waitFor(() => expect(getSubmit().disabled).toBe(false));
      expect(getInput().value).toBe('second note');
      expect(onSubmit).toHaveBeenCalledWith('first note');
    });
  });

  describe('when a submission fails', () => {
    it('keeps the draft', async () => {
      const onSubmit = vi.fn().mockRejectedValue(new Error('nope'));
      render(<Thread feedbackData={feedbackData} onSubmit={onSubmit} />);

      type('looks good');
      fireEvent.click(getSubmit());

      await screen.findByRole('alert');
      expect(getInput().value).toBe('looks good');
    });

    it('says the feedback could not be saved', async () => {
      render(<Thread feedbackData={feedbackData} onSubmit={vi.fn().mockRejectedValue(new Error('nope'))} />);

      type('looks good');
      fireEvent.click(getSubmit());

      expect((await screen.findByRole('alert')).textContent).toContain('Could not save feedback. Please try again.');
    });

    it('drops the error once a retry is sent', async () => {
      const onSubmit = vi.fn().mockRejectedValueOnce(new Error('nope')).mockResolvedValue(undefined);
      render(<Thread feedbackData={feedbackData} onSubmit={onSubmit} />);

      type('looks good');
      fireEvent.click(getSubmit());
      await screen.findByRole('alert');
      fireEvent.click(getSubmit());

      await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
    });
  });

  describe('review status', () => {
    it('shows a "Needs review" badge on unreviewed feedback', () => {
      render(<Thread feedbackData={withReviewStatus('needs-review')} onSubmit={vi.fn()} />);

      expect(screen.getByText('Needs review').closest('[data-slot="feedback-review-status"]')).toBeTruthy();
    });

    it('shows a "Reviewed" badge on reviewed feedback and no action', () => {
      render(<Thread feedbackData={withReviewStatus('reviewed')} onMarkReviewed={vi.fn()} onSubmit={vi.fn()} />);

      expect(screen.getByText('Reviewed')).toBeTruthy();
      expect(screen.queryByRole('button', { name: 'Feedback actions' })).toBeNull();
    });

    it('offers "Mark reviewed" in the actions menu on unreviewed feedback and calls onMarkReviewed with the feedbackId', async () => {
      const onMarkReviewed = vi.fn().mockResolvedValue(undefined);
      render(
        <Thread feedbackData={withReviewStatus('needs-review')} onMarkReviewed={onMarkReviewed} onSubmit={vi.fn()} />,
      );

      await openActions();
      fireEvent.click(screen.getByRole('menuitem', { name: 'Mark reviewed' }));

      expect(onMarkReviewed).toHaveBeenCalledWith('fb-1');
    });

    it('does not offer "Mark reviewed" when no handler is given', () => {
      render(<Thread feedbackData={withReviewStatus('needs-review')} onSubmit={vi.fn()} />);

      expect(screen.getByText('Needs review')).toBeTruthy();
      expect(screen.queryByRole('button', { name: 'Feedback actions' })).toBeNull();
    });

    describe('when a review update is in flight', () => {
      it('disables "Mark reviewed" for that feedback', async () => {
        const update = deferred();
        render(
          <Thread
            feedbackData={withReviewStatus('needs-review')}
            onMarkReviewed={() => update.promise}
            onSubmit={vi.fn()}
          />,
        );

        await openActions();
        fireEvent.click(screen.getByRole('menuitem', { name: 'Mark reviewed' }));
        await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
        await openActions();

        expect(screen.getByRole('menuitem', { name: 'Mark reviewed' }).getAttribute('aria-disabled')).toBe('true');
      });
    });

    describe('when two rows are marked reviewed at once', () => {
      it("keeps each row's action disabled until its own update settles", async () => {
        const updates = new Map([
          ['fb-1', deferred()],
          ['fb-2', deferred()],
        ]);
        const second = { ...comment, feedbackId: 'fb-2', value: 'another note', reviewStatus: 'needs-review' as const };
        render(
          <Thread
            feedbackData={listFeedbackResponse([{ ...comment, reviewStatus: 'needs-review' }, second])}
            onMarkReviewed={feedbackId => updates.get(feedbackId)?.promise ?? Promise.resolve()}
            onSubmit={vi.fn()}
          />,
        );

        await openActions(0);
        fireEvent.click(markReviewedItem());
        await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
        await openActions(1);
        fireEvent.click(markReviewedItem());
        await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
        updates.get('fb-2')?.resolve();
        await openActions(1);
        await waitFor(() => expect(markReviewedItem().getAttribute('aria-disabled')).toBeNull());
        await closeMenu();

        await openActions(0);
        expect(markReviewedItem().getAttribute('aria-disabled')).toBe('true');
      });
    });

    describe('when a review update fails', () => {
      it('says so on that feedback, and drops the message once it is tried again', async () => {
        const retry = deferred();
        const onMarkReviewed = vi
          .fn<(feedbackId: string) => Promise<unknown>>()
          .mockRejectedValueOnce(new Error('nope'))
          .mockReturnValueOnce(retry.promise);
        render(
          <Thread feedbackData={withReviewStatus('needs-review')} onMarkReviewed={onMarkReviewed} onSubmit={vi.fn()} />,
        );

        await openActions();
        fireEvent.click(markReviewedItem());

        const alert = await screen.findByRole('alert');
        expect(alert.textContent).toContain('Could not mark this feedback reviewed.');
        expect(alert.closest('[data-slot="comment-item"]')?.textContent).toContain('this span looks wrong');

        await openActions();
        fireEvent.click(markReviewedItem());
        await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
      });
    });
  });

  describe('when a deletion is confirmed', () => {
    it('deletes the feedback by id', async () => {
      const onDelete = vi.fn().mockResolvedValue(undefined);
      render(<Thread feedbackData={feedbackData} onDelete={onDelete} onSubmit={vi.fn()} />);

      await requestDelete();
      fireEvent.click(screen.getByRole('button', { name: 'Delete' }));

      expect(onDelete).toHaveBeenCalledWith('fb-1');
    });

    it('closes the confirmation once it settles', async () => {
      render(<Thread feedbackData={feedbackData} onDelete={vi.fn().mockResolvedValue(undefined)} onSubmit={vi.fn()} />);

      await requestDelete();
      fireEvent.click(screen.getByRole('button', { name: 'Delete' }));

      await waitFor(() => expect(screen.queryByRole('heading', { name: 'Delete feedback?' })).toBeNull());
    });
  });

  describe('when a deletion is in flight', () => {
    it('shows the delete button as busy', async () => {
      const deletion = deferred();
      render(<Thread feedbackData={feedbackData} onDelete={() => deletion.promise} onSubmit={vi.fn()} />);

      await requestDelete();
      fireEvent.click(screen.getByRole('button', { name: 'Delete' }));

      expect(await screen.findByRole('button', { name: 'Delete', busy: true })).toBeTruthy();
    });
  });

  describe('when a deletion fails', () => {
    it('keeps the confirmation open with the error', async () => {
      render(
        <Thread
          feedbackData={feedbackData}
          onDelete={vi.fn().mockRejectedValue(new Error('nope'))}
          onSubmit={vi.fn()}
        />,
      );

      await requestDelete();
      fireEvent.click(screen.getByRole('button', { name: 'Delete' }));

      expect((await screen.findByRole('alert')).textContent).toContain('Could not delete feedback. Please try again.');
      expect(screen.getByRole('heading', { name: 'Delete feedback?' })).toBeTruthy();
    });

    it('drops the error when the confirmation is opened again', async () => {
      render(
        <Thread
          feedbackData={feedbackData}
          onDelete={vi.fn().mockRejectedValue(new Error('nope'))}
          onSubmit={vi.fn()}
        />,
      );

      await requestDelete();
      fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
      await screen.findByRole('alert');
      fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
      await waitFor(() => expect(screen.queryByRole('heading', { name: 'Delete feedback?' })).toBeNull());
      await requestDelete();

      expect(await screen.findByRole('heading', { name: 'Delete feedback?' })).toBeTruthy();
      expect(screen.queryByRole('alert')).toBeNull();
    });
  });
});

describe('FeedbackThread list states', () => {
  it('announces that the feedback is loading, with the composer already usable', () => {
    render(
      <FeedbackThread>
        <FeedbackThread.Composer onSubmit={vi.fn()} />
        <FeedbackThread.ListSkeleton />
      </FeedbackThread>,
    );

    expect(screen.getByRole('status', { name: 'Loading feedback' })).toBeTruthy();
    type('early note');
    expect(getSubmit().disabled).toBe(false);
  });

  it('says the feedback could not be loaded and asks again on "Try again"', () => {
    const onRetry = vi.fn();
    render(
      <FeedbackThread>
        <FeedbackThread.Composer onSubmit={vi.fn()} />
        <FeedbackThread.ListError onRetry={onRetry} />
      </FeedbackThread>,
    );

    expect(screen.getByRole('alert').textContent).toContain('Could not load feedback.');
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it('keeps the draft when the list under it changes state', () => {
    const { rerender } = render(
      <FeedbackThread>
        <FeedbackThread.Composer onSubmit={vi.fn()} />
        <FeedbackThread.Items items={feedbackData.feedback} />
      </FeedbackThread>,
    );
    type('half-written');

    rerender(
      <FeedbackThread>
        <FeedbackThread.Composer onSubmit={vi.fn()} />
        <FeedbackThread.ListError />
      </FeedbackThread>,
    );

    expect(getInput().value).toBe('half-written');
  });
});
