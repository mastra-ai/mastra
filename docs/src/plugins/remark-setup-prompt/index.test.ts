import type { Root } from 'mdast'
import { remark } from 'remark'
import { describe, expect, it } from 'vitest'
import remarkSetupPrompt from './index'

const PAGE = '/repo/docs/src/content/en/integrations/vectors/pinecone.mdx'

function run(markdown: string, filePath = PAGE): Root {
  const tree = remark().parse(markdown)
  remarkSetupPrompt()(tree, { path: filePath })
  return tree
}

function rootSummary(tree: Root): string[] {
  return tree.children.map(node => {
    if (node.type === 'heading') return `h${node.depth}`
    if ('name' in node && typeof node.name === 'string') return `${node.type}:${node.name}`
    return node.type
  })
}

describe('remarkSetupPrompt', () => {
  it('inserts SetupPrompt before the first H2, after the intro', () => {
    const tree = run('# Pinecone\n\nIntro.\n\n## Installation\n\n## Usage\n')
    expect(rootSummary(tree)).toEqual(['h1', 'paragraph', 'mdxJsxFlowElement:SetupPrompt', 'h2', 'h2'])
  })

  it('places callouts between the intro and the first H2 before the prompt', () => {
    const tree = remark().parse('# Convex\n\nIntro.\n\nWarning stand-in.\n\n## Installation\n')
    const children: object[] = tree.children
    children.splice(2, 1, { type: 'containerDirective', name: 'warning', attributes: {}, children: [] })
    remarkSetupPrompt()(tree, { path: PAGE })
    expect(rootSummary(tree)).toEqual([
      'h1',
      'paragraph',
      'containerDirective:warning',
      'mdxJsxFlowElement:SetupPrompt',
      'h2',
    ])
  })

  it('inserts directly after the H1 when the page has no H2', () => {
    const tree = run('# Pinecone\n\nIntro.\n\n### Only an H3\n')
    expect(rootSummary(tree)).toEqual(['h1', 'mdxJsxFlowElement:SetupPrompt', 'paragraph', 'h3'])
  })

  it('ignores H2s that come before the H1', () => {
    const tree = run('## Stray\n\nimport { Thing } from "somewhere"\n\n# Pinecone\n\nIntro.\n\n## Installation\n')
    expect(rootSummary(tree)).toEqual(['h2', 'paragraph', 'h1', 'paragraph', 'mdxJsxFlowElement:SetupPrompt', 'h2'])
  })

  it('finds the first H2 after the <header> that Docusaurus wraps around the H1', () => {
    const tree = remark().parse('Intro.\n\n## Installation\n')
    const [heading] = remark().parse('# Pinecone\n').children
    const children: object[] = tree.children
    children.unshift({ type: 'mdxJsxFlowElement', name: 'header', attributes: [], children: [heading] })
    remarkSetupPrompt()(tree, { path: PAGE })
    expect(rootSummary(tree)).toEqual(['mdxJsxFlowElement:header', 'paragraph', 'mdxJsxFlowElement:SetupPrompt', 'h2'])
  })

  it('inserts nothing when there is no H1', () => {
    const tree = run('## Only an H2\n\nText.\n')
    expect(rootSummary(tree)).toEqual(['h2', 'paragraph'])
  })

  it('does not insert a second SetupPrompt when one is already placed', () => {
    const tree = remark().parse('# Pinecone\n\nIntro.\n')
    const children: object[] = tree.children
    children.push({ type: 'mdxJsxFlowElement', name: 'SetupPrompt', attributes: [], children: [] })
    remarkSetupPrompt()(tree, { path: PAGE })
    expect(rootSummary(tree)).toEqual(['h1', 'paragraph', 'mdxJsxFlowElement:SetupPrompt'])
  })

  it('skips the integrations index page', () => {
    const tree = run('# Integrations\n\nIntro.\n', '/repo/docs/src/content/en/integrations/index.mdx')
    expect(rootSummary(tree)).toEqual(['h1', 'paragraph'])
  })
})
