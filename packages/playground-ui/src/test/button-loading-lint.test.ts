import { RuleTester } from 'oxlint/plugins-dev';
import { describe, it } from 'vitest';

import plugin from '../../oxlint/index.js';

RuleTester.describe = (name, run) => {
  if (name === 'valid') return describe('when a button shows loading through its loading prop', run);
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
const label = (name = 'Button') => ({
  message: `Keep <${name}>'s label the same while it loads: \`loading\` already shows it.`,
});
const progress = (name = 'Button') => ({
  message: `Show progress with <${name}>'s \`loading\` prop and keep its label, not a label that switches to say it's working.`,
});

tester.run('button-loading', plugin.rules['button-loading'], {
  valid: [
    { name: 'allows a label that stays', code: jsx('<Button loading={save.isPending}>Save</Button>') },
    {
      name: 'allows a label that changes with other state',
      code: jsx("<Button loading={save.isPending}>{editing ? 'Save' : 'Create'}</Button>"),
    },
    {
      name: 'allows a label from another member of the same object',
      code: jsx("<Button loading={save.isPending}>{save.isError ? 'Try again' : 'Save'}</Button>"),
    },
    {
      name: 'stops at a constant that refers back to itself',
      code: jsx(
        '<Button loading={saving} icon={glyph}>Save</Button>',
        'const glyph = enabled ? <IconPlusMedium /> : false && glyph;',
      ),
    },
    {
      name: 'reads a label split over lines the way JSX renders it',
      code: jsx("<Button loading={saving}>{saving ? <>Save\n  draft</> : 'Save draft'}</Button>"),
    },
    {
      name: 'allows a fallback to the label a constant shows while loading',
      code: jsx("<Button loading={Boolean(label)}>{label || 'Save'}</Button>", "const label = saving ? 'Save' : '';"),
    },
    {
      name: 'allows a fallback to a prop that a constant shows while loading',
      code: `${imports} function Localized({ saving, title }) { const caption = saving ? title : ''; return <Button loading={Boolean(caption)}>{caption || title}</Button>; }`,
    },
    {
      name: 'allows a localized fallback that renders the same label either way',
      code: jsx("<Button loading={saving}>{(saving && t('save')) || t('save')}</Button>"),
    },
    {
      name: 'allows a fallback that renders the same label either way',
      code: jsx("<Button loading={saving}>{(saving && 'Save') || 'Save'}</Button>"),
    },
    {
      name: 'allows a fallback on state other than loading',
      code: jsx("<Button loading={saving}>{label || 'Save'}</Button>"),
    },
    {
      name: 'allows a label that changes with a state the button is not disabled by',
      code: jsx("<Button disabled={!form.isDirty}>{save.isPending ? 'Saving…' : 'Save'}</Button>"),
    },
    {
      name: 'allows a disabled button whose label changes to something other than progress',
      code: jsx("<Button disabled={plan.isCurrent}>{plan.isCurrent ? 'Current plan' : 'Upgrade'}</Button>"),
    },
    {
      name: 'allows a progress label kept apart from another member of the same object',
      code: jsx("<Button disabled={save.isPending}>{save.isError ? 'Retrying' : 'Save'}</Button>"),
    },
    {
      name: 'allows an -ing word that names a destination',
      code: jsx("<Button disabled={plan.isCurrent}>{plan.isCurrent ? 'Billing settings' : 'Choose plan'}</Button>"),
    },
    {
      name: 'allows a progress label on a value of the state the button is not disabled by',
      code: jsx("<Button disabled={status === 'done'}>{status === 'saving' ? 'Saving…' : 'Save'}</Button>"),
    },
    {
      name: 'allows a progress label on a falsy value of a state the button is disabled by when truthy',
      code: jsx("<Button disabled={Boolean(status)}>{status === 0 ? 'Saving…' : 'Save'}</Button>"),
    },
    {
      name: 'allows a progress label on false under a disabled that only rules out false',
      code: jsx("<Button disabled={status !== false}>{status === false ? 'Saving…' : 'Save'}</Button>"),
    },
    {
      name: 'allows a progress label on an empty string under a disabled that only rules it out',
      code: jsx("<Button disabled={status !== ''}>{status === '' ? 'Saving…' : 'Save'}</Button>"),
    },
    {
      name: 'allows a loose comparison that also matches a falsy value',
      code: jsx("<Button disabled={Boolean(status)}>{status == '0' ? 'Saving…' : 'Save'}</Button>"),
    },
    {
      name: 'allows a progress label shown while the button is enabled',
      code: jsx("<Button disabled={saving}>{saving ? 'Save' : 'Saving…'}</Button>"),
    },
    {
      name: 'allows a progress label on a button disabled by a literal',
      code: jsx("<Button disabled>{saving ? 'Saving…' : 'Save'}</Button>"),
    },
    {
      name: 'allows a label that changes with one side of an && that loading gets',
      code: jsx("<Button loading={open && refreshing}>{open ? 'Close' : 'Open'}</Button>"),
    },
    {
      name: 'allows a finished label that waits for loading to end',
      code: jsx("<Button loading={saving}>{!saving && saved ? 'Saved' : 'Save'}</Button>"),
    },
    {
      name: 'allows a test that only shares its text with a partly negated loading',
      code: jsx("<Button loading={!draft && saving}>{draft && saving ? 'Save draft' : 'Save'}</Button>"),
    },
    {
      name: 'allows a finished label that waits for a negated loading to end',
      code: jsx("<Button loading={!ready}>{ready && saved ? 'Saved' : 'Save'}</Button>"),
    },
    { name: 'allows a button that always loads', code: jsx('<Button loading>{busy ? "Saving" : "Save"}</Button>') },
    {
      name: 'allows branches that render the same',
      code: jsx("<Button loading={saving}>{saving ? 'Save' : 'Save'}</Button>"),
    },
    {
      name: 'allows strings that only differ in whitespace, which render the same',
      code: jsx("<Button loading={saving}>{saving ? 'Save  draft' : 'Save draft'}</Button>"),
    },
    {
      name: 'allows a test against a string that only differs in its spaces',
      code: jsx("<Button loading={state === 'in progress'}>{state === 'inprogress' ? 'Resume' : 'Start'}</Button>"),
    },
    {
      name: 'allows a test against a string that holds ?.',
      code: jsx("<Button loading={state === 'a?.b'}>{state === 'a.b' ? 'Resume' : 'Start'}</Button>"),
    },
    {
      name: 'allows a test against a regex that only differs in its spaces',
      code: jsx("<Button loading={/in progress/.test(state)}>{/inprogress/.test(state) ? 'Resume' : 'Start'}</Button>"),
    },
    {
      name: 'allows branches with the same words in other markup',
      code: jsx("<Button loading={saving}>{saving ? <><IconStop /> <b>Save all</b></> : 'Save all'}</Button>"),
    },
    {
      name: 'allows a class inside the label to change',
      code: jsx("<Button loading={saving}><span className={saving ? 'a' : 'b'}>Save</span></Button>"),
    },
    {
      name: 'allows a callback inside the label',
      code: jsx("<Button loading={saving}>{items.map(item => (saving ? 'Saving' : item))}</Button>"),
    },
    {
      name: 'allows an icon that changes, which is not a label',
      code: jsx('<Button loading={saving} icon={saving ? <IconStop /> : <IconPlusMedium />}>Save</Button>'),
    },
    {
      name: 'allows a glyph that changes in an icon button',
      code: jsx('<Button size="icon-sm" loading={saving}>{saving ? <IconStop /> : <IconPlusMedium />}</Button>'),
    },
    {
      name: 'allows a tooltip that changes beside a label',
      code: jsx("<Button loading={saving} tooltip={saving ? 'Wait for it to finish' : undefined}>Save</Button>"),
    },
    {
      name: 'allows a tooltip that changes when an aria-label names the button',
      code: jsx(
        '<Button size="icon-sm" loading={saving} aria-label="Save" tooltip={saving ? "Saving…" : "Save"}><IconPlusMedium /></Button>',
      ),
    },
    {
      name: 'allows a label from a destructured value or a parameter',
      code: jsx('<Button loading={saving}>{label}</Button>', 'const { label } = copy;'),
    },
    {
      name: 'allows a reassignable label',
      code: jsx('<Button loading={saving}>{label}</Button>', "let label = saving ? 'Saving…' : 'Save';"),
    },
    { name: 'allows a loader beside the button', code: jsx('<div><Spinner /><Button>Save</Button></div>') },
    {
      name: 'allows a loader in a prop that is not rendered in the button',
      code: jsx('<Button render={<Link icon={<Spinner />} />}>Save</Button>'),
    },
    {
      name: 'allows a DialogAction whose Dialog is pending on something else',
      code: jsx("<Dialog pending={saving}><DialogAction>{editing ? 'Save' : 'Create'}</DialogAction></Dialog>"),
    },
    {
      name: "leaves a Dialog's pending to the DialogAction without its own loading",
      code: jsx(
        "<Dialog pending={busy}><DialogAction loading={saving}>{busy ? 'Working' : 'Save'}</DialogAction></Dialog>",
      ),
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
  ],
  invalid: [
    {
      name: 'flags a label whose words differ once JSX joins its lines',
      code: jsx("<Button loading={saving}>{saving ? <span>Save\n  draft</span> : 'Savedraft'}</Button>"),
      errors: [label()],
    },
    {
      name: 'flags a fallback that loading switches off',
      code: jsx("<Button loading={saving}>{saving || 'Save'}</Button>"),
      errors: [label()],
    },
    {
      name: 'flags a label that switches to progress on the state that disables the button',
      code: jsx("<Button disabled={save.isPending}>{save.isPending ? 'Saving…' : 'Save'}</Button>"),
      errors: [progress()],
    },
    {
      name: 'flags a progress label when the disabled state has more to it',
      code: jsx(
        "<Button disabled={update.isPending || !form.isDirty}>{update.isPending ? 'Saving…' : 'Save changes'}</Button>",
      ),
      errors: [progress()],
    },
    {
      name: 'flags a progress label on a comparison against the same state',
      code: jsx("<Button disabled={pending !== null}>{pending === 'approve' ? 'Approving…' : 'Approve'}</Button>"),
      errors: [progress()],
    },
    {
      name: 'flags a progress label on a truthy value of a state the button is disabled by',
      code: jsx("<Button disabled={Boolean(status)}>{status === 'saving' ? 'Saving…' : 'Save'}</Button>"),
      errors: [progress()],
    },
    {
      name: 'flags a progress label without an ellipsis, through a constant',
      code: jsx(
        "<Button disabled={busy}>{switching ? 'Signing out' : 'Switch account'}</Button>",
        'const busy = switching || other;',
      ),
      errors: [progress()],
    },
    {
      name: 'flags a progress label shown with &&',
      code: jsx("<Button disabled={saving}>{saving && 'Saving'}{!saving && 'Save'}</Button>"),
      errors: [progress()],
    },
    {
      name: 'flags a progress label on one side of an && the button is disabled by',
      code: jsx(
        "<Button disabled={refresh.isPending}>{refresh.isPending && refresh.variables?.id === id ? 'Reading…' : 'Refresh'}</Button>",
      ),
      errors: [progress()],
    },
    {
      name: 'flags a progress label on a fetching state',
      code: jsx(
        "<Button disabled={list.isFetchingNextPage}>{list.isFetchingNextPage ? 'Loading' : 'Load more'}</Button>",
      ),
      errors: [progress()],
    },
    {
      name: 'flags a Notice.Button that switches to progress',
      code: jsx(
        "<Notice.Button disabled={retry.isPending}>{retry.isPending ? 'Retrying…' : 'Retry now'}</Notice.Button>",
      ),
      errors: [progress('Notice.Button')],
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
      name: 'flags a label that changes with loading',
      code: jsx("<Button loading={saving}>{saving ? 'Saving…' : 'Save'}</Button>"),
      errors: [label()],
    },
    {
      name: 'flags the same member expression, optional or not',
      code: jsx("<Button loading={save?.isPending}>{save.isPending ? 'Saving…' : 'Save'}</Button>"),
      errors: [label()],
    },
    {
      name: 'flags the same comparison, negated',
      code: jsx("<Button loading={state === 'saving'}>{state !== 'saving' ? 'Save' : 'Saving…'}</Button>"),
      errors: [label()],
    },
    {
      name: 'flags a negation',
      code: jsx("<Button loading={saving}>{!saving ? 'Save' : 'Saving…'}</Button>"),
      errors: [label()],
    },
    {
      name: 'flags a variable against the same word as text, and words that only differ in spacing',
      code: jsx("<Button loading={saving}>{saving ? action : 'action'} {saving ? 'Set up' : 'Setup'}</Button>"),
      errors: [label(), label()],
    },
    {
      name: 'flags the opposite of a negated loading',
      code: jsx("<Button loading={!ready}>{ready ? 'Save' : 'Waiting…'}</Button>"),
      errors: [label()],
    },
    {
      name: 'flags the opposite of a negated compound loading',
      code: jsx("<Button loading={!(ready || skipped)}>{ready || skipped ? 'Save' : 'Waiting…'}</Button>"),
      errors: [label()],
    },
    {
      name: 'flags the opposite of a compared loading',
      code: jsx("<Button loading={state !== 'ready'}>{state === 'ready' ? 'Save' : 'Waiting…'}</Button>"),
      errors: [label()],
    },
    {
      name: 'flags the opposite of a negated comparison',
      code: jsx("<Button loading={!(state === 'ready')}>{state === 'ready' ? 'Save' : 'Waiting…'}</Button>"),
      errors: [label()],
    },
    {
      name: 'flags a comparison with its sides the other way around',
      code: jsx("<Button loading={'saving' === state}>{state === 'saving' ? 'Saving…' : 'Save'}</Button>"),
      errors: [label()],
    },
    {
      name: 'flags children in an array',
      code: jsx("<Button loading={saving}>{[saving ? 'Saving…' : 'Save', <Spinner key=\"spinner\" />]}</Button>"),
      errors: [label(), loader()],
    },
    {
      name: 'flags loading made a boolean',
      code: jsx("<Button loading={Boolean(saving)}>{!!saving ? 'Saving…' : 'Save'}</Button>"),
      errors: [label()],
    },
    {
      name: 'flags text rendered on a condition',
      code: jsx("<Button loading={saving}>Save{saving && '…'}</Button>"),
      errors: [label()],
    },
    {
      name: 'flags a template string',
      code: jsx("<Button loading={saving}>{`${saving ? 'Saving' : 'Save'} ${name}`}</Button>"),
      errors: [label()],
    },
    {
      name: 'flags text joined with +',
      code: jsx("<Button loading={saving}>{(saving ? 'Saving ' : 'Save ') + name}</Button>"),
      errors: [label()],
    },
    {
      name: 'flags labels from variables',
      code: jsx('<Button loading={saving}>{saving ? pendingLabel : label}</Button>'),
      errors: [label()],
    },
    {
      name: 'flags a label in an element',
      code: jsx('<Button loading={saving}>{saving ? <span>Saving…</span> : <span>Save</span>}</Button>'),
      errors: [label()],
    },
    {
      name: 'flags a nested condition',
      code: jsx("<Button loading={saving}>{saving ? 'Saving…' : editing ? 'Save' : 'Create'}</Button>"),
      errors: [label()],
    },
    {
      name: 'flags the other way around',
      code: jsx("<Button loading={saving}>{editing ? (saving ? 'Saving…' : 'Save') : 'Create'}</Button>"),
      errors: [label()],
    },
    {
      name: 'flags one side of an || that loading gets',
      code: jsx("<Button loading={saving || refreshing}>{saving ? 'Saving…' : 'Save'}</Button>"),
      errors: [label()],
    },
    {
      name: 'flags a test that holds with loading and something else',
      code: jsx("<Button loading={saving}>{saving || done ? 'Saved' : 'Save'}{saving && draft && '…'}</Button>"),
      errors: [label(), label()],
    },
    {
      name: 'flags a label from a constant',
      code: jsx('<Button loading={saving}>{label}</Button>', "const label = saving ? 'Saving…' : 'Save';"),
      errors: [label()],
    },
    {
      name: 'flags a state behind a constant',
      code: jsx(
        "<Button loading={busy}>{save.isPending ? 'Saving…' : 'Save'}</Button>",
        'const busy = save.isPending || load.isPending;',
      ),
      errors: [label()],
    },
    {
      name: 'flags an aria-label',
      code: jsx('<Button loading={saving} aria-label={saving ? "Saving" : "Save"}><IconPlusMedium /></Button>'),
      errors: [label()],
    },
    {
      name: 'flags the tooltip that names an icon button',
      code: jsx(
        '<Button size="icon-sm" loading={saving} tooltip={saving ? "Saving" : "Save"}><IconPlusMedium /></Button>',
      ),
      errors: [label()],
    },
    {
      name: 'flags the children prop',
      code: jsx("<Button loading={saving} children={saving ? 'Saving…' : 'Save'} />"),
      errors: [label()],
    },
    {
      name: 'flags a Spinner in the children prop',
      code: jsx('<Button children={<Spinner />} />'),
      errors: [loader()],
    },
    {
      name: "flags a DialogAction that changes with its Dialog's pending",
      code: jsx("<Dialog pending={saving}><DialogAction>{saving ? 'Saving…' : 'Save'}</DialogAction></Dialog>"),
      errors: [label('DialogAction')],
    },
    {
      name: 'flags a loader and the label beside it',
      code: jsx("<Button loading={saving}>{saving ? <><Spinner /> Saving…</> : 'Save'}</Button>"),
      errors: [label(), loader()],
    },
    {
      name: 'flags the buttons that take the same prop',
      code: jsx(
        '<><AlertDialog.Action><Spinner /></AlertDialog.Action><Notice.Button><Spinner /> Retry</Notice.Button></>',
      ),
      errors: [loader('AlertDialog.Action'), loader('Notice.Button')],
    },
  ],
});
