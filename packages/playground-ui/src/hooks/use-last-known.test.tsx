// @vitest-environment jsdom
import { renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';

import { z } from 'zod/v4';

import { useLastKnown } from './use-last-known';

const schema = (stored: unknown): stored is boolean => typeof stored === 'boolean';

describe('useLastKnown', () => {
  afterEach(() => localStorage.clear());

  it('is undefined until a value has ever loaded', () => {
    const { result } = renderHook(() => useLastKnown('mcp:hasServers', undefined, schema));
    expect(result.current).toBeUndefined();
  });

  it('remembers the loaded value for the next load', () => {
    const first = renderHook(({ value }) => useLastKnown('mcp:hasServers', value, schema), {
      initialProps: { value: undefined as boolean | undefined },
    });
    first.rerender({ value: true });
    expect(first.result.current).toBe(true);
    first.unmount();

    const reload = renderHook(() => useLastKnown('mcp:hasServers', undefined, schema));
    expect(reload.result.current).toBe(true);
  });

  it('takes the loaded value over the remembered one', () => {
    localStorage.setItem('mcp:hasServers', 'true');
    const { result } = renderHook(() => useLastKnown('mcp:hasServers', false, schema));
    expect(result.current).toBe(false);
  });

  it('checks the stored value with a zod schema too', () => {
    localStorage.setItem('mcp:hasServers', 'true');
    const { result } = renderHook(() => useLastKnown('mcp:hasServers', undefined, z.boolean()));
    expect(result.current).toBe(true);
  });

  it('ignores a stored value that no longer fits the schema', () => {
    localStorage.setItem('mcp:hasServers', '"yes"');
    const { result } = renderHook(() => useLastKnown('mcp:hasServers', undefined, schema));
    expect(result.current).toBeUndefined();
  });
});
