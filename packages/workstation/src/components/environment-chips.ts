import { visibleWidth } from '@earendil-works/pi-tui';
import type { PlatformEnvironment } from '@mastra/platform';
import { safeText } from '../conversation.js';
import type { Theme } from '../theme.js';
import { fitLine, paint } from './style.js';

/** Where a chip landed on the line; `environment` is undefined for the "All" chip. */
export interface EnvironmentChip {
  start: number;
  end: number;
  environment?: PlatformEnvironment;
}

/**
 * A clickable row of the project's environments with the selected one highlighted, so choosing an
 * environment is one click. `all` adds a leading chip for project-wide scope.
 */
export function environmentChips(
  theme: Theme,
  width: number,
  environments: readonly PlatformEnvironment[],
  selectedId: string | undefined,
  options: { all?: boolean; suffix?: string } = {},
): { line: string; chips: EnvironmentChip[] } {
  const label = 'Environment ';
  const items: { name: string; label: string; environment?: PlatformEnvironment; current: boolean }[] = [
    ...(options.all ? [{ name: 'All', current: !selectedId }] : []),
    ...environments.map(environment => ({
      name: safeText(environment.name || environment.id),
      environment,
      current: environment.id === selectedId,
    })),
  ].map(item => ({
    ...item,
    // Brackets mark the current chip without relying on color.
    label: item.current ? `[${item.name}]` : ` ${item.name} `,
  }));
  const chips: EnvironmentChip[] = [];
  let line = paint(label, { color: theme.muted });
  let position = label.length;
  for (const item of items) {
    const size = visibleWidth(item.label);
    if (position + size <= width) chips.push({ start: position, end: position + size, environment: item.environment });
    line += item.current
      ? paint(item.label, { color: theme.accent, background: theme.selectedBackground, bold: true })
      : paint(item.label, { color: theme.secondary });
    position += size;
  }
  if (options.suffix) line += paint(options.suffix, { color: theme.muted });
  return { line: fitLine(line, width), chips };
}

/** The chip under column `col`, if any. */
export function chipAt(chips: readonly EnvironmentChip[], col: number): EnvironmentChip | undefined {
  return chips.find(chip => col >= chip.start && col < chip.end);
}
