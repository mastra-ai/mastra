import { describe, expect, it } from 'vitest'
import { computePageHash } from '../cache-manager'

function makePage(assets: string, body = '<article><h1>Title</h1><p>Hello</p></article>'): string {
  return `<!doctype html><html><head><title>Title | Mastra Docs</title>${assets}</head><body>${body}</body></html>`
}

describe('computePageHash', () => {
  it('ignores script, style, and link tags', () => {
    const first = makePage(
      '<link rel="stylesheet" href="/assets/css/styles.930f0447.css"><script src="/assets/js/main.35abb18d.js" defer></script>',
    )
    const second = makePage(
      '<link rel="stylesheet" href="/assets/css/styles.11111111.css"><script src="/assets/js/main.8641f0da.js" defer></script><style>.a{color:red}</style>',
    )

    expect(computePageHash(second)).toBe(computePageHash(first))
  })

  it('ignores inline scripts and injected alternate links', () => {
    const html = makePage('<script>window.__docusaurus={route:"/docs"}</script>')
    const withLink = makePage('<link rel="alternate" type="text/markdown" href="https://mastra.ai/docs.md">')

    expect(computePageHash(withLink)).toBe(computePageHash(html))
  })

  it('changes when the rendered content changes', () => {
    const first = makePage('', '<article><h1>Title</h1><p>Hello</p></article>')
    const second = makePage('', '<article><h1>Title</h1><p>Changed</p></article>')

    expect(computePageHash(second)).not.toBe(computePageHash(first))
  })

  it('changes when page metadata changes', () => {
    const first = makePage('')
    const second = first.replace('<title>Title | Mastra Docs</title>', '<title>Other | Mastra Docs</title>')

    expect(computePageHash(second)).not.toBe(computePageHash(first))
  })
})
