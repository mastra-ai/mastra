// @vitest-environment jsdom

import { act, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { useSidebarSectionOpen } from './use-sidebar-section-open';

afterEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
});

describe('useSidebarSectionOpen', () => {
  it('starts from the default until someone toggles it', () => {
    expect(renderHook(() => useSidebarSectionOpen('agents', { defaultOpen: true })).result.current[0]).toBe(true);
    expect(renderHook(() => useSidebarSectionOpen('resources')).result.current[0]).toBe(false);
  });

  it('keeps a toggle for the next visit', () => {
    const first = renderHook(() => useSidebarSectionOpen('agents', { defaultOpen: true }));
    act(() => first.result.current[1](false));
    expect(first.result.current[0]).toBe(false);
    first.unmount();

    expect(renderHook(() => useSidebarSectionOpen('agents', { defaultOpen: true })).result.current[0]).toBe(false);
  });

  it('opens on mount without overwriting what was kept', () => {
    const first = renderHook(() => useSidebarSectionOpen('observability'));
    act(() => first.result.current[1](false));
    first.unmount();

    expect(renderHook(() => useSidebarSectionOpen('observability', { openOnMount: true })).result.current[0]).toBe(
      true,
    );
    expect(renderHook(() => useSidebarSectionOpen('observability')).result.current[0]).toBe(false);
  });

  it('still opens and closes when storage cannot keep the choice', () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('QuotaExceededError');
    });
    const { result } = renderHook(() => useSidebarSectionOpen('resources'));

    act(() => result.current[1](true));
    expect(result.current[0]).toBe(true);
    act(() => result.current[1](false));
    expect(result.current[0]).toBe(false);
  });
});
