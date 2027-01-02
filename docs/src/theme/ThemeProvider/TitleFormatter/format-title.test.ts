import { describe, expect, it } from 'vitest'
import { formatTitle } from './format-title'

const format = (title: string | undefined, pathname: string) =>
  formatTitle(
    {
      title,
      siteTitle: 'Mastra Docs',
      titleDelimiter: '|',
      plugin: { id: 'default', name: 'docusaurus-plugin-content-docs' },
      defaultFormatter: ({ title, siteTitle, titleDelimiter }) => `${title} ${titleDelimiter} ${siteTitle}`,
    },
    pathname,
  )

describe('formatTitle', () => {
  it('keeps the site title outside the platform docs', () => {
    expect(format('Agents overview | Agents', '/docs/agents/overview')).toBe('Agents overview | Agents | Mastra Docs')
    expect(format('Foo', '/docs/mastra-platformish')).toBe('Foo | Mastra Docs')
  })

  it('does not repeat "Mastra platform" on platform pages', () => {
    expect(format('Managed agents | Mastra platform', '/docs/mastra-platform/managed-agents')).toBe(
      'Managed agents | Mastra platform',
    )
  })

  it('ends other platform titles with "Mastra platform" instead of the site title', () => {
    expect(format('Overview | Gateway', '/docs/mastra-platform/gateway/overview')).toBe(
      'Overview | Gateway | Mastra platform',
    )
  })

  it('falls back to "Mastra platform" for an empty title', () => {
    expect(format(undefined, '/docs/mastra-platform')).toBe('Mastra platform')
  })
})
