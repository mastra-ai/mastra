import { runInNewContext } from 'node:vm';
import { RequestContext } from '@mastra/core/request-context';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  parseClientRequestContext,
  base64RequestContext,
  requestContextQueryString,
  toQueryParams,
  mergeAbortSignals,
  isTraceQueryTimeoutError,
} from './index';

describe('Request Context Utils', () => {
  describe('parseClientRequestContext', () => {
    it('should parse RequestContext instance to plain object', () => {
      const requestContext = new RequestContext();
      requestContext.set('userId', '123');
      requestContext.set('sessionId', 'abc');

      const result = parseClientRequestContext(requestContext);

      expect(result).toEqual({
        userId: '123',
        sessionId: 'abc',
      });
    });

    it('should parse entries without requiring the local RequestContext class', () => {
      const requestContext = new (class {
        #values = new Map([['tenantId', 'tenant-456']]);

        entries() {
          return this.#values.entries();
        }

        get(key: string) {
          return this.#values.get(key);
        }
      })();

      expect(parseClientRequestContext(requestContext)).toEqual({ tenantId: 'tenant-456' });
      expect(new URLSearchParams(requestContextQueryString(requestContext)).get('requestContext')).toBe(
        btoa(JSON.stringify({ tenantId: 'tenant-456' })),
      );
    });

    it.each([
      ['ordinary', {}],
      ['null-prototype', Object.create(null)],
      ['cross-realm', runInNewContext('({})')],
    ])('preserves wire values in a %s record with callable fields', (_kind, record) => {
      const entries = vi.fn(() => new Map().entries());
      const requestContext = Object.assign(record, { tenantId: 'tenant-456', entries, get: () => undefined });

      expect(new URLSearchParams(requestContextQueryString(requestContext)).get('requestContext')).toBe(
        btoa(JSON.stringify({ tenantId: 'tenant-456' })),
      );
      expect(entries).not.toHaveBeenCalled();
    });

    it('should return plain object unchanged', () => {
      const requestContext = { userId: '123', sessionId: 'abc', entries: 'a context value' };

      const result = parseClientRequestContext(requestContext);

      expect(result).toBe(requestContext);
    });

    it('should return undefined for undefined input', () => {
      const result = parseClientRequestContext(undefined);

      expect(result).toBeUndefined();
    });

    it('should return undefined for null input', () => {
      const result = parseClientRequestContext(null as any);

      expect(result).toBeUndefined();
    });
  });

  describe('base64RequestContext', () => {
    it('should encode object to base64', () => {
      const requestContext = { userId: '123', sessionId: 'abc' };
      const expected = btoa(JSON.stringify(requestContext));

      const result = base64RequestContext(requestContext);

      expect(result).toBe(expected);
    });

    it('should handle complex objects', () => {
      const requestContext = {
        user: { id: '123', name: 'John' },
        session: { id: 'abc', expires: '2024-12-31' },
        metadata: { source: 'web', version: '1.0' },
      };
      const expected = btoa(JSON.stringify(requestContext));

      const result = base64RequestContext(requestContext);

      expect(result).toBe(expected);
    });

    it('should return undefined for undefined input', () => {
      const result = base64RequestContext(undefined);

      expect(result).toBeUndefined();
    });

    it('should return undefined for null input', () => {
      const result = base64RequestContext(null as any);

      expect(result).toBeUndefined();
    });

    it('should handle empty object', () => {
      const requestContext = {};
      const expected = btoa(JSON.stringify(requestContext));

      const result = base64RequestContext(requestContext);

      expect(result).toBe(expected);
    });

    it('should handle non-ASCII characters without throwing', () => {
      const requestContext = {
        description: 'A community for founders — experts & beginners alike',
        name: '日本語コミュニティ',
        emoji: '🚀',
      };

      const result = base64RequestContext(requestContext);

      // Should not throw (btoa would throw InvalidCharacterError on non-Latin1 chars)
      expect(result).toBeDefined();
      expect(typeof result).toBe('string');

      // Verify round-trip: server-side decode uses Buffer.from(str, 'base64').toString('utf-8')
      const decoded = JSON.parse(Buffer.from(result!, 'base64').toString('utf-8'));
      expect(decoded).toEqual(requestContext);
    });

    it('should produce output compatible with server-side Buffer.from decode for ASCII', () => {
      const requestContext = { userId: '123', role: 'admin' };

      const result = base64RequestContext(requestContext);

      // For ASCII-only data, output should be identical to plain btoa
      expect(result).toBe(btoa(JSON.stringify(requestContext)));
      // And server-side decode should work
      const decoded = JSON.parse(Buffer.from(result!, 'base64').toString('utf-8'));
      expect(decoded).toEqual(requestContext);
    });
  });

  describe('Integration tests', () => {
    it('should work together with RequestContext instance', () => {
      const requestContext = new RequestContext();
      requestContext.set('tenantId', 'tenant-456');
      requestContext.set('orgId', 'org-789');

      const parsed = parseClientRequestContext(requestContext);
      const encoded = base64RequestContext(parsed);

      expect(parsed).toEqual({
        tenantId: 'tenant-456',
        orgId: 'org-789',
      });
      expect(encoded).toBe(
        btoa(
          JSON.stringify({
            tenantId: 'tenant-456',
            orgId: 'org-789',
          }),
        ),
      );
    });

    it('should work together with plain object', () => {
      const requestContext = { userId: '123', role: 'admin' };

      const parsed = parseClientRequestContext(requestContext);
      const encoded = base64RequestContext(parsed);

      expect(parsed).toEqual(requestContext);
      expect(encoded).toBe(btoa(JSON.stringify(requestContext)));
    });
  });
});

