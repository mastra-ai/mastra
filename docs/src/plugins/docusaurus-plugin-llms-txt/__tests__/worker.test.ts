import { describe, expect, test } from 'vitest'
import { runConversionWorker } from '../index'
import { resolveOptions } from '../options'

describe('llms-txt conversion worker', () => {
  test('converts a page through the worker bootstrap', async () => {
    const html =
      '<!doctype html><html><head><title>Worker test</title></head><body><main><h1>Worker test</h1><p>Hello from worker.</p></main></body></html>'
    const results = await runConversionWorker(
      [{ position: 0, route: '/docs/test', html }],
      resolveOptions({ siteUrl: 'https://mastra.ai' }),
    )

    expect(results).toHaveLength(1)
    const [{ position, outcome }] = results
    expect(position).toBe(0)
    if ('error' in outcome) throw new Error(outcome.error)
    expect(outcome.title).toBe('Worker test')
    expect(outcome.llmsTxt).toContain('Hello from worker.')
  })
})
