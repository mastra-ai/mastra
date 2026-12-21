import type { ComponentProps, ReactNode } from 'react'
import React from 'react'
import CodeBlock from '@theme/CodeBlock'
import CodeInline from '@theme/CodeInline'
import ModelCodeBlock from '@theme/ModelCodeBlock'
import type { Props } from '@theme/MDXComponents/Code'
import { replaceModelTokens } from '@site/src/plugins/remark-model-tokens/models'

function shouldBeInline(props: Props) {
  return (
    // empty code blocks have no props.children,
    // see https://github.com/facebook/docusaurus/pull/9704
    typeof props.children !== 'undefined' &&
    React.Children.toArray(props.children).every(el => typeof el === 'string' && !el.includes('\n'))
  )
}

export default function MDXCode(props: Props): ReactNode {
  if (shouldBeInline(props)) return <CodeInline {...props} />

  const { metastring } = props as Props & { metastring?: string }
  const children =
    typeof props.children === 'string' && props.children.includes('__')
      ? replaceModelTokens(props.children)
      : props.children

  if (typeof children === 'string' && metastring?.includes('models=')) {
    return (
      <ModelCodeBlock {...(props as ComponentProps<typeof CodeBlock>)} metastring={metastring}>
        {children}
      </ModelCodeBlock>
    )
  }

  return <CodeBlock {...(props as ComponentProps<typeof CodeBlock>)}>{children}</CodeBlock>
}
