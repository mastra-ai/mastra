import { RuleTester } from 'oxlint/plugins-dev';
import { describe, it } from 'vitest';

import plugin from '../../oxlint/index.js';

RuleTester.describe = (name, run) => {
  if (name === 'valid') return describe('when a button shows loading through its loading prop or has no loader', run);
  if (name === 'invalid') return describe('when a button shows loading another way', run);
  return describe(name, run);
};
RuleTester.it = it;

const tester = new RuleTester({ languageOptions: { parserOptions: { lang: 'tsx' } } });
const imports = "import { IconPlusMedium } from '@mastra/playground-ui/icons/central/IconPlusMedium';";
const jsx = (code: string, before = '') => `${imports} ${before} const view = ${code};`;
const loader = (name = 'Button') => ({
  message: `Show loading with <${name}>'s \`loading\` prop, not a loader inside it.`,
});

tester.run('button-loading', plugin.rules['button-loading'], {
  valid: [
    {
      name: 'stops at a constant that refers back to itself',
      code: jsx(
        '<Button loading={saving} icon={glyph}>Save</Button>',
        'const glyph = enabled ? <IconPlusMedium /> : false && glyph;',
      ),
    },
    { name: 'allows a loader beside the button', code: jsx('<div><Spinner /><Button>Save</Button></div>') },
    {
      name: 'allows an icon whose spin is written off',
      code: jsx('<Button icon={<IconRefresh spin={false} />}>Save</Button>'),
    },
    {
      name: 'allows a loader in a prop that is not rendered in the button',
      code: jsx('<Button render={<Link icon={<Spinner />} />}>Save</Button>'),
    },
    {
      name: 'ignores other components',
      code: jsx("<DropdownMenu.Item loading={saving}><Spinner /> {saving ? 'Saving…' : 'Save'}</DropdownMenu.Item>"),
    },
    {
      name: 'checks only the components it is given',
      code: jsx('<Button><Spinner /> Save</Button>'),
      options: [{ components: ['LinkButton'] }],
    },
    {
      name: 'allows a label that says what is happening while it loads',
      code: jsx("<Button loading={save.isPending}>{save.isPending ? 'Saving…' : 'Save'}</Button>"),
    },
  ],
  invalid: [
    {
      name: 'flags a spin class held in a constant',
      code: jsx(
        '<Button icon={<IconPlusMedium className={spinClass} />}>Refresh</Button>',
        "const spinClass = 'animate-spin';",
      ),
      errors: [loader()],
    },
    {
      name: "flags a Spinner passed through a wrapper's children prop",
      code: jsx('<Button><span children={<Spinner />} /> Save</Button>'),
      errors: [loader()],
    },
    {
      name: 'reports a shared spinner on the line of each button that uses it',
      code: [
        imports,
        'const spinner = <Spinner />;',
        'const view = (',
        '  <>',
        '    <Button>{spinner} Save</Button>',
        '    <Button icon={spinner}>Retry</Button>',
        '  </>',
        ');',
      ].join('\n'),
      errors: [
        { ...loader(), line: 5 },
        { ...loader(), line: 6 },
      ],
    },
    {
      name: 'flags the buttons that take the same prop',
      code: jsx(
        '<><AlertDialog.Action><Spinner /></AlertDialog.Action><Notice.Button><Spinner /> Retry</Notice.Button></>',
      ),
      errors: [loader('AlertDialog.Action'), loader('Notice.Button')],
    },
    { name: 'flags a Spinner child', code: jsx('<Button><Spinner /> Save</Button>'), errors: [loader()] },
    {
      name: 'flags a Spinner in icon and iconEnd',
      code: jsx('<Button icon={<Spinner />} iconEnd={busy && <Spinner />}>Save</Button>'),
      errors: [loader(), loader()],
    },
    {
      name: 'flags a Spinner in an icon slot chosen by a condition',
      code: jsx('<Button icon={busy ? <Spinner size="sm" /> : <IconPlusMedium />}>Save</Button>'),
      errors: [loader()],
    },
    {
      name: 'flags a Spinner in wrappers',
      code: jsx('<Button><><span><Spinner /></span> Save</></Button>'),
      errors: [loader()],
    },
    {
      name: 'flags a Spinner from a constant',
      code: jsx('<Button icon={icon}>Save</Button>', 'const icon = busy ? <Spinner /> : <IconPlusMedium />;'),
      errors: [loader()],
    },
    {
      name: 'flags an icon that spins',
      code: jsx('<Button icon={<IconLoadingCircle className="motion-safe:animate-spin" />}>Save</Button>'),
      errors: [loader()],
    },
    {
      name: 'flags an icon spun by its spin prop, always or on a condition',
      code: jsx(
        '<Button icon={<IconLoadingCircle spin />}>Save</Button>; <Button><IconRefresh spin={busy} /></Button>',
      ),
      errors: [loader(), loader()],
    },
    {
      name: 'flags an icon that spins on a condition',
      code: jsx("<Button><IconRefresh className={cn('size-4', busy && 'animate-spin')} /></Button>"),
      errors: [loader()],
    },
    {
      name: 'flags a loader beside loading',
      code: jsx('<Button loading={busy} icon={<Spinner />}>Save</Button>'),
      errors: [loader()],
    },
    {
      name: 'flags a Spinner in the children prop',
      code: jsx('<Button children={<Spinner />} />'),
      errors: [loader()],
    },
    {
      name: 'flags a loader and the label beside it',
      code: jsx("<Button loading={saving}>{saving ? <><Spinner /> Saving…</> : 'Save'}</Button>"),
      errors: [loader()],
    },
  ],
});