describe('toQueryParams', () => {
  describe('primitive values', () => {
    it('should convert string values', () => {
      const result = toQueryParams({ name: 'test' });
      expect(result).toBe('name=test');
    });

    it('should convert number values', () => {
      const result = toQueryParams({ page: 0, perPage: 10 });
      expect(result).toBe('page=0&perPage=10');
    });

    it('should convert boolean values', () => {
      const result = toQueryParams({ hasError: true });
      expect(result).toBe('hasError=true');
    });

    it('should skip undefined values', () => {
      const result = toQueryParams({ name: 'test', missing: undefined });
      expect(result).toBe('name=test');
    });

    it('should skip null values', () => {
      const result = toQueryParams({ name: 'test', missing: null });
      expect(result).toBe('name=test');
    });
  });

  describe('complex values', () => {
    it('should JSON-stringify object values', () => {
      const result = toQueryParams({ startedAt: { start: '2024-01-01' } });
      expect(result).toBe(`startedAt=${encodeURIComponent('{"start":"2024-01-01"}')}`);
    });

    it('should JSON-stringify array values', () => {
      const result = toQueryParams({ tags: ['a', 'b', 'c'] });
      expect(result).toBe(`tags=${encodeURIComponent('["a","b","c"]')}`);
    });

    it('should convert Date to ISO string at top level', () => {
      const date = new Date('2024-01-15T10:30:00.000Z');
      const result = toQueryParams({ createdAt: date });
      expect(result).toBe('createdAt=2024-01-15T10%3A30%3A00.000Z');
    });

    it('should convert Date to ISO string inside nested objects', () => {
      const date = new Date('2024-01-15T10:30:00.000Z');
      const result = toQueryParams({ startedAt: { start: date } });
      const expected = `startedAt=${encodeURIComponent('{"start":"2024-01-15T10:30:00.000Z"}')}`;
      expect(result).toBe(expected);
    });
  });

  describe('flattening nested objects', () => {
    it('should flatten pagination when specified', () => {
      const result = toQueryParams({ pagination: { page: 1, perPage: 20 } }, ['pagination']);
      expect(result).toBe('page=1&perPage=20');
    });

    it('should flatten filters when specified', () => {
      const result = toQueryParams({ filters: { spanType: 'agent_run', entityId: 'test-agent' } }, ['filters']);
      expect(result).toBe('spanType=agent_run&entityId=test-agent');
    });

    it('should flatten orderBy when specified', () => {
      const result = toQueryParams({ orderBy: { field: 'startedAt', direction: 'DESC' } }, ['orderBy']);
      expect(result).toBe('field=startedAt&direction=DESC');
    });

    it('should flatten multiple keys together', () => {
      const result = toQueryParams(
        {
          pagination: { page: 0, perPage: 10 },
          filters: { spanType: 'agent_run' },
          orderBy: { field: 'startedAt', direction: 'DESC' },
        },
        ['filters', 'pagination', 'orderBy'],
      );
      expect(result).toBe('page=0&perPage=10&spanType=agent_run&field=startedAt&direction=DESC');
    });

    it('should not flatten objects when no flattenKeys specified', () => {
      const result = toQueryParams({ metadata: { key: 'value' } });
      expect(result).toBe(`metadata=${encodeURIComponent('{"key":"value"}')}`);
    });

    it('should not flatten objects not in flattenKeys', () => {
      const result = toQueryParams({ metadata: { key: 'value' }, filters: { a: 1 } }, ['filters']);
      expect(result).toContain(`metadata=${encodeURIComponent('{"key":"value"}')}`);
      expect(result).toContain('a=1');
    });
  });

  describe('complex nested structures', () => {
    it('should handle filters with date range', () => {
      const result = toQueryParams(
        {
          pagination: { page: 0, perPage: 10 },
          filters: {
            startedAt: { start: '2024-01-01T00:00:00Z', end: '2024-01-31T23:59:59Z' },
            spanType: 'agent_run',
          },
        },
        ['filters', 'pagination'],
      );

      expect(result).toContain('page=0');
      expect(result).toContain('perPage=10');
      expect(result).toContain('spanType=agent_run');
      expect(result).toContain(
        `startedAt=${encodeURIComponent('{"start":"2024-01-01T00:00:00Z","end":"2024-01-31T23:59:59Z"}')}`,
      );
    });

    it('should handle empty object', () => {
      const result = toQueryParams({});
      expect(result).toBe('');
    });

    it('should handle object with only undefined values', () => {
      const result = toQueryParams({ a: undefined, b: undefined });
      expect(result).toBe('');
    });
  });
});

