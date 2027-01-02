import { RuleTester } from 'oxlint/plugins-dev';
import { describe, it } from 'vitest';

import plugin from '../../oxlint/index.js';

RuleTester.describe = (name, run) => {
  if (name === 'valid') return describe("when a Notice's buttons are in its action prop", run);
  if (name === 'invalid') return describe("when a button is among a Notice's children", run);
  return describe(name, run);
};
RuleTester.it = it;

const tester = new RuleTester({ languageOptions: { parserOptions: { lang: 'tsx' } } });
const jsx = (code: string) => `const view = ${code};`;
const flagged = {
  message:
    'Pass a Notice\'s buttons through its `action` prop, not its children: children stack in a column and stretch a button across the notice. Use `actionPlacement="end"` for a right-side action.',
};

tester.run('notice-action', plugin.rules['notice-action'], {
  valid: [
    {
      name: 'allows Notice.Button in action',
      code: jsx(
        '<Notice variant="info" action={<Notice.Button onClick={retry}>Retry</Notice.Button>}><Notice.Message>Failed</Notice.Message></Notice>',
      ),
    },
    {
      name: 'allows a Button in action with end placement',
      code: jsx('<Notice variant="info" actionPlacement="end" action={<Button>Open</Button>}>Text</Notice>'),
    },
    {
      name: 'allows several actions in a fragment',
      code: jsx(
        '<Notice variant="info" action={<><Notice.Button>Retry</Notice.Button><Notice.Button>Help</Notice.Button></>}>Text</Notice>',
      ),
    },
    {
      name: 'allows a link inside the message',
      code: jsx('<Notice variant="info"><Notice.Message>See <Link href="/x">docs</Link></Notice.Message></Notice>'),
    },
    {
      name: 'allows a button nested inside other content',
      code: jsx(
        '<Notice variant="info"><div className="flex"><code>key</code><CopyButton content="key" /></div></Notice>',
      ),
    },
    {
      name: 'allows a Notice.Button kept in a constant and passed to action',
      code: 'const retry = <Notice.Button>Retry</Notice.Button>; const view = <Notice variant="info" action={retry}>Text</Notice>;',
    },
    {
      name: 'ignores buttons outside a Notice',
      code: jsx('<div><Button>Save</Button></div>'),
    },
  ],
  invalid: [
    {
      name: 'flags a Button child',
      code: jsx('<Notice variant="info"><Notice.Message>Failed</Notice.Message><Button>Retry</Button></Notice>'),
      errors: [flagged],
    },
    {
      name: 'flags a Notice.Button child',
      code: jsx(
        '<Notice variant="info"><Notice.Message>Failed</Notice.Message><Notice.Button>Retry</Notice.Button></Notice>',
      ),
      errors: [flagged],
    },
    {
      name: 'flags a Notice.Button wrapped to keep it from stretching',
      code: jsx(
        '<Notice variant="info"><div className="self-start"><Notice.Button>Retry</Notice.Button></div></Notice>',
      ),
      errors: [flagged],
    },
    {
      name: 'flags buttons behind a condition or in a fragment',
      code: jsx(
        '<Notice variant="info">{canRetry ? <Button>Retry</Button> : null}{open && <IconButton />}<><button type="button">Go</button></></Notice>',
      ),
      errors: [flagged, flagged, flagged],
    },
  ],
});
