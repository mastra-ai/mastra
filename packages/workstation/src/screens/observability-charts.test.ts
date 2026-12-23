import { stripVTControlCharacters } from 'node:util';
import type { PlatformSpanSummary } from '@mastra/platform';
import { describe, expect, it } from 'vitest';
import { themes } from '../theme.js';
import { timeSplit, traceBounds, traceRibbon } from './observability-charts.js';

const base = Date.parse('2026-12-17T12:00:00.000Z');

function span(spanId: string, parentSpanId: string | null, spanType: string, name: string, from: number, ms: number) {
  return {
    traceId: 't',
    spanId,
    parentSpanId,
    name,
    spanType,
    isEvent: false,
    startedAt: new Date(base + from).toISOString(),
    endedAt: new Date(base + from + ms).toISOString(),
    durationMs: ms,
    status: 'success',
    error: null,
    entityType: null,
    entityId: null,
    entityName: null,
  } satisfies PlatformSpanSummary;
}

const plain = (lines: string[]) => lines.map(line => stripVTControlCharacters(line));

describe('timeSplit', () => {
  it('gives each instant to the most specific child running then, so the parts add up to the span', () => {
    // A processor wraps the whole 10s run, a model call runs inside it, and a tool after the model.
    const root = span('root', null, 'agent_run', 'agent run', 0, 10_000);
    const children = [
      span('proc', 'root', 'processor_run', 'output processor', 0, 9_000),
      span('llm', 'root', 'model_generation', 'llm: gpt', 1_000, 5_000),
      span('tool', 'root', 'tool_call', 'tool: lookup', 6_000, 2_000),
    ];
    const lines = plain(timeSplit(root, children, 60, themes.dark));
    expect(lines[0]).toBe('Where the time went');
    expect(lines[1]).toMatch(/^█{24}$/);
    // model 5s, tool 2s, the processor's 2s alone, and the last second the run's own: 10s in all.
    expect(lines.slice(2).join(' ')).toBe('● model 5.0s  ● other 2.0s  ● tool 2.0s  ● itself 1.0s');
  });

  it('says nothing for a span without timed children', () => {
    expect(timeSplit(span('root', null, 'agent_run', 'agent run', 0, 1_000), [], 60, themes.dark)).toEqual([]);
  });
});

describe('traceRibbon', () => {
  it('names the slowest inference after the model call it ran in', () => {
    const spans = [
      span('root', null, 'agent_run', 'agent run', 0, 5_000),
      span('llm', 'root', 'model_generation', "llm: 'claude-opus-5-5'", 0, 5_000),
      span('step', 'llm', 'model_step', 'step: 0', 0, 4_000),
      span('inf', 'step', 'model_inference', 'inference: 0', 500, 3_000),
    ];
    expect(stripVTControlCharacters(traceRibbon(spans, traceBounds(spans), 200, themes.dark))).toContain(
      "slowest inference in 'claude-opus-5-5' 3.0s",
    );
  });
});
