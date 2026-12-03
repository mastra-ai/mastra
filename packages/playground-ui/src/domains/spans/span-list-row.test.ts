import { describe, expect, it } from 'vitest';
import { makeSpan } from './__tests__/fixtures/spans';
import { spanToListRow, toolInputSummary } from './span-list-row';

describe('toolInputSummary', () => {
  it('names the tool and its first argument', () => {
    expect(toolInputSummary('view', '{"path":"src/run.ts","offset":871,"limit":32}')).toBe('view: src/run.ts');
  });

  it('reads the first argument off a preview cut mid-way', () => {
    expect(toolInputSummary('execute_command', '{"command":"python3 - <<\'PY\'\\nimport json\\nfor p in…')).toBe(
      "execute_command: python3 - <<'PY' import json for p in…",
    );
  });

  it('keeps a non-string first argument', () => {
    expect(toolInputSummary('sleep', '{"ms":250}')).toBe('sleep: 250');
  });

  it('keeps a cut preview whole when its first argument is an array', () => {
    const preview = '{"paths":["a.ts","b.ts"],"content":"export const x = 1;\\nexport…';
    expect(toolInputSummary('write', preview)).toBe(preview);
  });

  it('keeps a cut preview whole when its first argument is an object', () => {
    const preview = '{"options":{"depth":2,"follow":true},"query":"select * from spans where…';
    expect(toolInputSummary('search', preview)).toBe(preview);
  });

  it('reads a complete path ending in a backslash when a later field is cut', () => {
    expect(toolInputSummary('write', '{"path":"C:\\\\","content":"export const x = 1;\\nexport…')).toBe('write: C:\\');
  });

  it('drops a dangling escape at the cut', () => {
    expect(toolInputSummary('execute_command', '{"command":"echo done\\')).toBe('execute_command: echo done');
  });

  it('keeps the preview when a number is cut short', () => {
    expect(toolInputSummary('sleep', '{"ms":25')).toBe('{"ms":25');
  });

  it('still summarizes a complete compound first argument', () => {
    expect(toolInputSummary('write', '{"paths":["a.ts","b.ts"],"mode":"w"}')).toBe('write: ["a.ts","b.ts"]');
  });

  it('leaves a preview that is not an object alone', () => {
    expect(toolInputSummary('echo', 'hello')).toBe('hello');
    expect(toolInputSummary('echo', undefined)).toBeUndefined();
  });
});

describe('spanToListRow', () => {
  const span = makeSpan({
    traceId: 't1',
    spanId: 's1',
    parentSpanId: 'p1',
    name: "tool: 'view'",
    spanType: 'tool_call',
    entityType: 'tool',
    entityId: 'view',
    entityName: 'view',
    inputPreview: '{"path":"src/run.ts"}',
    outputPreview: 'file contents',
    startedAt: '2026-11-20T00:00:00.000Z',
  });

  it('summarizes a tool span instead of showing its JSON', () => {
    const row = spanToListRow(span);
    expect(row.inputPreview).toBe('view: src/run.ts');
    expect(row.outputPreview).toBe('file contents');
  });

  it('keeps every key of an object output', () => {
    const output = '{"success":false,"error":"File not found"}';
    expect(spanToListRow({ ...span, outputPreview: output }).outputPreview).toBe(output);
  });

  it('leaves other spans as they are', () => {
    const row = spanToListRow({ ...span, spanType: 'model_generation', inputPreview: '{"a":1}' });
    expect(row.inputPreview).toBe('{"a":1}');
  });
});
