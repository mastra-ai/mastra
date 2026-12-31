import { RuleTester } from 'oxlint/plugins-dev';
import { describe, it } from 'vitest';

import plugin from '../../oxlint/index.js';

RuleTester.describe = (name, run) => {
  if (name === 'valid') return describe('when spacing steps along the ladder', run);
  if (name === 'invalid') return describe('when spacing falls between two rungs', run);
  return describe(name, run);
};
RuleTester.it = it;

const tester = new RuleTester({ languageOptions: { parserOptions: { lang: 'tsx' } } });

const scale = '(0, 1, 2, 4, 6, 8, 12, 16, 24, 32, 48, 64px)';

tester.run('spacing-scale', plugin.rules['spacing-scale'], {
  valid: [
    {
      name: 'allows every rung of the ladder',
      code: '<div className="p-0 m-px gap-0.5 px-1 py-1.5 gap-2 p-3 gap-4 gap-6 p-8 py-12 pb-16" />;',
    },
    {
      name: 'allows auto margins, negative rungs and responsive rungs',
      code: '<div className="mx-auto -mt-px -mx-6 sm:-mx-8 md:gap-x-6 hover:p-2 !p-4" />;',
    },
    {
      name: 'allows a CSS variable or a calc() where a distance is computed',
      code: '<div className="px-(--gutter) pb-[calc(env(safe-area-inset-bottom)+1rem)] gap-[var(--row-gap,0.5rem)]" />;',
    },
    {
      name: 'allows a distance derived from a token, a device inset, the parent or the layout',
      code: '<div className="pe-[calc(var(--spacing-control-sm)+--spacing(4))] pb-[max(0.75rem,env(safe-area-inset-bottom))] px-[inherit] pl-[calc(50%-1rem)]" />;',
    },
    {
      name: 'allows an em offset that aligns an icon to the text beside it',
      code: '<span className="-mt-[.3em] ml-[0.25em]" />;',
    },
    {
      name: 'leaves sizes to the multiplier, which needs every step',
      code: '<div className="h-36 w-5 max-w-140 size-2.5 min-h-13" />;',
    },
    {
      name: 'leaves copy that mentions a utility alone',
      code: '<Note text="Spacing rungs such as p-13 used to resolve" aria-label="gap-5" />;',
    },
    {
      name: 'leaves strings outside a class list alone',
      code: "const help = 'Use gap-5 sparingly'; log('p-13');",
    },
    {
      name: 'leaves strings the code tests, which never become classes',
      code: "<div className={cn(preset === 'gap-5' && 'gap-4', ratio > 'p-5' ? 'p-2' : 'p-3', size !== 'p-13' || 'm-2')} />;",
    },
    {
      name: 'leaves the values of a clsx object, which are conditions',
      code: "<div className={cn({ 'gap-4': enabled && 'gap-5', 'p-2': size === 'p-5' })} />;",
    },
    {
      name: 'leaves the values of a clsx object behind a ternary, an && or an array',
      code: "<div className={cn(active ? { 'gap-4': enabled && 'gap-5' } : {}, dense && { 'p-2': size === 'p-5' }, [{ 'm-2': gap === 'm-5' }])} />;",
    },
    {
      name: 'leaves the dynamic part of a template literal to the caller',
      code: '<div className={`gap-${gap} p-4`} />;',
    },
    {
      name: 'reads a custom ladder from the options',
      code: '<div className="gap-5" />;',
      options: [{ scale: ['0', '5'] }],
    },
  ],
  invalid: [
    {
      name: 'names the two rungs on either side of a stray gap',
      code: '<div className="flex flex-col gap-5" />;',
      errors: [{ message: `gap-5 is off the spacing scale ${scale}. Use gap-4 (16px) or gap-6 (24px).` }],
    },
    {
      name: 'reports the class a condition picks, not the value it compares',
      code: "<div className={cn(preset === 'gap-5' && 'gap-5', variant === 'p-2' ? 'p-5' : 'p-2')} />;",
      errors: [
        { message: `gap-5 is off the spacing scale ${scale}. Use gap-4 (16px) or gap-6 (24px).` },
        { message: `p-5 is off the spacing scale ${scale}. Use p-4 (16px) or p-6 (24px).` },
      ],
    },
    {
      name: 'reports the key of a clsx object and the values of a cva config, which are classes',
      code: "<div className={cn({ 'gap-5': enabled })} />;\nconst row = cva('p-2', { variants: { size: { sm: 'p-5' } } });",
      errors: [
        { message: `gap-5 is off the spacing scale ${scale}. Use gap-4 (16px) or gap-6 (24px).` },
        { message: `p-5 is off the spacing scale ${scale}. Use p-4 (16px) or p-6 (24px).` },
      ],
    },
    {
      name: 'reports the key of a clsx object behind a ternary',
      code: "<div className={cn(active ? { 'gap-5': enabled && 'gap-4' } : {})} />;",
      errors: [{ message: `gap-5 is off the spacing scale ${scale}. Use gap-4 (16px) or gap-6 (24px).` }],
    },
    {
      name: 'keeps the variant and the sign in the suggestion',
      code: '<section className="-mx-5 sm:px-10" />;',
      errors: [
        { message: `-mx-5 is off the spacing scale ${scale}. Use -mx-4 (16px) or -mx-6 (24px).` },
        { message: `sm:px-10 is off the spacing scale ${scale}. Use sm:px-8 (32px) or sm:px-12 (48px).` },
      ],
    },
    {
      name: 'maps an arbitrary length onto the ladder',
      code: '<div className="p-[13px] gap-[0.6rem]" />;',
      errors: [
        { message: `p-[13px] is off the spacing scale ${scale}. Use p-3 (12px) or p-4 (16px).` },
        { message: `gap-[0.6rem] is off the spacing scale ${scale}. Use gap-2 (8px) or gap-3 (12px).` },
      ],
    },
    {
      name: 'adds up a calc() of steps and pixels',
      code: '<div className="ml-[calc(--spacing(1.5)+--spacing(2))] py-[calc(--spacing(2)+1px)]" />;',
      errors: [
        {
          message: `ml-[calc(--spacing(1.5)+--spacing(2))] is off the spacing scale ${scale}. Use ml-3 (12px) or ml-4 (16px).`,
        },
        { message: `py-[calc(--spacing(2)+1px)] is off the spacing scale ${scale}. Use py-2 (8px) or py-3 (12px).` },
      ],
    },
    {
      name: 'points a written-out rung at its utility',
      code: '<div className="p-[12px] gap-[calc(--spacing(1)+--spacing(1))]" />;',
      errors: [
        { message: 'p-[12px] is a rung written out. Use p-3 (12px).' },
        { message: 'gap-[calc(--spacing(1)+--spacing(1))] is a rung written out. Use gap-2 (8px).' },
      ],
    },
    {
      name: 'flags an arbitrary value that is not a length it can place',
      code: '<div className="px-[3vw]" />;',
      errors: [{ message: `px-[3vw] is off the spacing scale ${scale}. Use one of its rungs.` }],
    },
    {
      name: 'flags half rungs between 8 and 16px',
      code: '<div className="py-2.5 px-3.5 space-y-5 gap-x-7" />;',
      errors: 4,
    },
    {
      name: 'checks cn() arguments and both branches of a condition',
      code: "<div className={cn('flex', dense ? 'gap-1' : 'gap-5', open && 'pb-10')} />;",
      errors: 2,
    },
    {
      name: 'checks cva() variants',
      code: "const card = cva('rounded-xl', { variants: { density: { default: 'p-5', compact: 'p-2' } } });",
      errors: 1,
    },
    {
      name: 'checks a variable that holds a class list',
      code: "const rowClass = 'flex items-center gap-2.5 py-3';",
      errors: 1,
    },
    {
      name: 'checks the static part of a template literal',
      code: '<div className={`flex gap-5 ${tone}`} />;',
      errors: 1,
    },
    {
      name: 'checks a className passed under another name',
      code: '<Popover contentClassName="p-5" />;',
      errors: 1,
    },
  ],
});
