# @mastra/playground-ui

Reusable React components, hooks, domains, and design tokens used by Mastra Studio. It provides the UI building blocks for logs, memory, metrics, traces, and agent management.

## Installation

```bash
npm install @mastra/playground-ui
```

## Usage

In an app that doesn't run Tailwind, import the compiled styles once.

```tsx
import '@mastra/playground-ui/style.css';
import { Button } from '@mastra/playground-ui/components/Button';

export function SaveButton() {
  return <Button>Save</Button>;
}
```

### With a Tailwind build of your own

An app that runs Tailwind v4 (4.3 or later) must not import `style.css`. Compile one sheet instead: import the components' stylesheet uncompiled, and `sources.css` so Tailwind emits the classes the compiled components use.

```css
@import 'tailwindcss';
@import '@mastra/playground-ui/components.css';
@import '@mastra/playground-ui/sources.css';
```

`style.css` holds its own compiled utilities. Loaded next to the app's Tailwind output, every utility the two sheets share is declared twice, and the later copy can override a responsive variant, so a base class such as `flex-col` beats `md:flex-row`. Tailwind's guidance for component libraries is the same: put `@source` in the library's CSS and let the app `@import` it into its own build ([tailwindlabs/tailwindcss#18587](https://github.com/tailwindlabs/tailwindcss/discussions/18587)).

### Fonts

To use Mastra's product fonts, Mona Sans for text and Commit Mono for code, add `fonts.css`. The font files ship inside the package as woff2, and the stylesheet points the font tokens at them. Without it, text uses the system font stacks.

```css
@import '@mastra/playground-ui/fonts.css';
```

### Metadata

Use separate elements for metadata fields. `Metadata` keeps a compact gap between fields, and `Metadata.Item` groups an icon with its label. Fields wrap as space narrows.

Rows that must keep one line, such as cards, menu options, and truncated titles, pass `singleLine`: fields stay on one line and each shrinks with an ellipsis. Give a short field `className="shrink-0"` to keep it whole while a longer one truncates.

```tsx
import { Metadata } from '@mastra/playground-ui/components/Metadata';
import { Txt } from '@mastra/playground-ui/components/Txt';

<Metadata>
  <Metadata.Item>
    <Txt as="span" variant="label">
      v8
    </Txt>
  </Metadata.Item>
  <Metadata.Item>
    <Txt as="span" variant="caption" tone="muted">
      Nov 3, 2026, 10:24 AM
    </Txt>
  </Metadata.Item>
  <Metadata.Item>
    <Txt as="span" variant="caption" tone="muted">
      (current)
    </Txt>
  </Metadata.Item>
</Metadata>;
```

Use normal sentences in tooltips, accessible names, and other plain-text APIs. Parentheses such as `(current)` and missing-value placeholders remain useful; avoid decorative separators or repeated spaces as a substitute for layout. Browser tab titles set through `document.title` keep the `Page | Product` convention.

### Data sizes

Import `formatBytes` from the number utility:

```ts
import { formatBytes } from '@mastra/playground-ui/utils/number';

formatBytes(1536);
formatBytes(0.5, { unit: 'GB' });
formatBytes(2048, { unit: 'GB', autoScale: false });
formatBytes(0.5, { unit: 'GB', autoScale: true });
formatBytes(2048, { unit: 'GB', autoScale: true });
```

These calls return `1.5 KB`, `0.5 GB`, `2048 GB`, `512 MB`, and `2 TB`, respectively.

With no options, `formatBytes(bytes)` keeps its existing automatic byte formatting and rounding. With a source `unit`, the formatter keeps the supplied value and unit unchanged unless `autoScale: true`. The supported units are `B`, `KB`, `MB`, `GB`, `TB`, and `PB`, also exported as the `ByteUnit` type.

Conversions use the helper's existing binary convention: each unit is 1024 of the previous unit, despite the legacy `KB` through `PB` labels. These are not decimal SI conversions, where each step is 1000. Convert decimal measurements to this convention before passing them in.

Automatic scaling stops at B and PB. It rounds bytes and values of 10 or more to whole numbers, and smaller values in larger units to one decimal place. When rounding reaches 1024, the opt-in mode promotes to the next unit, except at PB. Zero becomes `0 B` in automatic mode and keeps its source unit otherwise. Negative, non-finite, null, and undefined measurements return `undefined` in every mode.

### Subtle buttons

Use `variant="subtle"` for a persistent neutral fill, such as a selected view. It keeps the same dimensions as `default`, so switching between the two does not move surrounding controls. Set `aria-pressed` on toggle buttons to expose selection to assistive technology.

```tsx
<Button variant={selected ? 'subtle' : 'default'} aria-pressed={selected}>
  My PRs
</Button>
```

### Loading buttons

Pass `loading` to the button whose action is in progress: it shows the spinner, keeps the button's size and blocks clicks. Don't put a `Spinner` or a spinning icon in a button yourself: the `playground-ui/button-loading` lint rule reports it.

```tsx
<Button variant="primary" icon={<IconPlusMedium />} loading={createProject.isPending} onClick={create}>
  Create project
</Button>
```

- The loader takes the place of the button's icon (`icon`, else `iconEnd`, else the glyph of an icon-only button), so the button keeps its size. A button without an icon gets the loader on the left. Pass the icon through `icon`, not as a child, or it stays beside the loader.
- The label stays: "Create project", not "Creating project…". The person sees which action is running, and the button's name doesn't change under a screen reader.
- Clicks and submits do nothing, and the button keeps focus (`aria-disabled` and `aria-busy` instead of `disabled`). `disabled` only needs the other reasons the button can't be used.
- The button keeps its own colours and the loader takes the icon's: loading isn't the disabled look, which is too faint to read in a light theme.
- The loader appears after 150ms, so an action that finishes sooner changes nothing on screen.
- Other buttons that must wait (Cancel, the second action) are `disabled`, not `loading`.
- In a `Dialog` with `pending`, `DialogAction` is loading on its own. With two actions, pass `loading` to each. `AlertDialog.Action` closes the dialog when clicked; to keep it open while loading, use `Dialog` with `pending`.

### Central Icons

