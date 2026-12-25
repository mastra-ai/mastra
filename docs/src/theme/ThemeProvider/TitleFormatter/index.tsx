import React, { type ReactNode } from 'react'
import { useLocation } from '@docusaurus/router'
import { TitleFormatterProvider } from '@docusaurus/theme-common/internal'
import { formatTitle } from './format-title'

export default function ThemeProviderTitleFormatter({ children }: { children: ReactNode }): ReactNode {
  const { pathname } = useLocation()
  return <TitleFormatterProvider formatter={params => formatTitle(params, pathname)}>{children}</TitleFormatterProvider>
}
