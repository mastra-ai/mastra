import { Button } from '@mastra/playground-ui/components/Button';
import { LogoWithoutText } from '@mastra/playground-ui/components/Logo';
import { Sidebar, useSidebar } from '@mastra/playground-ui/components/Sidebar';
import { Txt } from '@mastra/playground-ui/components/Txt';
import { IconMagnifyingGlass } from '@mastra/playground-ui/icons/central/IconMagnifyingGlass';

import { useGlobalSearchControls } from '@mastra/playground-ui/domains/factory/session/thread/search/hooks/useGlobalSearchControls';

export function MobileHeader() {
  const { openSearch } = useGlobalSearchControls();
  return <MobileHeaderFrame onSearch={openSearch} />;
}

/** The phone header; without `onSearch` (while the app boots) its search waits, disabled. */
export function MobileHeaderFrame({ onSearch }: { onSearch?: (trigger: HTMLElement) => void }) {
  const { isMobile } = useSidebar();
  if (!isMobile) return null;

  return (
    <header className="border-border bg-sidebar sticky top-0 z-20 flex h-12 shrink-0 items-center justify-between gap-3 border-b px-3">
      <div className="flex min-w-0 items-center gap-3">
        <Sidebar.MobileTrigger id="mobile-navigation-trigger" className="shrink-0" />
        <span className="flex min-w-0 items-center gap-2">
          <LogoWithoutText className="size-[1.5rem] shrink-0" />
          <Txt as="span" variant="body-sm" font="display" className="whitespace-nowrap">
            Mastra Factory
          </Txt>
        </span>
      </div>
      <Button
        type="button"
        variant="ghost"
        size="icon-md"
        tooltip="Search"
        aria-label={onSearch ? 'Search and navigate' : 'Search'}
        disabled={!onSearch}
        onClick={event => onSearch?.(event.currentTarget)}
        className="shrink-0"
      >
        <IconMagnifyingGlass />
      </Button>
    </header>
  );
}
