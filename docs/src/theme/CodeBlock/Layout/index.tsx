import React, { type ReactNode } from 'react'
import clsx from 'clsx'
import { useCodeBlockContext } from '@docusaurus/theme-common/internal'
import Container from '@theme/CodeBlock/Container'
import Title from '@theme/CodeBlock/Title'
import Content from '@theme/CodeBlock/Content'
import type { Props } from '@theme/CodeBlock/Layout'
import Buttons from '@theme/CodeBlock/Buttons'
import ModelBlockControls from '@theme/ModelCodeBlock/Controls'
import { useModelBlock } from '@theme/ModelCodeBlock/context'

import styles from './styles.module.css'

export default function CodeBlockLayout({ className }: Props): ReactNode {
  const { metadata } = useCodeBlockContext()
  const modelBlock = useModelBlock()
  const hasTitleBar = Boolean(metadata.title) || Boolean(modelBlock)
  const isSingleLine = metadata.code.trimEnd().split('\n').length === 1

  return (
    <Container as="div" className={clsx(className, metadata.className)}>
      {hasTitleBar && (
        <div className={styles.codeBlockTitle}>
          <span className={styles.codeBlockTitleText}>
            <Title>{metadata.title}</Title>
          </span>
          <ModelBlockControls />
        </div>
      )}
      <div className={styles.codeBlockContent} data-single-line={isSingleLine ? 'true' : undefined}>
        <Content />
        <Buttons />
      </div>
    </Container>
  )
}
