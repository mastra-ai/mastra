import type { Completion } from '@codemirror/autocomplete';
import { Heading1, Heading2, Heading3, ListOrdered, TextQuote, Type } from 'lucide-react';
import type { ReactNode } from 'react';
import type { BlockId } from './blocks';
import { renderOnce } from './static-markup';
import { IconChecklist } from '@/ds/icons/central/IconChecklist';
import { IconCodeBrackets } from '@/ds/icons/central/IconCodeBrackets';
import { IconFileText } from '@/ds/icons/central/IconFileText';
import { IconListBullets } from '@/ds/icons/central/IconListBullets';
import { IconMinusMedium } from '@/ds/icons/central/IconMinusMedium';
import { IconTable } from '@/ds/icons/central/IconTable';

export const blockIcons: Record<BlockId, ReactNode> = {
  text: <Type />,
  h1: <Heading1 />,
  h2: <Heading2 />,
  h3: <Heading3 />,
  bullet: <IconListBullets />,
  numbered: <ListOrdered />,
  task: <IconChecklist />,
  quote: <TextQuote />,
  code: <IconCodeBrackets />,
  table: <IconTable />,
  divider: <IconMinusMedium />,
};

let templates: HTMLElement | undefined;

/**
 * For CodeMirror's `addToOptions`: a copy of the icon named by the suggestion's `type`, such as a block id or
 * `file`, or nothing for suggestions without one.
 */
export function completionIcon(completion: Completion): Node | null {
  templates ??= renderOnce(
    [...Object.entries(blockIcons), ['file', <IconFileText key="file" />] as const].map(([id, icon]) => (
      <span key={id} data-icon={id}>
        {icon}
      </span>
    )),
  );
  const icon = completion.type && templates?.querySelector(`[data-icon="${CSS.escape(completion.type)}"] > svg`);
  if (!icon) return null;
  const copy = icon.cloneNode(true);
  if (copy instanceof Element) copy.setAttribute('aria-hidden', 'true');
  return copy;
}
