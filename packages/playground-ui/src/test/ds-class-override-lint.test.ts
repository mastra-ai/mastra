import { RuleTester } from 'oxlint/plugins-dev';
import { describe, it } from 'vitest';

import plugin from '../../oxlint/index.js';

RuleTester.describe = (name, run) => {
  if (name === 'valid') return describe('when a call site only places a design system component', run);
  if (name === 'invalid') return describe('when a call site restyles a design system component', run);
  return describe(name, run);
};
RuleTester.it = it;

const tester = new RuleTester({ languageOptions: { parserOptions: { lang: 'tsx' } } });

const txt = "import { Txt } from '@mastra/playground-ui/components/Txt';\n";
const card = "import { Card, CardContent } from '@/ds/components/Card';\n";
const message = (tag: string, classes: string, prop = 'className') =>
  `<${tag}> is restyled at the call site (${classes}). Use its props or variants, or add one to the component. ` +
  `Its ${prop} may only place it: size, flex or grid placement, margin, position, without \`!\`.`;
const holds = (tag: string, classes: string) =>
  `<${tag}> restyles what it holds (${classes}). Style a child on itself: a design-system part through its props ` +
  `(Icon size and tone, Txt tone, MarkdownRenderer tone), an element of yours with its own className. A parent may ` +
  `only lay its children out, and \`!\` never wins over a component.`;

tester.run('no-ds-class-override', plugin.rules['no-ds-class-override'], {
  valid: [
    {
      name: 'allows size, flex placement, margins and position',
      code: `${card}<Card className="w-full max-w-140 flex-1 shrink-0 self-start mt-4 -mx-2 absolute inset-x-0 z-10 col-span-2" />;`,
    },
    {
      name: 'allows responsive visibility and the markers its children read',
      code: `${txt}<Txt className="hidden md:block group/row @container sr-only" />;`,
    },
    {
      name: 'allows a custom property the component reads',
      code: `${card}<Card className="[--field-max-width:13.75rem]" />;`,
    },
    {
      name: 'leaves elements that are not from the design system alone',
      code: `${txt}<div className="flex gap-5 text-muted-foreground" />;`,
    },
    {
      name: 'leaves a forwarded className to the wrapping component',
      code: `${txt}function Label({ className }) { return <Txt className={className} />; }`,
    },
    {
      name: 'reads a comparison as a value, not a class',
      code: `${txt}<Txt className={cn('w-full', size === 'compact' && 'mt-2')} />;`,
    },
    {
      name: 'reads a placement-only constant as placement',
      code: `${card}const FILL = 'w-full flex-1';\n<Card className={FILL} />;`,
    },
    {
      name: 'leaves a value that is not a constant to the wrapper that passes it',
      code: `${card}let dynamic = 'p-4';\nfunction Row({ tone }) { const fromProps = tone; return <Card className={fromProps} />; }`,
    },
    {
      name: 'reads a constant from the scope the class string sits in, not a namesake elsewhere in the file',
      code: `${card}function Header() { const tone = 'rounded-md border bg-card'; return <div className={tone} />; }\nfunction Body({ tone }) { return <Card className={tone} />; }\nfunction Footer() { const tone = 'w-full'; return <Card className={tone} />; }`,
    },
    {
      name: 'lets an element of the call site lay its children out',
      code: `${txt}<div className="*:col-start-1 *:row-start-1 [&>svg]:size-4 [&_img]:object-cover *:min-w-0" />;`,
    },
    {
      name: 'reads a selector that ends on the element itself as its own style',
      code: `${txt}<div className="[&+&]:border-t [&+&]:border-border" />;`,
    },
    {
      name: 'leaves the parts a library draws to the selector that reaches them',
      code: `${txt}<div className="[&_.recharts-surface]:outline-none [&_.react-flow__handle]:opacity-0" />;`,
    },
    {
      name: 'leaves a type-only import alone',
      code: 'import type { Txt } from \'@mastra/playground-ui/components/Txt\';\n<Txt className="text-caption" />;',
    },
  ],
  invalid: [
    {
      name: 'reports colour, type and text behaviour on a Txt',
      code: `${txt}<Txt className="truncate text-muted-foreground tabular-nums" />;`,
      errors: [{ message: message('Txt', 'truncate text-muted-foreground tabular-nums') }],
    },
    {
      name: 'reports the gap and layout of a part’s children',
      code: `${card}<CardContent className="flex flex-col gap-3 w-full" />;`,
      errors: [{ message: message('CardContent', 'flex flex-col gap-3') }],
    },
    {
      name: 'reads classes through cn(), ternaries, && and clsx objects',
      code: `${card}<Card className={cn('w-full', open ? 'rounded-lg' : 'shadow-sm', active && 'bg-card', { 'p-4': dense })} />;`,
      errors: [{ message: message('Card', 'rounded-lg shadow-sm bg-card p-4') }],
    },
    {
      name: 'reports a variant that reaches the component’s children',
      code: `${card}<Card className="[&>svg]:size-4 *:mt-2" />;`,
      errors: [{ message: message('Card', '[&>svg]:size-4 *:mt-2') }],
    },
    {
      name: 'checks a part of a compound component and any *ClassName prop',
      code: 'import { DataList } from \'@mastra/playground-ui/components/DataList\';\n<DataList.Cell contentClassName="text-center" />;',
      errors: [{ message: message('DataList.Cell', 'text-center', 'contentClassName') }],
    },
    {
      name: 'reads a class list kept in a constant of the same file',
      code: `${card}const ROW_CLASS = 'grid grid-cols-3 rounded-lg';\nconst PARTS = { body: cn('w-full', 'px-4') };\n<Card className={ROW_CLASS} />;\n<CardContent className={PARTS.body} />;`,
      errors: [
        { message: message('Card', 'grid grid-cols-3 rounded-lg') },
        { message: message('CardContent', 'px-4') },
      ],
    },
    {
      name: 'reads the constant declared in the same scope when another function has one of the same name',
      code: `${card}function Plain() { const CLASSES = 'w-full'; return <Card className={CLASSES} />; }\nfunction Restyled() { const CLASSES = 'bg-card p-4'; return <Card className={CLASSES} />; }`,
      errors: [{ message: message('Card', 'bg-card p-4') }],
    },
    {
      name: 'reads through a local cva() to its classes',
      code: `${card}const rowClass = cva('flex gap-2', { variants: {} });\n<Card className={rowClass({ dense })} />;`,
      errors: [{ message: message('Card', 'flex gap-2') }],
    },
    {
      name: 'reports an important flag on a design system component, even on placement',
      code: `${card}<Card className="min-h-0! min-w-0!" />;`,
      errors: [{ message: message('Card', 'min-h-0! min-w-0!') }],
    },
    {
      name: 'reports an element that restyles what it holds',
      code: `${txt}<span className="inline-flex gap-1 [&_svg]:text-muted-foreground [&>li]:flex" />;`,
      errors: [{ message: holds('span', '[&_svg]:text-muted-foreground [&>li]:flex') }],
    },
    {
      name: 'reports an important flag on an element of the call site, in either spelling',
      code: `${txt}const BODY = 'motion-reduce:h-auto! [&_li]:!my-0';
<div className={BODY} />;`,
      errors: [{ message: holds('div', 'motion-reduce:h-auto! [&_li]:!my-0') }],
    },
    {
      name: 'treats a relative import of the design system as one',
      code: 'import { Icon } from \'../../ds/icons/Icon\';\n<Icon className="text-muted-foreground" />;',
      errors: [{ message: message('Icon', 'text-muted-foreground') }],
    },
  ],
});
