import { ArrowUpRight, Cloud } from 'lucide-react'

import { Button } from './ui/button'
import { Card } from './ui/card'

const signupUrl = 'https://projects.mastra.ai/sign-up'

// Inverted fill: the one high-contrast action on the page, in both themes.
const primaryAction =
  'bg-(--mastra-text-primary) text-(--ifm-background-color)! no-underline! transition-[background-color,transform] duration-150 ease-out hover:bg-[color-mix(in_oklab,var(--mastra-text-primary)_85%,var(--ifm-background-color))] active:scale-[0.97]'

// Quieter tonal fill for the TOC card so it doesn't compete with the page content.
const secondaryAction =
  'bg-(--mastra-surface-5) text-(--mastra-text-primary)! no-underline! transition-[background-color,transform] duration-150 ease-out hover:bg-[color-mix(in_oklab,var(--mastra-surface-5)_70%,var(--mastra-text-primary)_10%)] active:scale-[0.97]'

export default function PlatformCta({ placement }: { placement: 'header' | 'card' }) {
  if (placement === 'header') {
    return (
      <Button
        asChild
        size="sm"
        weight="medium"
        className={`h-8 shrink-0 rounded-lg px-2 text-sm sm:px-3 ${primaryAction}`}
      >
        <a href={signupUrl} data-llms-ignore>
          <span className="lg:hidden">Sign up</span>
          <span className="hidden lg:inline">Deploy agents</span>
        </a>
      </Button>
    )
  }

  return (
    <aside aria-label="Mastra platform" data-llms-ignore className="@container">
      <Card className="gap-4 rounded-xl border-[0.5px] border-(--border) bg-(--mastra-surface-2) p-4 shadow-none dark:bg-(--mastra-surface-4)">
        <div>
          <div className="flex items-center gap-2 text-sm font-semibold text-(--mastra-text-primary)">
            <Cloud aria-hidden="true" className="size-4 shrink-0 text-(--mastra-text-tertiary)" />
            Mastra platform
          </div>
          <p className="mt-1.5! mb-0! text-[13px] leading-relaxed text-(--mastra-text-tertiary)">
            Managed hosting for your agents and a shared workspace for your team.
          </p>
        </div>
        <Button asChild weight="medium" className={`h-8 w-full gap-1.5 rounded-lg text-sm ${secondaryAction}`}>
          <a href={signupUrl}>
            <span className="hidden @max-[13rem]:inline">Sign up</span>
            <span className="@max-[13rem]:hidden">Deploy your agents</span>
            <ArrowUpRight aria-hidden="true" className="size-3.5! text-(--mastra-text-tertiary) @max-[13rem]:hidden" />
          </a>
        </Button>
      </Card>
    </aside>
  )
}
