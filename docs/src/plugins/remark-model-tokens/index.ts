/**
 * remark-model-tokens
 *
 * A remark plugin that replaces `__MODEL_TOKEN__` placeholders with
 * their concrete values inside fenced code blocks, inline code, and
 * plain text nodes. Token → value mappings live in ./models.ts so
 * every doc page stays in sync when a model generation changes.
 *
 * Fenced code blocks that use router or Mastra Gateway tokens also get a
 * `models=<family>:<slot>[,...]` metastring annotation. The client-side model
 * picker reads it to swap model IDs without re-parsing the code. Add
 * `no-model-switch` to a fence's metastring when its model string isn't passed
 * to Mastra's model router, so the picker can't rewrite it to a Gateway ID.
 */

import { visit } from 'unist-util-visit'
import type { Root } from 'mdast'
import { MODEL_TOKEN_INFO, MODEL_TOKENS, type TokenFamily } from './models'

const TOKEN_RE = new RegExp(
  Object.keys(MODEL_TOKENS)
    .map(t => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .join('|'),
  'g',
)

const ANNOTATED_FAMILIES: ReadonlySet<TokenFamily> = new Set(['router', 'mastraGateway'])

const SKIP_PATHS = [/\/content\/en\/models\//, /\/content\/en\/docs\/mastra-platform\/gateway\//]

function replaceTokens(value: string): string {
  return value.replace(TOKEN_RE, match => MODEL_TOKENS[match] ?? match)
}

const OPT_OUT_RE = /(^|\s)no-model-switch(?=\s|$)/

function annotateCodeNode(node: { meta?: string | null }, tokens: string[]) {
  if (node.meta && OPT_OUT_RE.test(node.meta)) {
    node.meta = node.meta.replace(OPT_OUT_RE, '').trim() || null
    return
  }

  const entries = new Set<string>()

  for (const token of tokens) {
    const info = MODEL_TOKEN_INFO[token]
    if (info && ANNOTATED_FAMILIES.has(info.family)) {
      entries.add(`${info.family}:${info.slot}`)
    }
  }

  if (entries.size === 0) return

  const meta = (node.meta ?? '').replace(/(^|\s)models=\S+/g, '').trim()
  node.meta = [meta, `models=${[...entries].join(',')}`].filter(Boolean).join(' ')
}

function replaceAttributeValue(attribute: { type?: string; value?: unknown }) {
  if (!attribute || typeof attribute !== 'object') return

  if (typeof attribute.value === 'string') {
    const replaced = replaceTokens(attribute.value)
    if (replaced !== attribute.value) attribute.value = replaced
    return
  }

  if (attribute.value && typeof attribute.value === 'object') {
    const expression = attribute.value as { value?: unknown }
    if (typeof expression.value === 'string') {
      const replaced = replaceTokens(expression.value)
      if (replaced !== expression.value) expression.value = replaced
    }
  }
}

export default function remarkModelTokens() {
  return (tree: Root, file: { path?: string; history?: string[] } = {}) => {
    const filePath = file.path ?? file.history?.[0] ?? ''
    const skipAnnotation = SKIP_PATHS.some(pattern => pattern.test(filePath))

    visit(tree, node => {
      const mdxNode = node as unknown as {
        attributes?: Array<{ type?: string; value?: unknown }>
        type: string
      }

      if (Array.isArray(mdxNode.attributes)) {
        for (const attribute of mdxNode.attributes) replaceAttributeValue(attribute)
      }

      if (!('value' in node) || typeof node.value !== 'string') return
      if (node.type !== 'code' && node.type !== 'inlineCode' && node.type !== 'text') return

      const tokens = node.type === 'code' ? (node.value.match(TOKEN_RE) ?? []) : []
      const replaced = replaceTokens(node.value)
      if (replaced !== node.value) node.value = replaced

      if (node.type === 'code' && !skipAnnotation && tokens.length > 0) {
        annotateCodeNode(node, tokens)
      }
    })
  }
}
