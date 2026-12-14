import { domains } from '../navigation.js';
import type { DomainId } from '../navigation.js';
import type { Theme } from '../theme.js';
import { fitLine, paint } from './style.js';

export function railWidth(columns: number): number {
  return columns < 100 ? 5 : 20;
}

/** Persistent section navigation; collapses to numbered initials on narrow terminals. */
export function rail(theme: Theme, domain: DomainId, focused: boolean, collapsed: boolean, height: number): string[] {
  const width = collapsed ? 5 : 20;
  const inner = width - 3;
  const border = paint('│', { color: focused ? theme.accent : theme.borderMuted });
  const lines: string[] = [];
  for (let row = 0; row < height; row++) {
    const item = domains[row];
    let text = '';
    if (item) {
      const current = item.id === domain;
      const label = collapsed ? `${row + 1}${item.label[0]}` : `${current ? '▸' : ' '} ${row + 1} ${item.label}`;
      text = paint(fitLine(label, inner, current && focused), {
        color: current ? theme.accent : theme.secondary,
        background: current && focused ? theme.selectedBackground : undefined,
        bold: current,
      });
    }
    lines.push(` ${fitLine(text, inner, true)} ${border}`);
  }
  return lines;
}