Interface icons come from [Central Icons](https://iconists.co/central), in one style: round, outlined, 2px corners, 2px stroke (`@central-icons-react/round-outlined-radius-2-stroke-2`). Use them for every interface icon. `lucide-react` remains only where Central has no matching glyph, such as `Unplug` or `Network`. Brand and product icons, such as `OpenAIIcon` or `AgentIcon`, stay as their own components.

Each icon is its own module under `@mastra/playground-ui/icons/central/`. An icon inside a design system component, such as a button or menu item, takes its size from that component. Anywhere else, wrap it in `Icon` or give it a `size-icon-*` class. Don't set `size`, `width`, `height` or a size class on an icon: the `playground-ui/icon-size-from-parent` lint rule reports it. The **Icons** docs page in Storybook covers the sizes and the optical inset a few edge-to-edge shapes get. Icons are decorative (`aria-hidden`) unless you pass `aria-label`. Prefer labelling the button or link that contains them.

```tsx
import { Icon } from '@mastra/playground-ui/icons/Icon';
import { IconMagnifyingGlass } from '@mastra/playground-ui/icons/central/IconMagnifyingGlass';

<Icon size="sm">
  <IconMagnifyingGlass />
</Icon>;
```

An icon takes the color of the text around it. To set its own ink, pass `tone`: the `Txt` tones (`muted`, `faint`, `destructive`, `warning`, `success`, `info`…) or a Badge hue (`amber`, `blue`, `purple`…) that tells kinds apart, such as a folder and a script. `hue` inks it with the `--icon-hue` it or an ancestor sets, as a picked icon does. `spin` turns an icon while something runs, and holds it still when the system asks for reduced motion. `Icon` takes the same `tone`.

```tsx
<IconLock tone="muted" />
<IconLoadingCircle spin />
```

The **Icons/All Icons** Storybook story shows every icon available.

#### Adding an icon

The icons are committed to this package, so installing and building need no license key. Adding one requires Mastra's Central Icons license key, from the `CENTRAL MASTRA` item in 1Password.

1. Find the name in Central's [icon list](https://iconists.co/central) or in the Central Figma library, for example `IconArrowRight`.
2. From `packages/playground-ui`, run the generator with the key and the names to add:

   ```bash
   CENTRAL_LICENSE_KEY=<key> pnpm icons:central IconArrowRight IconCalendar
   ```

   It checks the key with Central, installs the pinned package in a temporary directory, writes one TSX module per icon to `src/ds/icons/central/`, and adds the names to `central-icons.json`. Running it with no names regenerates the current set, for example after raising `version` in `central-icons.json`.

3. Commit `src/ds/icons/central/`. Don't edit the generated files by hand.

Only add icons from this one style, and only icons a screen uses. The license covers icons inside Mastra's products. It doesn't cover the complete library, or offering the icons on their own as an icon set or download. See [CENTRAL-ICONS-LICENSE.md](./CENTRAL-ICONS-LICENSE.md). Never commit the license key.

### Icon picker

`IconPicker` lets a user give an entity an icon and a hue. The value is `{ name, hue? }`, such as `{ name: 'rocket', hue: 44 }`: a slug and a whole number of degrees, never a component name or a CSS color. Store them as two columns, or as plain JSON. Without a hue the icon is neutral. The theme sets lightness and chroma per mode, so any hue reads in dark and light.

Parse the stored value on read, draw it with `IconTile`, and place `IconPicker` where the user edits it:

```tsx
import {
  IconPicker,
  IconPickerColors,
  IconPickerContent,
  IconPickerGrid,
  IconPickerHeader,
  IconPickerSearch,
  IconPickerTrigger,
  IconTile,
  parseIconAppearance,
} from '@mastra/playground-ui/components/IconPicker';

const icon = parseIconAppearance(board.icon);

<IconTile appearance={icon} fallback={<IconKanbanView />} />;

<IconPicker value={icon} onValueChange={next => saveBoard({ icon: next })} fallback={<IconKanbanView />}>
  <IconPickerTrigger label="Board icon" />
  <IconPickerContent>
    <IconPickerHeader>
      <IconPickerSearch />
      <IconPickerColors />
    </IconPickerHeader>
    <IconPickerGrid />
  </IconPickerContent>
</IconPicker>;
```

The grid's first cell is the host's `fallback`, drawn in a dashed slot. Picking it sends `undefined`, so the entity goes back to the host default.

`parseIconAppearance` never throws. A name this build doesn't know returns `undefined`, so the host's `fallback` draws. A hue outside 0 to 359 draws neutral. On the server, check only the shape (a short kebab-case name and a whole hue), so a newer UI's icons are never rejected by an older server. `iconAppearanceSchema` is the strict version, for forms.

The names and preset hues (`ICON_HUES`) live in `packages/_internals/icons`, without React, so a server can type and check icons with the same lists. Add a name there and its glyph in `icon-catalog.ts`: a name without a glyph is a type error. Names are permanent: never remove or rename one, because stored data points at it. To change a glyph, point the existing name at the new one in `icon-catalog.ts`. A test fails if a shipped name disappears. The **Design System/Elements/IconPicker** and **IconTile** Storybook stories show every icon, preset and hue.

Factory is the first host. Boards and phases store `icon_name` and `icon_hue` columns, sent as `icon: { name, hue } | null`, and `@mastra/factory` checks only their shape. `phaseAppearance({ kind, icon })` in `@mastra/playground-ui/domains/factory` resolves what a phase draws: its icon, or the default for its `kind`. `PhaseIcon` and `phasePaint` draw from that result, so a lane's glyph and tint always agree. `FactoryBoardsNav` takes the catalog boards as they are, so board icons reach the nav without host code.

### Tool icons

`presentTool` from `@mastra/playground-ui/components/ai/tool-call` gives a tool call its label,
detail, static icon, and animated `AgentIndicator` pose. Use it wherever a tool call is shown, so a
running call and its finished card look the same.

```tsx
import { AgentIndicator } from '@mastra/playground-ui/components/AgentIndicator';
import { presentTool } from '@mastra/playground-ui/components/ai/tool-call';

const { pose, label, detail } = presentTool(call.toolName, call.args);

<AgentIndicator state={pose} />;
```

Always pass the call's arguments. Tools such as `knowledge_page` take an operation (`op` or
`action`), and the icon and label follow it, so deleting a page does not look like editing one.
Workspace prefixes (`mastra_workspace_`), MCP names (`mcp__server__tool`), `namespace.tool` names,
and known aliases resolve to the tool they wrap. Unknown tools and ambiguous names such as
`mcp__catalog__search` keep the generic tool icon.

The **AI / Activity / Tool Icon Families** Storybook story shows every family and lets you switch
actions to watch the morph.

### Tool approvals

