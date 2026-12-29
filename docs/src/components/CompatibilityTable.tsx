import { Check } from 'lucide-react'
import React from 'react'

const BADGES: Record<string, string> = {
  Yes: 'bg-green-500/10 text-green-700 dark:bg-green-500/20 dark:text-green-400',
  Partial: 'bg-amber-500/10 text-amber-700 dark:bg-amber-500/20 dark:text-amber-300',
  No: 'text-neutral-500 dark:text-neutral-400',
  Deprecated: 'bg-neutral-500/10 text-neutral-600 dark:bg-neutral-500/20 dark:text-neutral-300',
}

function withBadges(node: React.ReactNode): React.ReactNode {
  return React.Children.map(node, child => {
    if (React.isValidElement<React.PropsWithChildren>(child)) {
      return child.props.children ? React.cloneElement(child, {}, withBadges(child.props.children)) : child
    }

    const word = typeof child === 'string' ? child.trim() : ''
    if (!Object.hasOwn(BADGES, word)) return child

    return (
      <span className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs font-medium ${BADGES[word]}`}>
        {word === 'Yes' && <Check aria-hidden="true" className="size-3" />}
        {word}
      </span>
    )
  })
}

/** Shows the cells `Yes`, `Partial`, `No` and `Deprecated` of a Markdown table as badges. */
export function CompatibilityTable({ children }: React.PropsWithChildren) {
  return <div className="[--ifm-table-cell-padding:0.5rem]">{withBadges(children)}</div>
}
