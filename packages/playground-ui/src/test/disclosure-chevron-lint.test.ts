import { RuleTester } from 'oxlint/plugins-dev';
import { describe, it } from 'vitest';

import plugin from '../../oxlint/index.js';

RuleTester.describe = (name, run) => {
  if (name === 'valid') return describe('when a chevron is a DisclosureChevron or does not follow an open state', run);
  if (name === 'invalid') return describe('when a chevron is rotated or swapped by hand as its trigger opens', run);
  return describe(name, run);
};
RuleTester.it = it;

const tester = new RuleTester({ languageOptions: { parserOptions: { lang: 'tsx' } } });
const jsx = (code: string) => `const view = ${code};`;
const error = {
  message:
    'Use <DisclosureChevron> from @mastra/playground-ui/components/DisclosureChevron for a chevron that moves as its trigger opens, not a chevron rotated or swapped by hand. It follows the trigger\'s aria-expanded on its own (or pass `open`); direction="right" for one that turns 90°.',
};

tester.run('disclosure-chevron', plugin.rules['disclosure-chevron'], {
  valid: [
    { name: 'allows DisclosureChevron', code: jsx('<DisclosureChevron direction="right" open={open} />') },
    { name: 'allows a static chevron', code: jsx('<IconChevronRightMedium aria-hidden />') },
    {
      name: 'allows a chevron rotated once to point another way',
      code: jsx('<IconChevronDownMedium className="-rotate-90" />'),
    },
    {
      name: 'allows a chevron that nudges on hover',
      code: jsx('<IconChevronRightMedium className="transition-transform group-hover:translate-x-0.5" />'),
    },
    {
      name: 'allows a chevron that rotates on hover',
      code: jsx('<IconChevronRightMedium className="group-hover:rotate-90" />'),
    },
    {
      name: 'allows a chevron rotated by a sort direction',
      code: jsx("<IconChevronDownMedium className={cn(direction === 'asc' && 'rotate-180')} />"),
    },
    {
      name: 'allows a sort rotation that only shows while a menu is open',
      code: jsx("<IconChevronDownMedium className={cn(open && sortDirection === 'desc' && 'rotate-180')} />"),
    },
    {
      name: 'allows a rotation on a sort order',
      code: jsx("<ChevronDown className={cn(open && isDescending && 'rotate-180')} />"),
    },
    {
      name: 'allows a rotation from a sort variant',
      code: jsx('<IconChevronDownMedium className="group-aria-[sort=descending]:rotate-180" />'),
    },
    {
      name: 'allows chevrons swapped by a sort direction',
      code: jsx("<>{direction === 'asc' ? <IconChevronTopMedium /> : <IconChevronDownMedium />}</>"),
    },
    {
      name: 'allows previous and next chevrons on either side',
      code: jsx("<>{step === 'next' ? <IconChevronRightMedium /> : <IconChevronLeftMedium />}</>"),
    },
    {
      name: 'allows a chevron shown or hidden with state',
      code: jsx('<>{open ? <IconChevronDownMedium /> : null}</>'),
    },
    {
      name: 'allows a rotation that stays the same on both sides of a condition',
      code: jsx("<ChevronRight className={open ? 'rotate-90 text-red-500' : 'rotate-90 text-blue-500'} />"),
    },
    {
      name: 'allows previous and next chevrons on a show* state',
      code: jsx('<>{showPrevious ? <ChevronLeft /> : <ChevronRight />}</>'),
    },
    {
      name: 'allows an unconditional rotate style',
      code: jsx("<ChevronRight style={{ rotate: '90deg' }} />"),
    },
    {
      name: 'allows a rotation the same on both sides of open inside another condition',
      code: jsx(
        "<ChevronRight className={cn(selected && (open ? 'rotate-90 text-red-500' : 'rotate-90 text-blue-500'))} />",
      ),
    },
    {
      name: 'allows a rotated element that is not a chevron',
      code: jsx("<IconArrowDown className={cn(open && 'rotate-180')} />"),
    },
  ],
  invalid: [
    {
      name: 'flags a chevron rotated by a condition on open',
      code: jsx("<IconChevronDownMedium className={cn('transition-transform', open && 'rotate-180')} />"),
      errors: [error],
    },
    {
      name: 'flags a chevron rotated while closed',
      code: jsx("<IconChevronDownMedium className={cn('transition-transform', !open && 'rotate-180')} />"),
      errors: [error],
    },
    {
      name: 'flags a chevron rotated by a ternary on expanded',
      code: jsx("<ChevronRight className={expanded ? 'rotate-90' : ''} />"),
      errors: [error],
    },
    {
      name: 'flags a rotation that differs between the sides of a condition',
      code: jsx("<ChevronDown className={open ? 'rotate-180 text-red-500' : 'rotate-0 text-blue-500'} />"),
      errors: [error],
    },
    {
      name: 'flags a chevron rotated in a template literal',
      code: jsx('<ChevronRight className={`size-4 ${isOpen ? "rotate-90" : ""}`} />'),
      errors: [error],
    },
    {
      name: "flags clsx's object syntax",
      code: jsx("<ChevronDownIcon className={clsx({ 'rotate-180': isExpanded })} />"),
      errors: [error],
    },
    {
      name: 'flags a chevron rotated while closed',
      code: jsx("<ChevronDown className={cn(closed && '-rotate-90')} />"),
      errors: [error],
    },
    {
      name: 'flags a rotation from a closed variant',
      code: jsx('<ChevronDown className="group-data-[panel-closed]:-rotate-90" />'),
      errors: [error],
    },
    {
      name: 'flags an aria-expanded rotation added under a sort condition',
      code: jsx("<ChevronDown className={cn(isDescending && 'group-aria-expanded:rotate-180')} />"),
      errors: [error],
    },
    {
      name: 'flags a sort menu that opens',
      code: jsx("<ChevronDown className={cn(isSortMenuOpen && 'rotate-180')} />"),
      errors: [error],
    },
    {
      name: 'flags a description that opens',
      code: jsx("<ChevronDown className={cn(descriptionOpen && 'rotate-180')} />"),
      errors: [error],
    },
    {
      name: 'flags a rotation from an open variant',
      code: jsx('<IconChevronRightMedium className="transition-transform group-data-[panel-open]:rotate-90" />'),
      errors: [error],
    },
    {
      name: 'flags a rotation from an aria-expanded variant',
      code: jsx('<IconChevronRightMedium className="group-aria-expanded:rotate-90" />'),
      errors: [error],
    },
    {
      name: 'flags a rotation from a data-state variant',
      code: jsx('<ChevronDown className="group-data-[state=open]:rotate-180" />'),
      errors: [error],
    },
    {
      name: 'flags a rotation in a style',
      code: jsx("<ChevronRight style={{ transform: open ? 'rotate(90deg)' : undefined }} />"),
      errors: [error],
    },
    {
      name: 'flags a rotate style that follows open',
      code: jsx("<ChevronRight style={{ rotate: open ? '90deg' : '0deg' }} />"),
      errors: [error],
    },
    {
      name: 'flags a rotation also switched on by another condition',
      code: jsx("<ChevronRight className={cn(open && 'rotate-90', selected && 'rotate-90')} />"),
      errors: [error],
    },
    {
      name: 'flags chevrons swapped on expanded',
      code: jsx('<>{expanded ? <IconChevronDownMedium /> : <IconChevronRightMedium />}</>'),
      errors: [error],
    },
    {
      name: 'flags chevrons swapped in an icon prop',
      code: jsx('<Button iconEnd={showMore ? <IconChevronTopMedium /> : <IconChevronDownMedium />}>More</Button>'),
      errors: [error],
    },
    {
      name: 'flags chevron components swapped into a variable',
      code: 'const Icon = collapsed ? ChevronRight : ChevronDown;',
      errors: [error],
    },
  ],
});