`ToolApproval` renders a standalone approval request in the shared activity layout: the tool name
with its decision status, the full tool arguments (file previews included), and the Approve and
Decline actions.

```tsx
import { ToolApproval } from '@mastra/playground-ui/components/ai/tool-approval';

<ToolApproval
  toolName="write_file"
  args={{ path: 'src/agent.ts', content: 'export const name = "Assistant";' }}
  disabled={isSubmitting}
  status={decision}
  onApprove={approve}
  onDecline={decline}
/>;
```

A tool that already renders its own activity composes the parts instead: `ToolApprovalStatus` beside
the tool name, `ToolApprovalActions` in the details while the request is pending.

```tsx
import { ToolApprovalActions, ToolApprovalStatus } from '@mastra/playground-ui/components/ai/tool-approval';

<>
  <ActivityHeadline icon={icon} label={label} badges={<ToolApprovalStatus status={decision} />} />
  {!decision && <ToolApprovalActions toolName="write_file" onApprove={approve} onDecline={decline} />}
</>;
```

The consumer owns submission, error feedback, and the optional `approved` or `declined` status.
A decision removes the actions; clearing it restores them for a retry. `disabled` blocks both
decisions without implying server confirmation. `autoFocus` focuses Approve on mount. Custom
`children` replace the default argument preview. Examples live under **AI / Tool Approval** in Storybook.

### Agent questions

Use `AskUser` to render an agent's `ask_user` payload with shared answer handling:

```tsx
import { AskUser } from '@mastra/playground-ui/components/ai/ask-user';

<AskUser
  payload={{ question: 'Choose a deployment target', options: [{ label: 'Staging' }] }}
  onSubmit={handleAnswerSubmit}
/>;
```

For custom layouts, compose the controls inside `AskUser.Root`. The root owns selection, custom text, validation, and submission. `AskUser.Question` names the group and its inputs for assistive technology.

```tsx
import * as AskUser from '@mastra/playground-ui/components/ai/ask-user';

<AskUser.Root key={prompt.id} selectionMode="single_select" disabled={isSubmitting} onSubmit={handleAnswerSubmit}>
  <AskUser.Body>
    <AskUser.Question>Choose a deployment target</AskUser.Question>
    <AskUser.Options>
      <AskUser.Option value="Staging" description="Validate the release before production.">
        Staging
      </AskUser.Option>
      <AskUser.Option value="Production">Production</AskUser.Option>
      <AskUser.CustomAnswer />
    </AskUser.Options>
    <AskUser.Submit when="custom-answer" className="mt-2" />
  </AskUser.Body>
</AskUser.Root>;
```

Single-select options submit their `value` immediately. `when="custom-answer"` shows the submit control only while **Other…** is selected. For multi-select prompts, use `selectionMode="multi_select"` and omit `when` to keep the submit control visible. You can position the submit control anywhere inside the root.

Selecting **Other…** focuses an inline text field. Empty or whitespace-only text unselects it on blur. Non-empty drafts stay selected, and unchecking **Other…** excludes its text from submission. Answers remain `string` for single-select and free-text prompts, and `string[]` for multi-select prompts.

For a free-text prompt, replace `AskUser.Options` with `AskUser.TextAnswer` and omit `when` from the submit control. Use `AskUser.Pending` for a submitting message or `AskUser.Output` with a `result` to display an answer. Reset the draft by changing the root's `key` when switching prompts. The payload-based card handles question changes automatically.

Interactive examples live under **AI / Ask User** in Storybook, including composed layouts with the submit control outside the options.

### Tables

`Table variant="inset"` renders a data table from the native `table`, `thead`, `tbody`, `tr`, `th`, and `td` elements with the same raised surface as `DataList`. Each part takes its element's props, so `colSpan` and `aria-*` work as they do in HTML, and any component can go in a cell.

```tsx
import { Table } from '@mastra/playground-ui/components/Table';

export function CreditHistory({ credits }: { credits: Credit[] }) {
  return (
    <Table variant="inset" aria-labelledby="credit-history">
      <Table.Header>
        <Table.Row>
          <Table.Head>Type</Table.Head>
          <Table.Head className="w-full">Description</Table.Head>
          <Table.Head align="end">Balance</Table.Head>
        </Table.Row>
      </Table.Header>
      <Table.Body>
        {credits.map(credit => (
          <Table.Row key={credit.id}>
            <Table.Cell>
              <Table.RowLink href={`/billing/credits/${credit.id}`}>{credit.type}</Table.RowLink>
            </Table.Cell>
            <Table.Cell>{credit.title}</Table.Cell>
            <Table.Cell align="end">{credit.balance}</Table.Cell>
          </Table.Row>
        ))}
      </Table.Body>
    </Table>
  );
}
```

- `Table` takes `variant="inset"` for the DataList surface. Omit `variant` to preserve the existing default appearance and sizing. `columnDividers` draws lines between columns in inset mode.
- `Table.Head` takes `align` (`start`, `center`, or `end`).
- `Table.Cell` takes `align` and `tone` (`ink` or `muted`).
- Every column is the same color. Use `Txt tone="muted"` only for secondary text inside a cell, such as a second line, or mute every column except the first.
- `Table.SortButton` goes inside a sortable `Table.Head` and shows the sort arrow.
- `Table.RowLink` makes the whole row a link. `Table.RowButton` makes it a button, for opening a drawer or dialog. Pass `render={<Link to="…" />}` for a router link.
- `Table.Pagination` goes below the table: Previous, numbered pages, and Next. It takes a zero-based `page`, `pageCount`, and `onPageChange`. The caller supplies the current page’s rows, from a local slice or a server query.
- Text is left-aligned; numbers are right-aligned with `align="end"` on the head and cells. Negative amounts keep their minus sign and use `tone="muted"`; never red, since usage isn't an error.
- Rows are at least 36px tall and grow with their content. Cells stay on one line unless you wrap their text in an element with `whitespace-normal`.

Use `Table` for data people read and compare, such as billing history or usage. Use `DataList` for lists of entities people click into, such as agents or traces, which need row keyboard navigation, sticky or reorderable columns, or virtualization. Search and filters go in an `ActionRow` above either one. Choose based on the rows rendered at once, not the total dataset size; large server-paginated datasets can use Table.

The full guide, with recipes for column dividers, editable cells, sorting, client-side and server-side pagination, loading, and empty states, is the **DataDisplay / Table** docs page in Storybook.

