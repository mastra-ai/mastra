import type { AgentChatFeatures } from './features';

/** The landing's dock: unpinned and centred, so the greeting, composer and prompts read as one. */
export function landingDockClasses(landing: AgentChatFeatures['landing']) {
  // Eases with the side panels' slide, so opening one carries the landing down instead of snapping it there.
  const base =
    'static flex flex-1 flex-col justify-end pt-12 before:hidden transition-[padding] duration-slow ease-in-out-custom motion-reduce:transition-none';
  if (landing === 'bottom') return `${base} pb-(--chat-gutter)`;
  return `${base} pb-[max(--spacing(12),30dvh)]`;
}

/** The dock column's spacing on the landing and in a conversation. */
export const landingColumnClassName = 'gap-6 px-1 md:px-1';
export const dockedColumnClassName = 'gap-2 px-1 md:px-1';
