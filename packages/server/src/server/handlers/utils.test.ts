import { RequestContext } from '@mastra/core/request-context';
import { describe, it, expect } from 'vitest';
import { MASTRA_RESOURCE_ID_KEY, MASTRA_SCOPES_KEY, MASTRA_THREAD_ID_KEY } from '../constants';
import {
  applyEffectiveThreadId,
  getEffectiveResourceId,
  getEffectiveThreadId,
  mergeBodyRequestContext,
  sanitizeBody,
  stripClientCredentialHeaders,
} from './utils';

describe('utils', () => {
  describe('mergeBodyRequestContext', () => {
    it('never lets a body set mastra__scopes', () => {
      const empty = new RequestContext();
      mergeBodyRequestContext(empty, { [MASTRA_SCOPES_KEY]: ['org:victim'], tenant: 'acme' });
      expect(empty.has(MASTRA_SCOPES_KEY)).toBe(false);
      expect(empty.get('tenant')).toBe('acme');

      const middleware = new RequestContext([[MASTRA_SCOPES_KEY, ['org:acme']]]);
      mergeBodyRequestContext(middleware, { [MASTRA_SCOPES_KEY]: ['org:victim'] });
      expect(middleware.get(MASTRA_SCOPES_KEY)).toEqual(['org:acme']);
    });
  });

  describe('stripClientCredentialHeaders', () => {
    it('removes credential headers from modelSettings.headers and keeps the rest', () => {
      const body: Record<string, unknown> = {
        modelSettings: {
          temperature: 0.2,
          headers: { Authorization: 'Bearer app-user-token', 'x-api-key': 'leak', 'x-trace-id': 'trace-1' },
        },
      };
      stripClientCredentialHeaders(body);
      expect(body.modelSettings).toEqual({ temperature: 0.2, headers: { 'x-trace-id': 'trace-1' } });
    });

    it('leaves bodies without modelSettings headers untouched', () => {
      const body: Record<string, unknown> = { messages: [], modelSettings: { temperature: 0.2 } };
      stripClientCredentialHeaders(body);
      expect(body).toEqual({ messages: [], modelSettings: { temperature: 0.2 } });
    });
  });

  describe('sanitizeBody', () => {
    it('should remove disallowed keys from the body', () => {
      const body = {
        messages: [],
        system: 'a system prompt',
        tools: {}, // should be removed
      };

      sanitizeBody(body, ['tools']);

      expect(body).toEqual({
        messages: [],
        system: 'a system prompt',
      });
    });

    it('should not modify the body when no disallowed keys are present', () => {
      const body = {
        messages: [],
        system: 'a system prompt',
      };

      const originalBody = { ...body };
      sanitizeBody(body, ['tools']);

      expect(body).toEqual(originalBody);
    });

    it('should handle empty disallowed keys array', () => {
      const body = {
        messages: [],
        system: 'a system prompt',
      };

      const originalBody = { ...body };
      sanitizeBody(body, []);

      expect(body).toEqual(originalBody);
    });

    it('should handle when all keys are disallowed', () => {
      const body = {
        messages: [],
        system: 'a system prompt',
      };

      sanitizeBody(body, ['messages', 'system']);

      expect(body).toEqual({});
    });
  });

  describe('applyEffectiveThreadId', () => {
    it('returns the effective id for a string thread', () => {
      expect(applyEffectiveThreadId('client-thread', 'ctx-thread')).toBe('ctx-thread');
    });

    it('keeps object fields and applies the effective id', () => {
      expect(applyEffectiveThreadId({ id: 't1', title: 'T', metadata: { tenant_id: 42 } }, 't1')).toEqual({
        id: 't1',
        title: 'T',
        metadata: { tenant_id: 42 },
      });
    });

    it('lets a context thread id override the object id', () => {
      expect(applyEffectiveThreadId({ id: 't1', metadata: { a: 1 } }, 'ctx-thread')).toEqual({
        id: 'ctx-thread',
        metadata: { a: 1 },
      });
    });

    it('drops a client-supplied resourceId from an object thread', () => {
      expect(applyEffectiveThreadId({ id: 't1', resourceId: 'other' } as { id: string }, 't1')).toEqual({ id: 't1' });
    });

    it('returns the thread unchanged when there is no effective id', () => {
      expect(applyEffectiveThreadId(undefined, undefined)).toBeUndefined();
      expect(applyEffectiveThreadId('t1', undefined)).toBe('t1');
    });

    it('returns the effective id when no thread was provided', () => {
      expect(applyEffectiveThreadId(undefined, 'ctx-thread')).toBe('ctx-thread');
    });
  });

  describe('well-formed agent memory IDs (#31726)', () => {
    const loneHigh = String.fromCharCode(0xd83d);
    const loneLow = String.fromCharCode(0xde00);
    const astral = '😀';

    const getters = [
      {
        name: 'getEffectiveResourceId',
        field: 'resourceId' as const,
        key: MASTRA_RESOURCE_ID_KEY,
        call: getEffectiveResourceId,
      },
      {
        name: 'getEffectiveThreadId',
        field: 'threadId' as const,
        key: MASTRA_THREAD_ID_KEY,
        call: getEffectiveThreadId,
      },
    ];

    // String labels keep the generated test titles readable; `it.each` renders the
    // raw tuple entry, so a getter object would print as its own source.
    const malformedCases = getters.flatMap(getter =>
      (
        [
          ['high', loneHigh],
          ['low', loneLow],
        ] as const
      ).map(
        ([kindLabel, surrogate]) =>
          [`${getter.name}, client ${getter.field}, ${kindLabel}`, getter, surrogate] as const,
      ),
    );

    it.each(malformedCases)('%s surrogate is rejected before returning', (_label, { name, field, call }, surrogate) => {
      const malformed = `${field}${surrogate}-x`;
      let thrown: any;
      try {
        call(new RequestContext(), malformed);
      } catch (error) {
        thrown = error;
      }

      expect(thrown, `${name} should reject the malformed ${field}`).toMatchObject({
        id: 'AGENT_MEMORY_ID_INVALID',
        domain: 'AGENT',
        category: 'USER',
        details: { status: 400, field },
      });
      expect(thrown.message).toContain(field);
      expect(thrown.message).not.toContain(surrogate);
    });

    it.each(malformedCases)(
      '%s surrogate is rejected in the reserved request-context value',
      (_label, { field, key, call }, surrogate) => {
        const malformed = `${field}${surrogate}-x`;
        const requestContext = new RequestContext([[key, malformed]]);

        expect(() => call(requestContext, 'valid-client-value')).toThrow(
          expect.objectContaining({
            id: 'AGENT_MEMORY_ID_INVALID',
            domain: 'AGENT',
            category: 'USER',
            details: { status: 400, field },
          }),
        );
      },
    );

    it.each(getters.map(getter => [getter.name, getter] as const))(
      '%s keeps reserved-context precedence: a malformed client value shadowed by a well-formed reserved value is ignored',
      (_name, { field, key, call }) => {
        const requestContext = new RequestContext([[key, `context-${field}`]]);
        expect(call(requestContext, `${field}${loneHigh}-client`)).toBe(`context-${field}`);
      },
    );

    it.each(getters.map(getter => [getter.name, getter] as const))(
      '%s preserves a well-formed non-BMP value byte-for-byte',
      (_name, { field, key, call }) => {
        const identity = `${field}-${astral}-🎯`;
        expect(call(new RequestContext(), identity)).toBe(identity);
        expect(call(new RequestContext([[key, identity]]), 'ignored')).toBe(identity);
      },
    );

    it.each(getters.map(getter => [getter.name, getter] as const))(
      '%s treats undefined as a no-op',
      (_name, { call }) => {
        expect(call(undefined, undefined)).toBeUndefined();
        expect(call(new RequestContext(), undefined)).toBeUndefined();
      },
    );
  });
});