Legacy named parts remain supported. `Thead` creates its own row; `Table.Header` takes an explicit `Table.Row`. In inset mode, `className` applies to the outer surface and native props (including `ref` and `style`) apply to the `table`.

### Pagination

`Pagination` is page navigation built from parts, shaped like shadcn's: `Pagination`, `PaginationContent`, `PaginationItem`, `PaginationLink`, `PaginationPrevious`, `PaginationNext`, and `PaginationEllipsis`. The current page wears a raised pill that slides between pages, and a fluid highlight follows the pointer. The caller owns the page.

```tsx
import {
  Pagination,
  PaginationContent,
  PaginationEllipsis,
  PaginationItem,
  PaginationLink,
  PaginationNext,
  PaginationPrevious,
  getPaginationRange,
} from '@mastra/playground-ui/components/Pagination';

<Pagination aria-label="Credit history pages">
  <PaginationContent>
    <PaginationItem>
      <PaginationPrevious disabled={page === 0} onClick={() => setPage(page - 1)} />
    </PaginationItem>
    {getPaginationRange(page, pageCount).map(item => {
      if (item.kind === 'ellipsis') {
        return (
          <PaginationItem key={item.key}>
            <PaginationEllipsis />
          </PaginationItem>
        );
      }
      return (
        <PaginationItem key={item.page}>
          <PaginationLink isActive={item.page === page} onClick={() => setPage(item.page)}>
            {item.page + 1}
          </PaginationLink>
        </PaginationItem>
      );
    })}
    <PaginationItem>
      <PaginationNext disabled={page === pageCount - 1} onClick={() => setPage(page + 1)} />
    </PaginationItem>
  </PaginationContent>
</Pagination>;
```

- Page indexes are zero-based. `getPaginationRange(page, pageCount)` returns the pages to show, with ellipses past seven pages.
- `PaginationLink` renders a button. Pass `render={<a href="?page=2" />}`, or a router link, when each page has a URL.
- `disabled` keeps Previous and Next in place and focusable, and ignores their clicks.
- For a table, `Table.Pagination` takes `page`, `pageCount`, and `onPageChange` and renders this composition for you.

### Semantic color tokens

`theme.css` declares the semantic color tokens (`--background`, `--card`, `--foreground`, and friends) at the document root, so utilities such as `bg-card` and `text-foreground` resolve anywhere in the app, portalled content included. Importing `style.css` once is enough to get both the compiled utilities and those tokens.

Semantic values follow the existing `html.light` mode; dark mode is the default. Override `--card`, `--foreground`, or another semantic variable on an element to recolor its subtree.

#### Surfaces

| Token          | Utility         | Used for                                      |
| -------------- | --------------- | --------------------------------------------- |
| `--background` | `bg-background` | The page canvas                               |
| `--sidebar`    | `bg-sidebar`    | App chrome, one step behind the canvas        |
| `--card`       | `bg-card`       | Cards, panels, settings sections              |
| `--popover`    | `bg-popover`    | Menus, dropdowns, tooltips                    |
| `--dialog`     | `bg-dialog`     | Dialogs, drawers, alert dialogs               |
| `--nested`     | `bg-nested`     | A box inside a card or dialog, with no border |
| `--muted`      | `bg-muted`      | A quiet region inside a container             |

#### Fields

Text fields, textareas, input groups, and the default Select, Combobox, and DateTimePicker triggers read their fill and outline from these tokens. You don't set them at the call site: the page, cards, overlays, dialogs, and boxes painted with `bg-card` set them for every field inside, so the same field is the card color on the page and a light tint inside a card.

| Token                           | Utility             | Used for                                                                                                                           |
| ------------------------------- | ------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `--field`                       | `bg-field`          | Field fill. `--card` on the page, `--field-on-surface` inside a card, overlay, or dialog, `--field-on-nested` on a `bg-nested` box |
| `--field-on-surface`            | none                | Field fill inside a surface: a light tint of the card                                                                              |
| `--field-hover`, `--field-open` | none                | Tint of a field while hovered, and while its menu is open                                                                          |
| `--field-disabled`              | `bg-field-disabled` | Disabled field fill                                                                                                                |
| `--field-rim`                   | none                | Resting outline                                                                                                                    |
| `--field-rim-focus`             | none                | Focus outline                                                                                                                      |

A field in an error state sets `--field-rim` and `--field-rim-focus` to `--destructive-indicator`, so the red outline shows on every surface and stays red while focused.

If your app keeps `style.css` and generates additional semantic utilities, import `@mastra/playground-ui/theme.css` into its Tailwind stylesheet so Tailwind can read the `@theme inline` mappings. `components.css` already includes it.

### Brand colors

The fixed Mastra palette is available as `--color-brand-green`, `--color-brand-orange`, `--color-brand-pink`, `--color-brand-purple`, `--color-brand-blue`, `--color-brand-red`, and `--color-brand-yellow`. These values do not change with the theme. Utilities use names such as `bg-brand-green`.

### Chromatic roles

Eight shared ramps (`red`, `orange`, `amber`, `green`, `cyan`, `blue`, `purple`, and `pink`) run from `50` to `950`. Status roles select steps from those ramps for each theme:

```css
.status {
  background: var(--success-subtle);
  border: 1px solid var(--success-edge);
  color: var(--success-subtle-foreground);
}

.status-dot {
  background: var(--success-indicator);
}
```

The same four suffixes apply to `destructive`, `warning`, and `info`. Backgrounds are opaque. Use `-subtle-foreground` only for text on a `-subtle` surface. Dots, bars, chart marks, and invalid-field borders use `-indicator`. Standalone destructive and warning text and icons use `--destructive-foreground` and `--warning-foreground`, because those indicator fills are too light to read as text in light mode. Success and info text use `-indicator`. The filled destructive button uses `--fill-destructive` and its hover, active, and disabled steps, with `--fill-destructive-foreground` for its text.

Product roles use `--product-{name}` and `--product-{name}-foreground`. Names are `studio`, `server`, `observability`, `factory`, `workers`, and `persistent-server`. Use `ProductAvatar` for the round icon and `ProductBadge` for the icon with its label. Both take a `product` prop and use the matching semantic colors.

```tsx
import { ProductAvatar } from '@mastra/playground-ui/components/ProductAvatar';
import { ProductBadge } from '@mastra/playground-ui/components/ProductBadge';

<ProductAvatar product="studio" />
<ProductBadge product="persistent-server" />
```

