import type { ComponentProps } from 'react'
import type { TitleFormatterProvider } from '@docusaurus/theme-common/internal'

type TitleFormatterParams = Parameters<ComponentProps<typeof TitleFormatterProvider>['formatter']>[0]

const PLATFORM_BASE_PATH = '/docs/mastra-platform'
const PLATFORM_SITE_TITLE = 'Mastra platform'

export function isPlatformPathname(pathname: string): boolean {
  return pathname === PLATFORM_BASE_PATH || pathname.startsWith(`${PLATFORM_BASE_PATH}/`)
}

/**
 * Platform pages end their title with "Mastra platform" instead of the site title ("Mastra Docs").
 * Titles that already end with "Mastra platform" are kept as-is so the suffix isn't repeated.
 */
export function formatTitle(params: TitleFormatterParams, pathname: string): string {
  if (!isPlatformPathname(pathname)) return params.defaultFormatter(params)

  const title = params.title?.trim()
  if (!title || title.endsWith(PLATFORM_SITE_TITLE)) return title || PLATFORM_SITE_TITLE
  return `${title} ${params.titleDelimiter} ${PLATFORM_SITE_TITLE}`
}
