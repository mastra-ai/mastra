// Converts a share of the uncached HTML pages to markdown for the llms-txt plugin.
// Loaded through tsx so the worker can import the TypeScript conversion pipeline.
import { parentPort, workerData } from 'worker_threads'
import { processHtml } from './html-processor'
import type { ResolvedOptions } from './options'

interface ConversionPage {
  position: number
  route: string
  html: string
}

type ConversionOutcome = { llmsTxt: string; title: string } | { error: string }

async function main() {
  const { pages, options } = workerData as { pages: ConversionPage[]; options: ResolvedOptions }
  const results: Array<{ position: number; outcome: ConversionOutcome }> = []
  for (const page of pages) {
    try {
      const { llmsTxt, metadata } = await processHtml(page.html, page.route, options)
      results.push({ position: page.position, outcome: { llmsTxt, title: metadata.title } })
    } catch (error) {
      results.push({
        position: page.position,
        outcome: { error: error instanceof Error ? error.message : String(error) },
      })
    }
  }
  parentPort?.postMessage(results)
}

main()
