import Link from '@docusaurus/Link'
import { GitHubIconLink } from '@site/src/components/github-icon-link'
import NavbarLayout from '@theme/Navbar/Layout'
import NavbarMobileSidebarToggle from '@theme/Navbar/MobileSidebar/Toggle'
import { ThemeSwitcher } from '@site/src/components/theme-switcher'
import SearchBar from '@theme/SearchBar'
import { type ReactNode } from 'react'
import { AskAI } from './ask-ai'
import { Logo } from './logo'
import { TabSwitcher } from './tab-switcher'
import PlatformCta from '@site/src/components/platform-cta'

function NavbarContentDesktop() {
  return (
    <div className="@container mx-auto flex h-(--ifm-navbar-height) w-full items-center justify-between px-4 max-sm:px-2">
      <div className="flex items-center gap-2">
        <Link href="/docs" aria-label="mastra.ai, Back to docs homepage" className="max-[430px]:[&_svg]:w-24">
          <Logo />
        </Link>
        <div className="hidden lg:block">
          <TabSwitcher className="lg:max-xl:px-1 lg:max-xl:[&_.tab]:gap-4" />
        </div>
      </div>

      <div className="flex items-center gap-2 max-sm:gap-1">
        <div className="flex items-center gap-2 max-sm:gap-0">
          <SearchBar />
          <div className="hidden lg:block">
            <AskAI />
          </div>
          <div className="flex items-center">
            <GitHubIconLink />
          </div>
          <ThemeSwitcher />
        </div>
        <PlatformCta placement="header" />
        <NavbarMobileSidebarToggle />
      </div>
    </div>
  )
}

export default function Navbar(): ReactNode {
  return (
    <NavbarLayout>
      <NavbarContentDesktop />
    </NavbarLayout>
  )
}