Charts use hue-named roles for categories (`--chart-blue`, `--chart-blue-deep`, `--chart-amber`, `--chart-green`, `--chart-purple`, `--chart-orange`, `--chart-pink`, `--chart-red`) and `--chart-sequential-1` through `--chart-sequential-5` for ordered values. Span colors use `--span-agent`, `--span-workflow`, and the other span names. Pastel chart colors are fills, not text colors; keep labels on `--foreground` or `--muted-foreground`.

Numbered `accent*` tokens, `positive1`, `negative1`, `warning1`, `notice-success/destructive/warning/info`, and `--brand-green-*` are removed. The `yellow` ramp is now `amber`: `--yellow-*`, `--yellow-soft-*`, `--badge-yellow-*`, `--chart-yellow`, and the Badge `yellow` tone are removed in favor of their `amber` names. `--color-brand-yellow` is unchanged. Status consumers use the existing `success`, `destructive`, `warning`, or `info` roles. Focus styling uses `border-focus`; categorical charts and span icons use their own roles. CodeMirror reads five `--syntax-*` roles from `theme/code.css`, not a global palette.

Every badge hue (`green`, `red`, `amber`, `blue`, `purple`, `orange`, `cyan`, `pink`) is a categorical tone built from the ramps, with `--badge-{hue}-strong`, `-subtle`, `-edge`, `-foreground`, and `-indicator`. `-strong` and `-subtle` are the fills behind `emphasis="strong"` and `emphasis="subtle"`. Badge backgrounds are translucent tints, so a badge follows the surface under it when a card or row changes on hover: `--{hue}-600` at 32% (strong) and 13% (subtle) in dark mode, `--{hue}-400` at 20% and 10% in light mode. On a resting card they match the solid fills they replaced. Product avatars stay solid (`--{hue}-soft-900` / `--{hue}-soft-950` in dark mode, `--{hue}-100` / `--{hue}-50` in light mode) because they overlap each other. The soft steps keep the lightness and hue of `900`/`950` at 75% chroma, and are available as utilities such as `bg-green-soft-900`. `--badge-{hue}-indicator` colors dots, icons, and labels for a category: `--{hue}-soft-300` in dark mode and `--{hue}-soft-600` in light mode, which hold every hue at the same 0.1 chroma so no hue shouts. Use the status role with `-subtle`, `-edge`, `-subtle-foreground`, or `-indicator` for its intended job. Notice variants are unchanged. Badge status variants are `success`, `destructive`, `warning`, and `info`, for states. `green`, `red`, `amber`, and `blue` are categorical tones like `purple` and `orange`, for labels that are not states. `Badge` takes `emphasis="strong"` (the default) or `emphasis="subtle"` (a quieter tinted fill). Use `--green-*` for the shared chromatic ramp.

#### Opacity and literal colors

Opaque surfaces, text, notices, product avatars, and chart colors use solid ramp steps in both themes. Span colors use solid values in `data-viz.css`. The theme also defines translucent fills and borders whose appearance intentionally depends on the surface beneath them.

Opacity is allowed only through design-system tokens, for layers whose job is to show what is underneath:

- State layers over an existing surface: `fill`, `fill-subtle`, `fill-hover`, `fill-active`, and `fill-strong`.
- Scrims and overlays: `scrim`.
- Badge fills: `badge-{hue}-strong` and `badge-{hue}-subtle`, so a badge tints with the card or row it sits on.
- Neutral hairlines: the `border` ladder, `surface-rim`, field/inset rims, and `gray-alpha-*`.
- Effects that fade, glow, or animate inside a design-system component, such as the Composer ring.

Product code does not add opacity modifiers (`bg-green-500/20`) or `color-mix()` to chromatic colors, and does not write literal colors (`#hex`, `rgb()`, `oklch()`) outside the theme. Masks, brand marks, and screens that render before the theme loads are the exceptions.

#### Border roles

Choose a role at its authored opacity. Avoid extra modifiers such as `border-border/50` or `border-border-strong/40`. Existing roles cover the following uses without adding a new token value:

| Role                | Token / utility                            | Use                                                            |
| ------------------- | ------------------------------------------ | -------------------------------------------------------------- |
| Surface edge        | `--surface-rim` / `border-surface-rim`     | App frame, panel and card edges; frame headers that meet them  |
| Row divider         | `--separator` / `border-separator`         | Lines between rows of a card, list or settings group           |
| Content divider     | `--border` / `border-border`               | Internal separators and filled control edges                   |
| Outlined control    | `--border-strong` / `border-border-strong` | Transparent controls at rest                                   |
| Hover / focus       | `--border-hover`, `--border-focus`         | Interactive control states                                     |
| Field edge          | `--field-rim`, `--field-rim-focus`         | `shadow-input` draws the field edge and repaints it on focus   |
| Overlay edge        | `--overlay-rim`                            | `shadow-overlay` draws the edge of menus, popovers and dialogs |
| Badge / avatar trim | `--inset-rim`                              | `shadow-inset` draws a 1px rim                                 |

`border-surface-rim` is an inline Tailwind alias of the existing `--surface-rim`, also exported in `BorderColors`. It resolves local overrides on the styled element. `shadow-rim` draws this same color inside the box, and `shadow-raised` adds a drop shadow to it. `shadow-overlay` combines `--overlay-rim` with a larger drop shadow. None of them draw a top highlight. Do not add a border on an edge those recipes already draw. `MainCard` reserves 1px for its inset rim so child dividers cannot overlap it.

`Header` is a layout primitive: every instance uses `border-surface-rim`, matching the surrounding frame or panel. Call sites do not choose a tone. `border={false}` hides the edge. Internal content separators use `border-border` directly or a separator component.

Storybook's Design System/Foundations/Surface renders border tokens as isolated 1px edges on named backgrounds, with composed surfaces labeled separately. Design System/Foundations/Elevation shows the full recipes and each inset edge separately. Switch themes to inspect the actual token values in context; no extra opacity is applied to these previews.

To migrate removed tokens:

