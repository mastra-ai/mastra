import { useEffect, useEffectEvent, useRef } from 'react';
import type { KeyboardEvent as ReactKeyboardEvent, MouseEvent, ReactNode } from 'react';
import { flushSync } from 'react-dom';
import { useSidebar } from './sidebar-context';
import { REVEAL_EASE, useRevealGesture } from './use-reveal-gesture';
import { focusRingInset } from '@/ds/primitives/transitions';
import { cn } from '@/lib/utils';

import './sidebar-reveal.css';

const REVEAL_EASE_VAR = '--sidebar-reveal-ease';
const TABBABLE = 'a[href], button, input, select, textarea, summary, [tabindex]';

type SidebarRevealProps = {
  children: ReactNode;
  className?: string;
  onClick: (event: MouseEvent<HTMLDivElement>) => void;
};

export function SidebarReveal({ children, className, onClick }: SidebarRevealProps) {
  const { scopeRef, openMobile, mobileTriggerRef, setOpenMobile, setMobileDrawerPresent } = useSidebar();
  const rootRef = useRef<HTMLDivElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const scrimRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    const scope = scopeRef.current;
    if (!scope) return;
    scope.setAttribute('data-sidebar-reveal', '');
    scope.style.setProperty(REVEAL_EASE_VAR, REVEAL_EASE);
    return () => {
      scope.removeAttribute('data-sidebar-reveal');
      scope.style.removeProperty(REVEAL_EASE_VAR);
    };
  }, [scopeRef]);

  const returnFocus = useEffectEvent((root: Element) => {
    const focused = document.activeElement;
    if (!focused || focused === document.body || root.contains(focused)) {
      mobileTriggerRef.current?.focus({ preventScroll: true });
    }
  });

  useEffect(() => {
    const root = rootRef.current;
    if (!openMobile || !root) return;
    const releaseOutside = inertOutside(root);
    panelRef.current?.focus({ preventScroll: true });
    return () => {
      releaseOutside();
      returnFocus(root);
    };
  }, [openMobile]);

  useRevealGesture({
    scopeRef,
    open: openMobile,
    onGrab: () => flushSync(() => setMobileDrawerPresent(true)),
    onRelease: setOpenMobile,
    onSettled: () => {
      if (!openMobile) setMobileDrawerPresent(false);
    },
  });

  const closeOnEscape = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'Escape' || event.defaultPrevented) return;
    event.preventDefault();
    setOpenMobile(false);
  };

  return (
    <div
      ref={rootRef}
      onKeyDown={closeOnEscape}
      role={openMobile ? 'dialog' : undefined}
      aria-modal={openMobile || undefined}
      aria-label={openMobile ? 'Navigation' : undefined}
      data-mobile-mode="takeover"
      inert={!openMobile}
      aria-hidden={!openMobile || undefined}
      className="in-data-[sidebar-mobile-present=false]:invisible"
    >
      <span tabIndex={0} className="sr-only" onFocus={() => scrimRef.current?.focus()} />
      <div
        ref={panelRef}
        data-sidebar-reveal-layer="panel"
        tabIndex={-1}
        onClick={onClick}
        // Alone, the reveal covers the viewport like any drawer. Inside a container that opts in, such as AppShell's
        // frame, it fills that container instead; the container's owner paints behind it and clears the notch.
        // Each case sets its own position with a variant, never by overriding the other: an app that compiles its own
        // Tailwind after this stylesheet emits a later `.fixed` that would beat the override.
        className={cn(
          'inset-y-0 left-0 w-(--sidebar-reveal-width) pb-[env(safe-area-inset-bottom)] text-foreground outline-none',
          'not-in-data-[sidebar-reveal-container]:fixed not-in-data-[sidebar-reveal-container]:bg-sidebar not-in-data-[sidebar-reveal-container]:pt-[env(safe-area-inset-top)]',
          'in-data-[sidebar-reveal-container]:absolute',
          className,
        )}
      >
        <div className="flex h-full min-h-0 flex-col overflow-hidden px-4 py-2">{children}</div>
      </div>
      <button
        ref={scrimRef}
        type="button"
        aria-label="Close navigation menu"
        data-sidebar-reveal-layer="scrim"
        onClick={() => setOpenMobile(false)}
        className={cn(
          'inset-0 z-2 bg-fill not-in-data-[sidebar-reveal-container]:fixed in-data-[sidebar-reveal-container]:absolute',
          focusRingInset,
        )}
      />
      <span tabIndex={0} className="sr-only" onFocus={() => focusFirstIn(panelRef.current)} />
    </div>
  );
}

function focusFirstIn(container: HTMLElement | null) {
  if (!container) return;
  for (const candidate of container.querySelectorAll(TABBABLE)) {
    if (!(candidate instanceof HTMLElement) || candidate.tabIndex < 0) continue;
    candidate.focus();
    if (document.activeElement === candidate) return;
  }
  container.focus();
}

function inertOutside(root: Element) {
  const marked: Element[] = [];
  let node = root;
  while (node !== document.body && node.parentElement) {
    const parent = node.parentElement;
    for (const sibling of parent.children) {
      if (sibling === node || sibling.hasAttribute('inert')) continue;
      sibling.setAttribute('inert', '');
      marked.push(sibling);
    }
    node = parent;
  }
  return () => {
    for (const element of marked) element.removeAttribute('inert');
  };
}
