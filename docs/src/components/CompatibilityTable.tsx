import React from 'react'
import styles from './CompatibilityTable.module.css'

const ICONS: Record<string, React.ReactNode> = {
  Yes: <path d="M3.5 8.5l3 3 6-7" />,
  Partial: (
    <>
      <circle cx="8" cy="8" r="5.25" />
      <path d="M8 2.75a5.25 5.25 0 0 1 0 10.5z" fill="currentColor" stroke="none" />
    </>
  ),
  No: <path d="M5 8h6" />,
  Unsupported: <path d="M4.5 4.5l7 7M11.5 4.5l-7 7" />,
}

/** One icon of the table, for the text that explains it. */
export function CompatibilityIcon({ word }: { word: string }) {
  return (
    <span className={`${styles.icon} ${styles[word]}`} title={word}>
      <svg viewBox="0 0 16 16" aria-hidden="true">
        {ICONS[word]}
      </svg>
      <span className={styles.word}>{word}</span>
    </span>
  )
}

function withIcons(node: React.ReactNode): React.ReactNode {
  return React.Children.map(node, child => {
    if (React.isValidElement<React.PropsWithChildren>(child)) {
      return child.props.children ? React.cloneElement(child, {}, withIcons(child.props.children)) : child
    }

    const word = typeof child === 'string' ? child.trim() : ''
    if (word === 'Deprecated') return <span className={styles.deprecated}>{word}</span>
    return Object.hasOwn(ICONS, word) ? <CompatibilityIcon word={word} /> : child
  })
}

/** Shows the cells `Yes`, `Partial`, `No`, `Unsupported` and `Deprecated` of a Markdown table as icons or muted text. */
export function CompatibilityTable({ children }: React.PropsWithChildren) {
  return <div className={styles.root}>{withIcons(children)}</div>
}