| Removed token                                         | Replacement                                       |
| ----------------------------------------------------- | ------------------------------------------------- |
| `--chart-soft-N`                                      | `--chart-sequential-N`                            |
| `--span-type-NAME`                                    | `--span-NAME`                                     |
| `accent1`, `positive1`                                | `success-*`                                       |
| `accent2`, `negative1`                                | `destructive-*`                                   |
| `accent6`, `warning1`                                 | `warning-*`                                       |
| `accent3`, `accent5`                                  | `info-*`                                          |
| `error`                                               | `destructive-indicator`                           |
| `notice-STATUS`                                       | `STATUS-subtle`, `STATUS-subtle-foreground`       |
| `--brand-green-N`                                     | `--green-N`                                       |
| `destructive`, `destructive-foreground`               | `fill-destructive`, `fill-destructive-foreground` |
| `badge-HUE`, `badge-HUE-fg`                           | `badge-HUE-strong`, `badge-HUE-foreground`        |
| `notice-note`, `notice-note-fg`                       | `muted`, `foreground`                             |
| `--ring`, `ring-ring`                                 | `--border-focus`, `ring-border-focus`             |
| `--shadow-focus-ring`, `--focus-halo`                 | none; focus has no halo                           |
| `--surface-rim-focus`, `--field-rim-focus-on-surface` | `--border-focus`                                  |
| `--field-rim-on-surface`                              | `--field-rim`                                     |
| `--elevation-lip`, `--inset-highlight`                | none; surfaces have no top highlight              |
| `focusRing.visible` and siblings                      | `focusRing`, or `focusRingInset` in clipped rows  |

Keyboard focus is a 1px `--border-focus` outline on `:focus-visible`, and the base layer draws it on any focusable element that does not style its own. `focusRing` from `primitives/transitions` applies it explicitly, `focusRingInset` draws it inside a full-bleed row whose edge is clipped, and `focusRingOffset` sets it 2px out on checkboxes, radios, switches, and filled `primary` and `destructive` buttons, where a flush line vanishes into the fill. It is an outline, not a `ring-*`, because a ring rewrites `box-shadow` and would erase a raised surface's rim. Fields, buttons, and clickable cards show focus on that rim instead: `surfaceRimFocus` from `primitives/form-element` repaints it to `--border-focus`, the same colour and weight, and the surface keeps its elevation.

`SankeyChart` accepts `getNodeColor` and `getLinkColor` callbacks returning CSS colors. Explicit link colors keep the default link transparency and hover emphasis:

```tsx
<SankeyChart getNodeColor={() => 'var(--span-agent)'} getLinkColor={() => 'var(--chart-blue)'} />
```

Design System/Foundations/Color has one story each for monochrome and chromatic ramps, semantic roles, products, charts, span types, and brand colors. Badge and avatar examples live in Design System/Elements/Products; the semantic Sankey example lives in Metrics/SankeyChart.

### Typography

Text uses roles, not sizes. A role such as `body-sm` or `caption` sets size, line height, weight, and tracking together. Render text with `Txt`, or use the matching `text-<role>` utility inside a component's own markup.

Roles use two weights. Regular (`--font-weight-normal`, 465) is for anything read: `body`, `body-sm`, `caption`, `lead`, and `menu`. Strong (`--font-weight-medium`, 515) is for anything that labels or heads something: `label`, `column`, `eyebrow`, `meta`, and every heading role. Text without a role inherits regular. `font-normal` and `font-medium` resolve to the same two weights, so inline emphasis such as a highlighted name in a sentence stays on the scale. Before adding `font-medium` to a role, check whether another role already pairs that size with the strong weight: `text-body font-medium` is `subheading`, and `text-body-sm font-medium` is `label`.

