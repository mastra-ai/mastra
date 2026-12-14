import { describe, expect, test } from 'vitest'
import fs from 'node:fs/promises'
import path from 'node:path'

// `output` was removed from the modern agent.generate() and agent.stream() options in v1.
// These reference pages must not document it, and must point readers to structuredOutput.
const docsRoot = path.resolve(__dirname, '../..')
const referencePages = [
  'src/content/en/reference/agents/generate.mdx',
  'src/content/en/reference/streaming/agents/stream.mdx',
]

describe.each(referencePages)('%s', page => {
  test('does not document the removed `output` option', async () => {
    const content = await fs.readFile(path.join(docsRoot, page), 'utf-8')

    expect(content).not.toMatch(/name:\s*['"]output['"]/)
  })

  test('points the structuredOutput option to the v1 migration guide', async () => {
    const content = await fs.readFile(path.join(docsRoot, page), 'utf-8')
    const structuredOutputRow = content.match(/name:\s*'structuredOutput',[\s\S]*?description:\s*'([^']*)'/)

    expect(structuredOutputRow?.[1]).toContain('structuredOutput: { schema }')
    expect(structuredOutputRow?.[1]).toContain(
      '/reference/migrations/upgrade-to-v1/agent#output-to-structuredoutputschema',
    )
  })
})