describe('mergeAbortSignals', () => {
  const originalAny = AbortSignal.any;

  afterEach(() => {
    AbortSignal.any = originalAny;
    vi.restoreAllMocks();
  });

  it('returns undefined with no signals and the same signal with one', () => {
    const signal = new AbortController().signal;
    expect(mergeAbortSignals()).toBeUndefined();
    expect(mergeAbortSignals(undefined, undefined)).toBeUndefined();
    expect(mergeAbortSignals(signal, undefined)).toBe(signal);
  });

  it('aborts the merged signal when either source aborts', () => {
    const a = new AbortController();
    const b = new AbortController();
    const merged = mergeAbortSignals(a.signal, b.signal)!;
    expect(merged.aborted).toBe(false);
    b.abort(new Error('boom'));
    expect(merged.aborted).toBe(true);
    expect(merged.reason).toBeInstanceOf(Error);
  });

  describe('fallback (no AbortSignal.any)', () => {
    it('removes listeners from every source on the first abort', () => {
      (AbortSignal as any).any = undefined;

      const a = new AbortController();
      const b = new AbortController();
      const removeA = vi.spyOn(a.signal, 'removeEventListener');
      const removeB = vi.spyOn(b.signal, 'removeEventListener');

      const merged = mergeAbortSignals(a.signal, b.signal)!;
      a.abort('first');

      expect(merged.aborted).toBe(true);
      expect(merged.reason).toBe('first');
      expect(removeA).toHaveBeenCalledWith('abort', expect.any(Function));
      expect(removeB).toHaveBeenCalledWith('abort', expect.any(Function));
    });

    it('returns an already-aborted signal without attaching listeners', () => {
      (AbortSignal as any).any = undefined;
      const a = new AbortController();
      a.abort('pre');
      const b = new AbortController();
      const addB = vi.spyOn(b.signal, 'addEventListener');

      const merged = mergeAbortSignals(a.signal, b.signal)!;
      expect(merged.aborted).toBe(true);
      expect(merged.reason).toBe('pre');
      expect(addB).not.toHaveBeenCalled();
    });
  });
});

describe('isTraceQueryTimeoutError', () => {
  it('matches a 504 with the trace query execution timeout code', () => {
    expect(isTraceQueryTimeoutError({ status: 504, body: { code: 'TRACE_QUERY_EXECUTION_TIMEOUT' } })).toBe(true);
  });

  it('does not match other 504s or other statuses', () => {
    expect(isTraceQueryTimeoutError({ status: 504, body: 'Gateway Timeout' })).toBe(false);
    expect(isTraceQueryTimeoutError({ status: 504, body: { code: 'OTHER' } })).toBe(false);
    expect(isTraceQueryTimeoutError({ status: 504 })).toBe(false);
    expect(isTraceQueryTimeoutError({ status: 503, body: { code: 'TRACE_QUERY_EXECUTION_TIMEOUT' } })).toBe(false);
    expect(isTraceQueryTimeoutError(null)).toBe(false);
    expect(isTraceQueryTimeoutError(new Error('network'))).toBe(false);
  });
});
