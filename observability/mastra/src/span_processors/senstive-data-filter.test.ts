import type { TracingEvent, ObservabilityExporter } from '@mastra/core/observability';
import { SpanType, SamplingStrategyType } from '@mastra/core/observability';
import { RequestContext } from '@mastra/core/request-context';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DefaultObservabilityInstance } from '../instances';
import { SensitiveDataFilter } from './sensitive-data-filter';

// Test exporter for capturing events
class TestExporter implements ObservabilityExporter {
  name = 'test-exporter';
  events: TracingEvent[] = [];

  async exportTracingEvent(event: TracingEvent): Promise<void> {
    this.events.push(event);
  }

  async flush(): Promise<void> {
    // no-op
  }

  async shutdown(): Promise<void> {
    // no-op
  }

  reset(): void {
    this.events = [];
  }
}

describe('Tracing', () => {
  let testExporter: TestExporter;

  beforeEach(() => {
    vi.resetAllMocks();

    // Reset test exporter
    testExporter = new TestExporter();
  });

  describe('Sensitive Data Filtering', () => {
    describe('SensitiveDataFilter Processor', () => {
      describe('JSON candidates', () => {
        const markers = [
          '[MaxDepth]',
          '[Circular]',
          '[Circular Reference]',
          '[Function]',
          '[Symbol(x)]',
          '[REDACTED]',
          '[APIKEY_1]',
          '{invalid}',
        ];

        it.each(markers)('preserves %s without attempting JSON parsing across all fields', marker => {
          const value = { plain: marker, wrapped: ` \t${marker}\r\n` };
          const span = new DefaultObservabilityInstance({ name: 'candidates', serviceName: 'test' }).startSpan({
            type: SpanType.AGENT_RUN,
            name: 'test',
          });
          Object.assign(span, {
            attributes: value,
            metadata: value,
            input: value,
            output: value,
            errorInfo: value,
            requestContext: value,
          });
          const parse = vi.spyOn(JSON, 'parse');
          try {
            new SensitiveDataFilter().process(span);
            expect(parse.mock.calls.filter(([text]) => text === marker || text === value.wrapped)).toHaveLength(0);
          } finally {
            parse.mockRestore();
          }
          for (const field of ['attributes', 'metadata', 'input', 'output', 'errorInfo', 'requestContext'] as const) {
            expect(span[field]).toEqual(value);
          }
        });

        it('does not parse 10,000 serialization markers', () => {
          const input = Array.from({ length: 10_000 }, () => '[MaxDepth]');
          const span = new DefaultObservabilityInstance({ name: 'candidates', serviceName: 'test' }).startSpan({
            type: SpanType.AGENT_RUN,
            name: 'test',
          });
          span.input = input;
          const parse = vi.spyOn(JSON, 'parse');
          try {
            new SensitiveDataFilter().process(span);
            expect(parse.mock.calls.filter(([text]) => text === '[MaxDepth]')).toHaveLength(0);
          } finally {
            parse.mockRestore();
          }
          expect(span.input).toEqual(input);
          expect(input.every(value => value === '[MaxDepth]')).toBe(true);
        });

        const firstValues = [
          {},
          [],
          'text',
          -1,
          ...Array.from({ length: 10 }, (_, i) => i),
          0.5,
          1e21,
          true,
          false,
          null,
        ];
        it.each(['full', 'partial', 'indexed'] as const)(
          'redacts every valid first token with %s redaction',
          redactionStyle => {
            const processor = new SensitiveDataFilter({ redactionStyle });
            const expected =
              redactionStyle === 'full' ? '[REDACTED]' : redactionStyle === 'partial' ? 'sec…123' : '[PASSWORD_1]';
            const span = new DefaultObservabilityInstance({ name: 'candidates', serviceName: 'test' }).startSpan({
              type: SpanType.AGENT_RUN,
              name: 'test',
            });
            for (const whitespace of ['', ' ', '\t', '\r', '\n', ' \t\r\n']) {
              for (const first of firstValues) {
                span.input = `${whitespace}[${whitespace}${JSON.stringify(first)},{"password":"secret123"}]${whitespace}`;
                processor.process(span);
                expect(JSON.parse(span.input)).toEqual([first, { password: expected }]);
                processor.process(span);
                expect(JSON.parse(span.input)).toEqual([first, { password: expected }]);
              }
              span.input = `${whitespace}{${whitespace}"pass\\u0077ord":"secret123","nested":${JSON.stringify('{"password":"secret123"}')}}${whitespace}`;
              processor.process(span);
              expect(JSON.parse(span.input)).toEqual({
                password: expected,
                nested: JSON.stringify({ password: expected }),
              });
              for (const [open, close] of [
                ['{', '}'],
                ['[', ']'],
              ]) {
                span.input = `${whitespace}${open}${whitespace}${close}${whitespace}`;
                processor.process(span);
                expect(span.input).toBe(open + close);
              }
            }
          },
        );

        it.each([
          '[',
          '{',
          '[ ',
          '{ ',
          '[undefined]',
          '{unquoted:1}',
          '[true,]',
          '{"password":',
          '[1,',
          '[\u00a0{"password":"secret123"}]',
          '\u00a0{"password":"secret123"}',
          '{"password":"secret123"}\u00a0',
          'ordinary',
          'true',
          '123',
          '"text"',
        ])('preserves malformed or scalar input %j', input => {
          const span = new DefaultObservabilityInstance({ name: 'candidates', serviceName: 'test' }).startSpan({
            type: SpanType.AGENT_RUN,
            name: 'test',
          });
          span.input = input;
          new SensitiveDataFilter().process(span);
          expect(span.input).toBe(input);
        });
      });
      it('redacts sensitive keys inside a provider error body recorded as an object', () => {
        const mockSpan = {
          id: 'test-span-err',
          name: 'test-span',
          type: SpanType.AGENT_RUN,
          startTime: new Date(),
          traceId: 'trace-123',
          trace: { traceId: 'trace-123' } as any,
          errorInfo: {
            message: 'Unauthorized',
            name: 'AI_APICallError',
            details: {
              statusCode: 401,
              responseBody: { error: { message: 'bad key', api_key: 'sk-live-123' } },
            },
          },
          observabilityInstance: {} as any,
          end: () => {},
          error: () => {},
          update: () => {},
          createChildSpan: () => ({}) as any,
        } as any;

        const filtered = new SensitiveDataFilter().process(mockSpan);

        expect(filtered!.errorInfo?.details?.responseBody).toEqual({
          error: { message: 'bad key', api_key: '[REDACTED]' },
        });
      });

      it('should redact default sensitive fields (case-insensitive)', () => {
        const processor = new SensitiveDataFilter();

        const mockSpan = {
          id: 'test-span-1',
          name: 'test-span',
          type: SpanType.AGENT_RUN,
          startTime: new Date(),
          traceId: 'trace-123',
          trace: { traceId: 'trace-123' } as any,
          attributes: {
            agentId: 'agent-123',
            password: 'secret123', // Should be redacted
            Token: 'bearer-token', // Should be redacted (case insensitive)
            SECRET: 'top-secret', // Should be redacted (case insensitive)
            apiKey: 'api-key-456', // Should be redacted
            secretKey: 'secret-key-789', // Should be redacted
            accessKey: 'access-key-012', // Should be redacted
            key: 'zapping-rules', // Should NOT be redacted (a bare "key" is usually data, not a credential)
            AUTHORIZATION: 'Basic xyz', // Should be redacted (case insensitive)
            sessionId: 'session-789', // Should NOT be redacted (sessionId doesn't match sensitive patterns)
            normalField: 'visible-data', // Should NOT be redacted
          },
          observabilityInstance: {} as any,
          end: () => {},
          error: () => {},
          update: () => {},
          createChildSpan: () => ({}) as any,
        } as any;

        const filtered = processor.process(mockSpan);
        expect(filtered).not.toBeNull();

        const attributes = filtered!.attributes;

        // Check that sensitive fields are redacted
        expect(attributes?.['password']).toBe('[REDACTED]');
        expect(attributes?.['Token']).toBe('[REDACTED]');
        expect(attributes?.['SECRET']).toBe('[REDACTED]');
        expect(attributes?.['apiKey']).toBe('[REDACTED]');
        expect(attributes?.['secretKey']).toBe('[REDACTED]');
        expect(attributes?.['accessKey']).toBe('[REDACTED]');
        expect(attributes?.['AUTHORIZATION']).toBe('[REDACTED]');

        // Check that normal fields are visible
        expect(attributes?.['normalField']).toBe('visible-data');
        expect(attributes?.['key']).toBe('zapping-rules');
        expect(attributes?.['agentId']).toBe('agent-123'); // agentId is part of AgentRunMetadata
        expect(attributes?.['sessionId']).toBe('session-789'); // sessionId should not be redacted
      });

      it('should NOT redact fields like inputTokens and outputTokens', () => {
        const processor = new SensitiveDataFilter();

        const mockSpan = {
          id: 'test-span-1',
          name: 'test-span',
          type: SpanType.MODEL_GENERATION,
          startTime: new Date(),
          traceId: 'trace-123',
          trace: { traceId: 'trace-123' } as any,
          attributes: {
            model: 'gpt-4',
            inputTokens: 100, // Should NOT be redacted (normalizes to "inputtokens", not "token")
            outputTokens: 50, // Should NOT be redacted (normalizes to "outputtokens")
            input_tokens: 100, // Should NOT be redacted (normalizes to "inputtokens")
            output_tokens: 50, // Should NOT be redacted (normalizes to "outputtokens")
            token: 'auth-token-123', // Should be redacted (normalizes to "token")
            authToken: 'bearer-456', // Should NOT be redacted (normalizes to "authtoken", not "token")
            api_key: 'sk-123456', // Should be redacted (normalizes to "apikey")
            apikey: 'test-key', // Should be redacted (normalizes to "apikey")
            keyword: 'search-term', // Should NOT be redacted (normalizes to "keyword", not "key")
            keystone: 'architecture', // Should NOT be redacted (normalizes to "keystone", not "key")
            monkey: 'business', // Should NOT be redacted (normalizes to "monkey", not "key")
          },
          observabilityInstance: {} as any,
          end: () => {},
          error: () => {},
          update: () => {},
          createChildSpan: () => ({}) as any,
        } as any;

        const filtered = processor.process(mockSpan);
        expect(filtered).not.toBeNull();

        const attributes = filtered!.attributes;

        // Check that token-related metrics are NOT redacted
        expect(attributes?.['inputTokens']).toBe(100);
        expect(attributes?.['outputTokens']).toBe(50);
        expect(attributes?.['input_tokens']).toBe(100);
        expect(attributes?.['output_tokens']).toBe(50);

        // Check that fields that don't exactly match after normalization are NOT redacted
        expect(attributes?.['authToken']).toBe('bearer-456');
        expect(attributes?.['keyword']).toBe('search-term');
        expect(attributes?.['keystone']).toBe('architecture');
        expect(attributes?.['monkey']).toBe('business');

        // Check that exact matches after normalization ARE redacted
        expect(attributes?.['token']).toBe('[REDACTED]');
        expect(attributes?.['apikey']).toBe('[REDACTED]');
        expect(attributes?.['api_key']).toBe('[REDACTED]'); // api_key normalizes to apikey

        // Check other fields
        expect(attributes?.['model']).toBe('gpt-4');
      });

      it('should allow custom sensitive fields', () => {
        const processor = new SensitiveDataFilter({ sensitiveFields: ['customSecret', 'internalId'] });

        const mockSpan = {
          id: 'test-span-1',
          name: 'test-span',
          type: SpanType.AGENT_RUN,
          startTime: new Date(),
          traceId: 'trace-123',
          trace: { traceId: 'trace-123' } as any,
          attributes: {
            agentId: 'agent-123',
            password: 'should-be-visible', // NOT in custom list
            customSecret: 'should-be-hidden', // In custom list
            InternalId: 'should-be-hidden', // In custom list (case insensitive)
            publicData: 'visible-data',
          },
          observabilityInstance: {} as any,
          end: () => {},
          error: () => {},
          update: () => {},
          createChildSpan: () => ({}) as any,
        } as any;

        const filtered = processor.process(mockSpan);
        const attributes = filtered!.attributes;

        // Custom fields should be redacted
        expect(attributes?.['customSecret']).toBe('[REDACTED]');
        expect(attributes?.['InternalId']).toBe('[REDACTED]');

        // Default sensitive fields should be visible (not in custom list)
        expect(attributes?.['password']).toBe('should-be-visible');
        expect(attributes?.['publicData']).toBe('visible-data');
        expect(attributes?.['agentId']).toBe('agent-123'); // agentId is part of AgentRunMetadata
      });

      it('should recursively filter nested sensitive fields', () => {
        const processor = new SensitiveDataFilter();

        const mockSpan = {
          id: 'test-span-1',
          name: 'test-span',
          type: SpanType.MODEL_GENERATION,
          startTime: new Date(),
          traceId: 'trace-123',
          trace: { traceId: 'trace-123' } as any,
          attributes: {
            model: 'gpt-4',
            apiKey: 'top-level-secret', // Should be redacted (top-level)
            config: {
              apiKey: 'nested-secret', // Should be redacted (nested)
              temperature: 0.7,
              auth: {
                token: 'deeply-nested-secret', // Whole object should be redacted
                userId: 'user123',
              },
            },
            headers: {
              'Content-Type': 'application/json',
              Authorization: 'Bearer xyz', // Should be redacted (nested)
            },
            results: [
              { id: 1, secret: 'array-secret', data: 'visible' }, // Should redact 'secret' in array
              { id: 2, password: 'array-password', value: 42 }, // Should redact 'password' in array
            ],
          },
          observabilityInstance: {} as any,
          end: () => {},
          error: () => {},
          update: () => {},
          createChildSpan: () => ({}) as any,
        } as any;

        const filtered = processor.process(mockSpan);
        const attributes = filtered!.attributes;

        // All sensitive fields should be redacted at any level
        expect(attributes?.['apiKey']).toBe('[REDACTED]');
        expect(attributes?.['config']['apiKey']).toBe('[REDACTED]');
        expect(attributes?.['config']['auth']).toBe('[REDACTED]');
        expect(attributes?.['headers']['Authorization']).toBe('[REDACTED]');
        expect(attributes?.['results'][0]['secret']).toBe('[REDACTED]');
        expect(attributes?.['results'][1]['password']).toBe('[REDACTED]');

        // Non-sensitive fields should be visible
        expect(attributes?.['model']).toBe('gpt-4');
        expect(attributes?.['config']['temperature']).toBe(0.7);
        expect(attributes?.['headers']['Content-Type']).toBe('application/json');
        expect(attributes?.['results'][0]['data']).toBe('visible');
        expect(attributes?.['results'][1]['value']).toBe(42);
      });

      it('redacts object and array values under a sensitive key in every style', () => {
        for (const redactionStyle of ['full', 'partial', 'indexed'] as const) {
          const span = {
            id: 'span-obj',
            name: 'test-span',
            type: SpanType.MODEL_GENERATION,
            startTime: new Date(),
            traceId: 'trace-obj',
            trace: { traceId: 'trace-obj' } as any,
            attributes: {
              secret: { value: 'raw-secret', nested: { more: 'raw' } },
              credential: ['raw-1', 'raw-2'],
            },
            observabilityInstance: {} as any,
            end: () => {},
            error: () => {},
            update: () => {},
            createChildSpan: () => ({}) as any,
          } as any;

          const attributes = new SensitiveDataFilter({ redactionStyle }).process(span)!.attributes as any;

          expect(attributes.secret).toBe('[REDACTED]');
          expect(attributes.credential).toBe('[REDACTED]');
          expect(JSON.stringify(attributes)).not.toContain('raw');
        }
      });

      it('should redact structured data in JSON strings', () => {
        const processor = new SensitiveDataFilter({
          sensitiveFields: ['fullName', 'email'],
        });

        // Test case that reproduces GitHub issue #9846
        // Where tool outputs get serialized as JSON strings in MODEL_STEP spans
        const mockSpan = {
          id: 'model-step-span',
          name: 'model step',
          type: SpanType.MODEL_STEP,
          startTime: new Date(),
          traceId: 'trace-9846',
          trace: { traceId: 'trace-9846' } as any,
          attributes: {},
          input: {
            messages: [
              {
                role: 'user',
                content: 'get user info for 32ddf',
              },
              {
                role: 'assistant',
                content: null,
                tool_calls: [
                  { id: 'call1', type: 'function', function: { name: 'getUserInfo', arguments: '{"id":"32ddf"}' } },
                ],
              },
              {
                role: 'tool',
                tool_call_id: 'call1',
                content: JSON.stringify({
                  fullName: 'John Doe',
                  email: 'john@email.com',
                  id: '32ddf',
                }),
              },
            ],
          },
          observabilityInstance: {} as any,
          end: () => {},
          error: () => {},
          update: () => {},
          createChildSpan: () => ({}) as any,
        } as any;

        const filtered = processor.process(mockSpan);
        const input = filtered!.input as any;

        // The tool message content should have structured data redacted
        const toolMessage = input?.messages[2];
        const parsedContent = JSON.parse(toolMessage.content);

        // Sensitive fields should be redacted even when in JSON strings
        expect(parsedContent.fullName).toBe('[REDACTED]');
        expect(parsedContent.email).toBe('[REDACTED]');

        // Non-sensitive fields should remain
        expect(parsedContent.id).toBe('32ddf');
      });

      it('should handle invalid JSON strings gracefully', () => {
        const processor = new SensitiveDataFilter({
          sensitiveFields: ['email'],
        });

        const mockSpan = {
          id: 'model-step-span',
          name: 'model step',
          type: SpanType.MODEL_STEP,
          startTime: new Date(),
          traceId: 'trace-9846',
          trace: { traceId: 'trace-9846' } as any,
          attributes: {},
          input: {
            messages: [
              {
                role: 'tool',
                content: '{ email": "test@test.com" }',
              },
            ],
          },
          observabilityInstance: {} as any,
          end: () => {},
          error: () => {},
          update: () => {},
          createChildSpan: () => ({}) as any,
        } as any;

        const filtered = processor.process(mockSpan);
        const input = filtered!.input as any;

        // Invalid JSON should pass through unchanged
        expect(input.messages[0].content).toBe('{ email": "test@test.com" }');
      });

      it('should preserve Date objects in attributes', () => {
        const processor = new SensitiveDataFilter();
        const testDate = new Date('2024-01-15T10:00:00.000Z');

        const mockSpan = {
          id: 'test-span-1',
          name: 'model-generation',
          type: SpanType.MODEL_GENERATION,
          startTime: new Date(),
          traceId: 'trace-123',
          trace: { traceId: 'trace-123' } as any,
          attributes: {
            model: 'gpt-4',
            completionStartTime: testDate,
            nestedConfig: {
              createdAt: new Date('2024-01-01'),
              updatedAt: new Date(),
            },
          },
          observabilityInstance: {} as any,
          end: () => {},
          error: () => {},
          update: () => {},
          createChildSpan: () => ({}) as any,
        } as any;

        const filtered = processor.process(mockSpan);
        const attributes = filtered!.attributes;

        // Date objects should be preserved, not converted to {}
        expect(attributes?.completionStartTime).toBeInstanceOf(Date);
        expect(attributes?.completionStartTime.getTime()).toBe(testDate.getTime());
        expect(attributes?.nestedConfig?.createdAt).toBeInstanceOf(Date);
        expect(attributes?.nestedConfig?.updatedAt).toBeInstanceOf(Date);

        // Other fields should still work
        expect(attributes?.model).toBe('gpt-4');
      });

      it('should handle circular references', () => {
        const processor = new SensitiveDataFilter();

        // Create circular reference
        const circularObj: any = {
          name: 'test',
          apiKey: 'should-be-redacted',
        };
        circularObj.self = circularObj;

        const mockSpan = {
          id: 'test-span-1',
          name: 'test-span',
          type: SpanType.AGENT_RUN,
          startTime: new Date(),
          traceId: 'trace-123',
          trace: { traceId: 'trace-123' } as any,
          attributes: circularObj,
          observabilityInstance: {} as any,
          end: () => {},
          error: () => {},
          update: () => {},
          createChildSpan: () => ({}) as any,
        } as any;

        const filtered = processor.process(mockSpan);
        expect(filtered).not.toBeNull();

        const attributes = filtered!.attributes as any;
        expect(attributes?.['apiKey']).toBe('[REDACTED]');
        expect(attributes?.['self']).toBe('[Circular Reference]');
        expect(attributes?.['name']).toBe('test');
      });

      it('should return heavily redacted content on filtering error', () => {
        const processor = new SensitiveDataFilter();

        // Create a problematic object that will cause JSON serialization issues
        // This can trigger errors in the deepFilter process
        const problematic: any = {};
        Object.defineProperty(problematic, 'badProp', {
          get() {
            throw new Error('Property access error');
          },
          enumerable: true,
        });

        const mockSpan = {
          id: 'test-span-1',
          name: 'test-span',
          type: SpanType.AGENT_RUN,
          startTime: new Date(),
          traceId: 'trace-123',
          trace: { traceId: 'trace-123' } as any,
          attributes: {
            agentId: 'agent-123',
            sensitiveData: 'this-should-not-be-visible',
            problematicObject: problematic,
          },
          observabilityInstance: {} as any,
          end: () => {},
          error: () => {},
          update: () => {},
          createChildSpan: () => ({}) as any,
        } as any;

        const filtered = processor.process(mockSpan);
        expect(filtered).not.toBeNull();

        const attributes = filtered!.attributes as any;
        expect(attributes?.['error']).toStrictEqual({ processor: 'sensitive-data-filter' });

        // Should NOT contain the original sensitive data
        expect(attributes?.['agentId']).toBeUndefined();
        expect(attributes?.['sensitiveData']).toBeUndefined();
        expect(attributes?.['problematicObject']).toBeUndefined();
      });

      it('should redact sensitive fields in requestContext', () => {
        const processor = new SensitiveDataFilter({ sensitiveFields: ['apiToken'] });

        const mockSpan = {
          id: 'test-span-request-context',
          name: 'test-span',
          type: SpanType.AGENT_RUN,
          startTime: new Date(),
          traceId: 'trace-123',
          trace: { traceId: 'trace-123' } as any,
          attributes: { agentId: 'agent-123' },
          requestContext: {
            apiToken: 'live-token', // Should be redacted
            tenantId: 'tenant-1', // Should NOT be redacted
            user: { id: 'user-1', apiToken: 'live-token' }, // Nested key should be redacted
          },
          observabilityInstance: {} as any,
          end: () => {},
          error: () => {},
          update: () => {},
          createChildSpan: () => ({}) as any,
        } as any;

        const filtered = processor.process(mockSpan);
        expect(filtered).not.toBeNull();

        const requestContext = filtered!.requestContext as any;
        expect(requestContext?.['apiToken']).toBe('[REDACTED]');
        expect(requestContext?.['tenantId']).toBe('tenant-1');
        expect(requestContext?.['user']?.['id']).toBe('user-1');
        expect(requestContext?.['user']?.['apiToken']).toBe('[REDACTED]');
      });
    });

    describe('indexed redaction style', () => {
      const makeSpan = (traceId: string, fields: { attributes?: any; input?: any }) =>
        ({
          id: `span-${traceId}`,
          name: 'test-span',
          type: SpanType.AGENT_RUN,
          startTime: new Date(),
          traceId,
          trace: { traceId } as any,
          attributes: fields.attributes ?? {},
          input: fields.input,
          observabilityInstance: {} as any,
          end: () => {},
          error: () => {},
          update: () => {},
          createChildSpan: () => ({}) as any,
        }) as any;

      it('should assign stable indexed tokens per unique value', () => {
        const processor = new SensitiveDataFilter({ redactionStyle: 'indexed' });

        const span = makeSpan('trace-1', {
          attributes: {
            apiKey: 'sk-first',
            config: { apiKey: 'sk-first', backupKey: 'unrelated' },
            fallback: { api_key: 'sk-second' },
          },
        });

        const attributes = processor.process(span)!.attributes as any;

        // Same value gets the same token, distinct values get distinct indexes
        expect(attributes.apiKey).toBe('[APIKEY_1]');
        expect(attributes.config.apiKey).toBe('[APIKEY_1]');
        expect(attributes.fallback.api_key).toBe('[APIKEY_2]');

        // Non-sensitive fields are untouched
        expect(attributes.config.backupKey).toBe('unrelated');
      });

      it('should reuse the token when the same value appears under different field names', () => {
        const processor = new SensitiveDataFilter({ redactionStyle: 'indexed' });

        const span = makeSpan('trace-1', {
          attributes: {
            token: 'shared-secret',
            authorization: 'shared-secret',
            password: 'other-secret',
          },
        });

        const attributes = processor.process(span)!.attributes as any;

        // First-seen field name determines the label
        expect(attributes.token).toBe('[TOKEN_1]');
        expect(attributes.authorization).toBe('[TOKEN_1]');
        expect(attributes.password).toBe('[PASSWORD_1]');
      });

      it('should keep tokens consistent across spans of the same trace', () => {
        const processor = new SensitiveDataFilter({ redactionStyle: 'indexed' });

        const first = processor.process(makeSpan('trace-1', { attributes: { apiKey: 'sk-first' } }))!;
        const second = processor.process(
          makeSpan('trace-1', { attributes: { apiKey: 'sk-first', secret: 'sk-second' } }),
        )!;

        expect((first.attributes as any).apiKey).toBe('[APIKEY_1]');
        expect((second.attributes as any).apiKey).toBe('[APIKEY_1]');
        expect((second.attributes as any).secret).toBe('[SECRET_1]');
      });

      it('should keep the same token when a span is processed again', () => {
        const processor = new SensitiveDataFilter({ redactionStyle: 'indexed' });

        const span = makeSpan('trace-1', {
          attributes: { apiKey: 'sk-live', nested: { password: 'hunter2' } },
          input: JSON.stringify({ token: 'sk-live' }),
        });

        processor.process(span);
        const again = processor.process(span)!;

        expect((again.attributes as any).apiKey).toBe('[APIKEY_1]');
        expect((again.attributes as any).nested.password).toBe('[PASSWORD_1]');
        expect(JSON.parse(again.input as string).token).toBe('[APIKEY_1]');

        const sibling = processor.process(makeSpan('trace-1', { attributes: { apiKey: 'sk-live' } }))!;
        expect((sibling.attributes as any).apiKey).toBe('[APIKEY_1]');
      });

      it('should number tokens independently per trace', () => {
        const processor = new SensitiveDataFilter({ redactionStyle: 'indexed' });

        const traceA = processor.process(makeSpan('trace-a', { attributes: { apiKey: 'sk-a' } }))!;
        const traceB = processor.process(makeSpan('trace-b', { attributes: { apiKey: 'sk-b' } }))!;

        // Different values in different traces both start at _1
        expect((traceA.attributes as any).apiKey).toBe('[APIKEY_1]');
        expect((traceB.attributes as any).apiKey).toBe('[APIKEY_1]');
      });

      it('should redact JSON strings with indexed tokens', () => {
        const processor = new SensitiveDataFilter({ redactionStyle: 'indexed', sensitiveFields: ['email'] });

        const span = makeSpan('trace-1', {
          input: {
            messages: [
              { role: 'tool', content: JSON.stringify({ email: 'john@email.com', id: '32ddf' }) },
              { role: 'tool', content: JSON.stringify({ email: 'john@email.com' }) },
              { role: 'tool', content: JSON.stringify({ email: 'jane@email.com' }) },
            ],
          },
        });

        const input = processor.process(span)!.input as any;

        expect(JSON.parse(input.messages[0].content)).toEqual({ email: '[EMAIL_1]', id: '32ddf' });
        expect(JSON.parse(input.messages[1].content)).toEqual({ email: '[EMAIL_1]' });
        expect(JSON.parse(input.messages[2].content)).toEqual({ email: '[EMAIL_2]' });
      });

      it('should redact non-string values with indexed tokens', () => {
        const processor = new SensitiveDataFilter({ redactionStyle: 'indexed' });

        const span = makeSpan('trace-1', {
          attributes: { ssn: 123456789, backup: { ssn: 123456789 } },
        });

        const attributes = processor.process(span)!.attributes as any;

        expect(attributes.ssn).toBe('[SSN_1]');
        expect(attributes.backup.ssn).toBe('[SSN_1]');
      });

      it('should evict the least recently used trace state once the cap is exceeded', () => {
        const processor = new SensitiveDataFilter({ redactionStyle: 'indexed' });

        processor.process(makeSpan('trace-refreshed', { attributes: { apiKey: 'sk-refreshed-1' } }));
        processor.process(makeSpan('trace-evicted', { attributes: { apiKey: 'sk-evicted-1' } }));

        // Fill the cache to exactly the 1000-trace cap
        for (let i = 0; i < 998; i++) {
          processor.process(makeSpan(`trace-flood-${i}`, { attributes: { apiKey: `sk-flood-${i}` } }));
        }

        // Refresh the oldest trace so LRU order differs from insertion (FIFO) order
        processor.process(makeSpan('trace-refreshed', { attributes: { apiKey: 'sk-refreshed-2' } }));

        // One more distinct trace pushes past the cap, evicting 'trace-evicted'
        processor.process(makeSpan('trace-extra', { attributes: { apiKey: 'sk-extra' } }));

        // Evicted trace starts a fresh mapping: a new value restarts at _1
        const evicted = processor.process(makeSpan('trace-evicted', { attributes: { apiKey: 'sk-evicted-2' } }))!;
        expect((evicted.attributes as any).apiKey).toBe('[APIKEY_1]');

        // Refreshed trace kept its state: a third value continues at _3
        const refreshed = processor.process(makeSpan('trace-refreshed', { attributes: { apiKey: 'sk-refreshed-3' } }))!;
        expect((refreshed.attributes as any).apiKey).toBe('[APIKEY_3]');
      });

      it('should tokenize oversized values without retaining them in state', () => {
        const processor = new SensitiveDataFilter({ redactionStyle: 'indexed' });

        const bigValueA = 'a'.repeat(1024 * 1024);
        const bigValueB = 'b'.repeat(1024 * 1024);

        const first = processor.process(makeSpan('trace-1', { attributes: { apiKey: bigValueA } }))!;
        const second = processor.process(
          makeSpan('trace-1', { attributes: { apiKey: bigValueB, secret: bigValueA } }),
        )!;

        // Distinct oversized values get distinct tokens; repeats reuse the token
        expect((first.attributes as any).apiKey).toBe('[APIKEY_1]');
        expect((second.attributes as any).apiKey).toBe('[APIKEY_2]');
        expect((second.attributes as any).secret).toBe('[APIKEY_1]');

        // State keys are fixed-length digests, not the raw values
        const state = (processor as any).traceStates.get('trace-1');
        for (const key of state.tokensByValue.keys()) {
          expect(key).toHaveLength(64);
        }
      });

      it('should share tokens between requestContext and the other span fields', () => {
        const processor = new SensitiveDataFilter({ redactionStyle: 'indexed' });

        const span = makeSpan('trace-1', { attributes: { apiKey: 'sk-first' } });
        span.requestContext = { apiKey: 'sk-first', user: { apiKey: 'sk-second' } };

        const filtered = processor.process(span)!;

        // The same value maps to the same token no matter which field carries it
        expect((filtered.attributes as any).apiKey).toBe('[APIKEY_1]');
        expect((filtered.requestContext as any).apiKey).toBe('[APIKEY_1]');
        expect((filtered.requestContext as any).user.apiKey).toBe('[APIKEY_2]');
      });

      it('should fall back to the full redaction token once the per-trace value cap is reached', () => {
        const processor = new SensitiveDataFilter({ redactionStyle: 'indexed' });

        // Fill one trace to exactly the 1000-value cap
        for (let i = 0; i < 1000; i++) {
          processor.process(makeSpan('trace-1', { attributes: { apiKey: `sk-${i}` } }));
        }

        const span = processor.process(makeSpan('trace-1', { attributes: { apiKey: 'sk-overflow', secret: 'sk-0' } }))!;

        // New value beyond the cap falls back to the full token
        expect((span.attributes as any).apiKey).toBe('[REDACTED]');
        // Already-tracked values keep their assigned tokens
        expect((span.attributes as any).secret).toBe('[APIKEY_1]');
      });
    });

    describe('as part of the default config', () => {
      it('exports serializer-generated markers without parsing them on start and end', async () => {
        const tracing = new DefaultObservabilityInstance({
          serviceName: 'test-tracing',
          name: 'marker-integration',
          sampling: { type: SamplingStrategyType.ALWAYS },
          serializationOptions: { maxDepth: 5 },
          exporters: [testExporter],
          spanOutputProcessors: [new SensitiveDataFilter()],
        });
        const nested = { a: { b: { c: { d: { e: { f: { value: 'deep' } } } } } } };
        const input = { password: 'secret123', nested };
        const output = { token: 'live-token', nested };
        const requestContext = new RequestContext();
        requestContext.set('token', 'context-token');
        requestContext.set('nested', nested);
        const originalInput = structuredClone(input);
        const originalOutput = structuredClone(output);
        const parse = vi.spyOn(JSON, 'parse');
        try {
          const span = tracing.startSpan({ type: SpanType.AGENT_RUN, name: 'test-agent', input, requestContext });
          span.end({ output });
          expect(testExporter.events).toHaveLength(2);
          for (const event of testExporter.events) {
            expect(event.exportedSpan.input).toMatchObject({ password: '[REDACTED]' });
            expect(JSON.stringify(event.exportedSpan.input)).toContain('[MaxDepth]');
            expect(event.exportedSpan.requestContext).toMatchObject({ token: '[REDACTED]' });
            expect(JSON.stringify(event.exportedSpan.requestContext)).toContain('[MaxDepth]');
          }
          expect(testExporter.events[1].exportedSpan.output).toMatchObject({ token: '[REDACTED]' });
          expect(JSON.stringify(testExporter.events[1].exportedSpan.output)).toContain('[MaxDepth]');
          expect(parse.mock.calls.filter(([text]) => text === '[MaxDepth]')).toHaveLength(0);
          expect(input).toEqual(originalInput);
          expect(output).toEqual(originalOutput);
          expect(requestContext.get('nested')).toEqual(originalInput.nested);
          expect(requestContext.get('token')).toBe('context-token');
        } finally {
          parse.mockRestore();
          await tracing.shutdown();
        }
      });

      it('should keep indexed tokens stable across span events', () => {
        const tracing = new DefaultObservabilityInstance({
          serviceName: 'test-tracing',
          name: 'test-instance',
          sampling: { type: SamplingStrategyType.ALWAYS },
          exporters: [testExporter],
          spanOutputProcessors: [new SensitiveDataFilter({ redactionStyle: 'indexed' })],
        });

        const span = tracing.startSpan({
          type: SpanType.AGENT_RUN,
          name: 'test-agent',
          attributes: { apiKey: 'sk-live' } as any,
        });
        span.update({ metadata: { step: 1 } });
        const child = span.createChildSpan({
          type: SpanType.TOOL_CALL,
          name: 'test-tool',
          attributes: { apiKey: 'sk-live' } as any,
        });
        child.end();
        span.end();

        expect(testExporter.events).toHaveLength(5);
        for (const event of testExporter.events) {
          expect((event.exportedSpan.attributes as any)?.['apiKey']).toBe('[APIKEY_1]');
        }
      });

      it('should automatically filter sensitive data in default tracing', () => {
        const tracing = new DefaultObservabilityInstance({
          serviceName: 'test-tracing',
          name: 'test-instance',
          sampling: { type: SamplingStrategyType.ALWAYS },
          exporters: [testExporter],
          spanOutputProcessors: [new SensitiveDataFilter()],
        });

        const span = tracing.startSpan({
          type: SpanType.AGENT_RUN,
          name: 'test-agent',
          attributes: {
            agentId: 'agent-123',
            instructions: 'Test agent',
          },
        });

        // Update span with non-standard field that should be filtered
        span.update({ attributes: { apiKey: 'secret-key-456' } as any });

        span.end();

        // Verify events were exported (3 events: start + update + end)
        expect(testExporter.events).toHaveLength(3);

        // Check that the exported span has filtered attributes
        const startSpan = testExporter.events[0].exportedSpan;
        expect((startSpan.attributes as any)?.['agentId']).toBe('agent-123');
        expect((startSpan.attributes as any)?.['instructions']).toBe('Test agent');

        // Check the updated span for the filtered field
        const updatedSpan = testExporter.events[1].exportedSpan; // span_updated event
        expect((updatedSpan.attributes as any)?.['apiKey']).toBe('[REDACTED]');
      });

      it('should redact the request context snapshot captured on exported spans', () => {
        const tracing = new DefaultObservabilityInstance({
          serviceName: 'test-tracing',
          name: 'test-instance',
          sampling: { type: SamplingStrategyType.ALWAYS },
          exporters: [testExporter],
          spanOutputProcessors: [new SensitiveDataFilter()],
        });

        const requestContext = new RequestContext();
        requestContext.set('token', 'live-token');
        requestContext.set('tenantId', 'tenant-1');
        requestContext.set('user', { id: 'user-1', password: 'hunter2' });

        const span = tracing.startSpan({
          type: SpanType.AGENT_RUN,
          name: 'test-agent',
          attributes: { agentId: 'agent-123' },
          requestContext,
        });
        span.end();

        // The raw values never reach the exporter, on the start or the end event
        for (const event of testExporter.events) {
          const exported = event.exportedSpan.requestContext as any;
          expect(exported?.['token']).toBe('[REDACTED]');
          expect(exported?.['tenantId']).toBe('tenant-1');
          expect(exported?.['user']?.['id']).toBe('user-1');
          expect(exported?.['user']?.['password']).toBe('[REDACTED]');
        }
        expect(testExporter.events.length).toBeGreaterThan(0);
      });
    });
  });
});
