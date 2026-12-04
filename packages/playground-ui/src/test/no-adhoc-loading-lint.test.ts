import { RuleTester } from 'oxlint/plugins-dev';
import { describe, it } from 'vitest';

import plugin from '../../oxlint/index.js';

RuleTester.describe = (name, run) => {
  if (name === 'valid') return describe('when loading comes from a component or a button in flight', run);
  if (name === 'invalid') return describe('when app code draws its own loader', run);
  return describe(name, run);
};
RuleTester.it = it;

const tester = new RuleTester({ languageOptions: { parserOptions: { lang: 'tsx' } } });
const jsx = (code: string) => `const view = ${code};`;
const error = {
  message:
    'Use the loading state of the component that loads (Table/DataList loading rows, a card .Skeleton, SkeletonText), the page layout, or <Button loading>, not an ad-hoc loader.',
};

tester.run('no-adhoc-loading', plugin.rules['no-adhoc-loading'], {
  valid: [
    { name: 'allows a button in flight', code: jsx('<Button loading={isSaving}>Save</Button>') },
    {
      name: "allows a component's own skeleton",
      code: jsx('<RoutingPage.Skeleton />'),
      options: [{ components: ['Spinner', 'BrandLoader', 'Skeleton'] }],
    },
    { name: 'allows the Skeleton primitive by default', code: jsx('<Skeleton className="h-4 w-20" />') },
    { name: 'allows component loading states', code: jsx('<DataList.LoadingRows label="Loading agents" />') },
    { name: 'allows a loading label prop', code: jsx('<Skeleton aria-label="Loading agents" />') },
    { name: 'allows other animations', code: jsx('<div className="animate-shimmer" />') },
    { name: 'allows copy that only mentions loading', code: jsx('<p>Lazy loading is on</p>') },
  ],
  invalid: [
    { name: 'reports a spinner in content', code: jsx('<div><Spinner /></div>'), errors: [error] },
    {
      name: 'reports a spinner passed to a button',
      code: jsx('<Button icon={<Spinner />}>Save</Button>'),
      errors: [error],
    },
    {
      name: 'reports the Skeleton primitive when apps list it',
      code: jsx('<Skeleton className="h-4 w-20" />'),
      options: [{ components: ['Spinner', 'BrandLoader', 'Skeleton'] }],
      errors: [error],
    },
    { name: 'reports a brand loader', code: jsx('<BrandLoader fill="screen" />'), errors: [error] },
    { name: 'reports a pulsing block', code: jsx('<div className="h-4 animate-pulse rounded" />'), errors: [error] },
    { name: 'reports a spinning icon', code: jsx('<Icon className={`size-4 animate-spin`} />'), errors: [error] },
    {
      name: 'reports a pulse behind a variant',
      code: jsx('<span className="motion-safe:animate-pulse" />'),
      errors: [error],
    },
    {
      name: 'reports a loading placeholder',
      code: jsx('<Combobox placeholder="Loading models..." />'),
      errors: [error],
    },
    { name: 'reports loading copy', code: jsx('<p>Loading…</p>'), errors: [error] },
    { name: 'reports loading copy in an expression', code: jsx("<p>{'Loading agents...'}</p>"), errors: [error] },
  ],
});
