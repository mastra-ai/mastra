// @vitest-environment jsdom
import { cleanup, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';

import type { AgentEdit } from './agent-edit';
import { useLiveEdit } from './use-live-edit';

const text = { kind: 'replace', oldText: 'one', newText: 'two' } as const;
const typing: AgentEdit = { toolCallId: 'edit-1', status: 'running', path: 'a.ts', text, typing: true };
const done: AgentEdit = { ...typing, status: 'done', typing: false };

const watch = (edit: AgentEdit | undefined, readAt = 1) =>
  renderHook(({ edit, readAt }) => useLiveEdit(edit, readAt), { initialProps: { edit, readAt } });

afterEach(() => cleanup());

describe('useLiveEdit', () => {
  it('keeps a finished edit on screen until the file is read again', () => {
    const { result, rerender } = watch(typing);
    expect(result.current).toEqual({ toolCallId: 'edit-1', text, typing: true });

    rerender({ edit: done, readAt: 1 });
    expect(result.current).toEqual({ toolCallId: 'edit-1', text, typing: false });

    rerender({ edit: done, readAt: 2 });
    expect(result.current).toBeUndefined();
  });

  it('leaves out an edit that finished before the viewer opened, as the file already holds it', () => {
    expect(watch(done).result.current).toBeUndefined();
  });

  it('drops an edit that failed, as it never reached the file', () => {
    const { result, rerender } = watch(typing);

    rerender({ edit: { ...done, status: 'error' }, readAt: 1 });

    expect(result.current).toBeUndefined();
  });

  it('moves on to the next edit while the last one still waits for its read', () => {
    const next: AgentEdit = { ...typing, toolCallId: 'edit-2' };
    const { result, rerender } = watch(typing);

    rerender({ edit: done, readAt: 1 });
    rerender({ edit: next, readAt: 1 });

    expect(result.current).toEqual({ toolCallId: 'edit-2', text, typing: true });
  });
});
