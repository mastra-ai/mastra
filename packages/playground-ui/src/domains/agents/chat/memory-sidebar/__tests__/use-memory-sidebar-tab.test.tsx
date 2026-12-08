// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useMemorySidebarTab } from '../use-memory-sidebar-tab';

beforeEach(() => sessionStorage.clear());
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('useMemorySidebarTab', () => {
  it('starts on the thread list', () => {
    const { result } = renderHook(() => useMemorySidebarTab());

    expect(result.current.selectedTab).toBe('threads');
  });

  it('opens on the tab picked earlier in the session', () => {
    const first = renderHook(() => useMemorySidebarTab());
    act(() => first.result.current.handleTabChange('memory'));
    expect(first.result.current.selectedTab).toBe('memory');
    first.unmount();

    const { result } = renderHook(() => useMemorySidebarTab());

    expect(result.current.selectedTab).toBe('memory');
  });

  it('keeps the picked tab when the browser refuses to store it', () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('Storage is disabled', 'SecurityError');
    });
    const { result } = renderHook(() => useMemorySidebarTab());

    act(() => result.current.handleTabChange('memory'));
    expect(result.current.selectedTab).toBe('memory');

    vi.restoreAllMocks();
    act(() => result.current.handleTabChange('threads'));
    expect(result.current.selectedTab).toBe('threads');
  });
});
