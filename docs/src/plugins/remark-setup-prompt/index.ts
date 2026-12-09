/**
 * remark-setup-prompt
 *
 * Inserts `<SetupPrompt />` before the first H2 of every integration page, so
 * it follows the page intro and any callouts that precede the first section.
 * Pages without an H2 get it directly after the H1. Registered on the
 * `integrations` docs instance only. Pages that already place `<SetupPrompt />`
 * at the root, pages without an H1, and the integrations index are left
 * unchanged.
 *
 * Docusaurus's contentTitle plugin runs before user plugins and wraps the
 * first H1 in a `<header>` JSX element, so both shapes are recognised.
 */

import type { Root, RootContent } from 'mdast'

interface MdxJsxFlowElement {
  type: 'mdxJsxFlowElement'
  name: string | null
  attributes: unknown[]
  children: unknown[]
}

interface FileLike {
  path?: string
}

type RootChild = RootContent | MdxJsxFlowElement

const COMPONENT = 'SetupPrompt'

function isJsxElement(node: RootChild, name: string): node is MdxJsxFlowElement {
  return node.type === 'mdxJsxFlowElement' && 'name' in node && node.name === name
}

function isHeading(node: unknown, depth: number): boolean {
  return (
    typeof node === 'object' &&
    node !== null &&
    'type' in node &&
    node.type === 'heading' &&
    'depth' in node &&
    node.depth === depth
  )
}

function isH1(node: unknown): boolean {
  return isHeading(node, 1)
}

function isTitle(node: RootChild): boolean {
  return isH1(node) || (isJsxElement(node, 'header') && node.children.some(isH1))
}

export default function remarkSetupPrompt() {
  return (tree: Root, file?: FileLike) => {
    const path = file?.path?.replace(/\\/g, '/') ?? ''
    if (path.endsWith('integrations/index.mdx')) return

    const children: RootChild[] = tree.children
    if (children.some(node => isJsxElement(node, COMPONENT))) return

    const titleIndex = children.findIndex(isTitle)
    if (titleIndex === -1) return

    const h2Offset = children.slice(titleIndex + 1).findIndex(node => isHeading(node, 2))
    const insertAt = h2Offset === -1 ? titleIndex + 1 : titleIndex + 1 + h2Offset

    const element: MdxJsxFlowElement = { type: 'mdxJsxFlowElement', name: COMPONENT, attributes: [], children: [] }
    children.splice(insertAt, 0, element)
  }
}