Shared components own their typography. Use their existing size and semantic variant APIs, and let compound slots style direct children through inheritance. Use `Txt` for text that the call site owns. Do not add a generic text-role prop or wrap arbitrary children just to migrate a CSS class. When a component's defaults do not fit, add a prop or variant to the component: a call site's `className` only places it (see [Lint rules](#lint-rules)).

Floating menu rows, values, and search fields use `menu`: 13px text at the regular weight with a 20px line height and −0.01em tracking. DropdownMenu, ContextMenu, Select, and Combobox share this role; their triggers keep the button label role. Labels use the muted foreground tone, with lighter icons. Hover, keyboard highlight, and open submenus increase the contrast of both labels and icons together.

`hero` and `lead` share the responsive typography of welcome pages. `eyebrow` supplies the size, weight, tracking, and uppercase treatment of section labels. Use `font="display"` when the display family is needed independently of the role.

`display-lg` is the 28px role for plan prices and credit balances. `display` remains 22px. Use `<Txt variant="display-lg">$250</Txt>` without size or weight overrides.

`Txt` defaults to the `body` role. With `as="strong"` or `as="b"`, omitting `variant` keeps the text bold; an explicit variant uses that role's weight.

`tone` sets the ink: `ink`, `muted`, `faint`, and the status inks `destructive`, `warning`, `success` and `info` for text on a plain surface. How the text fits its box is a prop too: `truncate` keeps one line and ends it with an ellipsis, `lines={2}` shows at most two lines, `wrap` sets how lines break (`pretty`, `balance`, `pre` for a log or a payload, `anywhere` for a long id, `nowrap`), `align` sets the edge, and `numeric` gives every digit the same width. `quiet` keeps text muted until it's pointed at: `quiet="self"` for the text itself, `quiet="group"` for a description that brightens with the card or row it sits in. A `Button` whose label is a changing count ("3 selected") takes `numeric` too.

```tsx
<Txt variant="body-sm" tone="destructive" lines={2}>
  {error.message}
</Txt>
<Txt variant="caption" numeric align="end">
  1,204
</Txt>
```

`Txt` renders text elements: headings, paragraphs, inline text, labels, and timestamps. Use `Code` for preformatted code. `Txt` cannot render a button, input, link, table, list, or layout container, and has no `render` prop. Keep controls and layout on their own components and put `Txt` at the text leaf:

```tsx
<div className="flex items-center gap-2">
  <Icon />
  <Txt as="span" variant="caption">Supporting copy</Txt>
</div>
<Link to="/runs">
  <Txt as="span" variant="caption">View runs</Txt>
</Link>
<Button onClick={run}>Run</Button>
<Input className="font-mono" aria-label="Setup command" />
<Tree.Label>src/index.ts</Tree.Label>
```

`Input` and `Textarea` derive typography from their size. A single-line field's value, typed or picked, is `text-label`; a `Textarea` and mono text read at the regular weight; placeholders are `text-placeholder`. `DataPanel.SectionHeading` owns its small-caps style and renders its icon and children directly; callers compose any custom label or action themselves. `PageHeader.Meta` and `PageHeader.Eyebrow` preserve their inherited text styles even for raw children. `CodeEditor` alone exposes a narrow `font="body" | "mono"` choice because its text lives inside CodeMirror: prose fields can use the body face while code defaults to mono.

```tsx
import { Txt } from '@mastra/playground-ui/components/Txt';

<Txt variant="body-sm" tone="muted">
  Last run
</Txt>;
```

#### Card titles

Card titles use 13px text with a 150% line height. Choose the complete role rather than overriding a label’s weight or tracking.

| Variant             | Weight | Tracking  | Use                         |
| ------------------- | ------ | --------- | --------------------------- |
| `card-title`        | 550    | Normal    | Expanded card titles        |
| `card-title-tight`  | 550    | -0.025rem | Compact work-item titles    |
| `card-title-strong` | 600    | Normal    | Emphasized candidate titles |

```tsx
<Txt variant="card-title-tight" tone="ink">
  Review the deployment configuration
</Txt>
```

These roles preserve the existing Factory card typography. Control labels remain `label` at the strong weight.

#### Monospace

Monospace is a typeface, not another role. `font="mono"` swaps the family to `--font-mono` and keeps the role's size, line height, and weight, so a mono value lines up with the proportional text around it.

```tsx
<Txt variant="caption" font="mono" tone="muted">
  run_01JQX8K2M4
</Txt>
```

| Use mono for                                       | Keep in the body face                     |
| -------------------------------------------------- | ----------------------------------------- |
| Model and resource IDs, versions, and hashes       | Labels, field names, and column headers   |
| Timestamps and durations: `Sep 23, 12:42`, `412ms` | Counts, costs, scores, and percentages    |
| Log lines                                          | Headings and page titles                  |
| Values a user copies or compares by character      | Status text and badges that name a state  |
|                                                    | Prose, descriptions, and empty-state copy |

Time is mono: a timestamp marks a moment and a duration measures one, and both are machine values a user compares digit by digit. Other numbers (counts, costs, scores, percentages) stay in the body face; give them `numeric` (`tabular-nums`) where their digits should line up, such as table columns. Data visualization is the exception: KPI values, chart axes, and chart tooltips stay in the body face with `tabular-nums`, even for timestamps and durations, so a row of KPIs or a set of charts reads in one face.

Mono pairs with the text roles: `body` for logs, `body-sm` for values in tables and fields, `caption` for secondary identifiers, and `meta` for compact values such as versions. Heading roles stay proportional.

Product code never writes the `font-mono` class, and lint rejects it outside the design system. Use `Txt font="mono"` for identifiers, timestamps, and durations, `InlineCode` or `CodeBlock` for code, and `Txt numeric` for numbers. A raw `<pre>` or `<code>` element is already monospace.

`--font-mono` defaults to the system monospace stack, and `fonts.css` points it at Commit Mono. To use another face, override it in an unlayered rule in your own CSS, and every mono value follows. Text in fields (`Input`, `InputGroup`, `Textarea`, `CopyField`) reads `--font-mono-control` first, which `fonts.css` points at a Commit Mono cut about as heavy as regular Mona Sans; override it too.

At the same font size, a monospace face usually looks larger than the body face because its lowercase letters are taller. Set `--font-mono-size-adjust` to the body face's x-height ratio and mono text scales to match it. Measure the ratio for your body face; `fonts.css` sets `0.508` for Mona Sans. Keycaps (`kbd`) keep their full size, because they are single capitals and x-height matching would only shrink them.

```css
:root {
  --font-mono: 'JetBrains Mono', ui-monospace, monospace;
  --font-mono-control: var(--font-mono);
  --font-mono-size-adjust: ex-height 0.508;
}
```

#### Code

Code is always marked as code, never plain mono text. Use `InlineCode` for a snippet, package name, variable, or command inside a sentence. It takes the size and color of the text around it, so it works in muted copy and inside a `Notice`. Use `CodeBlock` for anything longer than one line, and pass `lang` so it is syntax highlighted.

```tsx
import { CodeBlock } from '@mastra/playground-ui/components/CodeBlock';
import { InlineCode } from '@mastra/playground-ui/components/InlineCode';

<Txt variant="body-sm" tone="muted">
  Set <InlineCode>OPENAI_API_KEY</InlineCode> to use this model.
</Txt>

<CodeBlock lang="ts" code={snippet} />
```

### Billing usage meters

`Meter` keeps its red overage treatment by default. Set `variant="over-allowance"` for a warning segment and pass the amount charged in dollars through `paidFromCredits`:

```tsx
import { Meter } from '@mastra/playground-ui/components/Meter';

<Meter
  variant="over-allowance"
  value={112}
  max={100}
  paidFromCredits={4.37}
  label="vCPU"
  aria-label="vCPU"
  aria-valuetext="112 of 100 vCPU-hours, 12 over"
/>;
```

The optional `label` slot accepts text or React content above the bar. Long labels truncate with an ellipsis to keep the label and caption on one line. The paid-from-credits caption sits on the right of that row, or above the bar on its own when no label is supplied. Keep supplying an accessible name through `aria-label` or `aria-labelledby`.

The caption reads “$4.37 paid from credits” only when usage exceeds the allowance and the charged amount is positive. It is linked to the meter’s accessible description, alongside any caller description and `Meter.Source` key. The meter does not calculate charges from usage. `Meter.Source` children still reveal the source breakdown on hover or keyboard focus.

See DataDisplay/Meter in Storybook for the billing states. Feedback/Dialog’s Resize while open story covers a full-size dialog and a form dialog crossing the 640px drawer breakpoint in either direction. Keep form drafts in caller-owned state when they must survive the popup remount.

### Lint rules

The package ships its design-system lint rules as an [oxlint](https://oxc.rs/docs/guide/usage/linter) JS plugin. Extend its `recommended` config in your `oxlint.config.ts`. It turns every rule on, and off in tests, so your config lists only your opt-outs:

```ts
import { recommended } from '@mastra/playground-ui/oxlint';
import { defineConfig } from 'oxlint';

export default defineConfig({
  extends: [recommended],
  overrides: [
    {
      // Hundreds of existing hits, separate cleanup.
      files: ['src/**'],
      rules: { 'playground-ui/text-role': 'off' },
    },
  ],
});
```

| Rule                                   | Flags                                                                                                                                                                    |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `playground-ui/icon-button-size`       | A `<Button>` holding only an icon without an `icon-*` size                                                                                                               |
| `playground-ui/button-icon-prop`       | An icon beside a `<Button>` label as a child instead of `icon` / `iconEnd`                                                                                               |
| `playground-ui/button-loading`         | A `Spinner` or spinning icon inside a `<Button>` instead of its `loading` prop                                                                                           |
| `playground-ui/icon-size-from-parent`  | An icon with its own `size-*` / `h-*` / `w-*` class instead of its parent's size, an `<Icon size>` or `size-icon-*`                                                      |
| `playground-ui/text-role`              | Tailwind text sizes (`text-sm`, `text-[13px]`) instead of a text role                                                                                                    |
| `playground-ui/txt-tone`               | A `text-foreground` / `text-muted-foreground` / `text-placeholder` class on `<Txt>`                                                                                      |
| `playground-ui/font-mono`              | `font-mono` on `<Txt>`; `{ anywhere: true, allowIn: ['Input'] }` checks every class string                                                                               |
| `playground-ui/no-barrel-imports`      | Imports, re-exports and `vi.mock()` of the package root or a `components`/`hooks`/`utils` barrel                                                                         |
| `playground-ui/placeholder-text`       | A placeholder in Title Case or with a trailing ellipsis                                                                                                                  |
| `playground-ui/no-text-separators`     | Decorative pipes, middots, bullets, spaced or double hyphens, and em dashes in authored UI copy                                                                          |
| `playground-ui/no-text-layout-spacing` | Repeated spaces, tabs, or nonbreaking spaces used to lay out UI copy                                                                                                     |
| `playground-ui/no-page-width`          | A centred `max-w-*` column instead of a `PageLayout` variant                                                                                                             |
| `playground-ui/page-layout-props`      | A `PageLayout` without a `variant`, or with props its variant doesn't take                                                                                               |
| `playground-ui/no-page-spacing`        | Padding or spacing around a page's body that `PageLayout` already provides                                                                                               |
| `playground-ui/date-locale`            | A pinned locale, a forced 12/24-hour clock or a date-fns display pattern on a date or time                                                                               |
| `playground-ui/spacing-scale`          | A spacing utility off the scale: 0, px, 0.5, 1, 1.5, 2, 3, 4, 6, 8, 12, 16                                                                                               |
| `playground-ui/no-ds-class-override`   | A class on a design system component that does more than place it, a parent restyling its children, or `!`                                                               |
| `playground-ui/disclosure-chevron`     | A chevron rotated (`open && 'rotate-180'`, `group-aria-expanded:rotate-90`) or swapped (`open ? <Down /> : <Right />`) by an open state instead of `<DisclosureChevron>` |

Turn a rule off per glob in `overrides`, with a one-line reason. For a one-off exception, disable the rule on that line and say why: `// oxlint-disable-next-line playground-ui/disclosure-chevron -- points at the sort direction`.

#### Placement-only classNames

A design system component's look comes from its props. At a call site, its `className` (and any `*ClassName` prop) may only place it:

- size: `w-*`, `h-*`, `size-*`, `min-*`, `max-*`
- flex or grid placement: `flex-1`, `shrink-0`, `basis-*`, `self-*`, `order-*`, `col-span-*`
- margins and position: `mt-2`, `absolute`, `inset-0`, `z-10`
- visibility of the whole element: `hidden`, `md:block`, `sr-only`
- how a picture fills its box: `object-cover`
- `group` and `peer` markers, `@container`, and custom properties the component reads, such as `[--field-max-width:13.75rem]`

Colour, type, padding, borders, radius, shadows, opacity, text behaviour, the layout of the component's children (`flex`, `gap-*`) and variants that reach inside (`*:`, `[&>svg]:`) are reported. Use a prop instead, for example `<Txt tone="muted" truncate numeric>` or `<IconLock tone="muted" />`, or lay out the children on an element you own:

```tsx
<CollapsibleContent>
  <div className="flex flex-col gap-2">{rows}</div>
</CollapsibleContent>
```

An element of your own may lay out what it holds (`*:col-start-1`, `[&>svg]:size-4`) but not restyle it: `[&_svg]:text-muted-foreground` or `[&_li]:my-0` reaches into design system parts past their props, so it's reported too. Tone the icon on itself (`<IconTarget tone="faint" />`), and set a library's own parts (`[&_.recharts-surface]`) where you render them. `!` is reported on any element: it beats a component's declaration instead of asking it for another, so `min-w-0!` on a card becomes a prop such as `<MetricsCard fill>`.

When no prop fits, add one to the component rather than restyling it at the call site. The rule reads class strings in literals, template literals, `cn()` calls, ternaries, `&&`, clsx objects and constants declared in the same file. It checks components imported from `@mastra/playground-ui`, `@/ds/` or a `ds/` folder, and in a design system story, the component imported from its own folder. The design system's own definitions are exempt.

#### Copy rules

Use separate elements for metadata fields and normal punctuation for sentences. Parentheses such as `(current)` and standalone missing-value placeholders such as `—` are allowed.

The copy rules inspect JSX text, copy props, copy-named fields and helpers such as `label`, `title`, `description`, and `meta`, toast messages, and assignments to copy fields such as `element.title`. They follow local bindings and helper returns within the same file. Imported helper implementations and dynamic user content are not inspected.

Code, preformatted content, Markdown sources, agent prompts, tool descriptions, browser tab titles assigned to `document.title`, and technical style or schema fields are excluded. JSX source indentation is normalized before checking whitespace. The rules report without automatic fixes because a metadata row and a sentence need different replacements.

Both rules are on in `recommended` and off in tests and stories (`*.test.*`, `*.spec.*`, `*.stories.*`, `*.story.*`) and under `e2e/`, `test/`, `tests/`, `__tests__/`, `__mocks__/`, `__fixtures__/`, `fixtures/` and `generated/` folders. Turn them off for other files, such as a `*.generated.tsx`, per glob in `overrides`.

The root `pnpm lint` command includes Playground, Playground UI, and Factory UI in regular CI linting. Run `pnpm turbo lint --filter=@internal/playground` to build its required dependency types and check Playground on its own. Documentation prose keeps its existing Vale and Remark checks.

## Documentation

This README is the package guide. Import the global stylesheet once, then use the package's explicit `components/*`, `domains/*`, `hooks/*`, `icons/*`, `primitives/*`, `store/*`, `tokens`, and `utils/*` entry points rather than a package-root import.

## Changelog

See the [package changelog](https://github.com/mastra-ai/mastra/blob/main/packages/playground-ui/CHANGELOG.md) for version history and release notes.

## Support

We have an [open community Discord](https://discord.gg/mastra-ai). Come and say hello and let us know if you have any questions or need any help getting things running.
