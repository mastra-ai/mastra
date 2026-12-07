---
'@mastra/playground-ui': minor
---

Added the `playground-ui/no-ds-class-override` lint rule. A design system component now takes its look only from its props: at a call site, its `className` may only place it (size, flex or grid placement, margins, position, visibility). New props cover what call sites used to override with classes.

**Why**

The same component looked different on every page because call sites restyled it with `className`. Holding the look in props keeps every screen consistent and lets the design system change a look in one place.

**What the rule reports**

- A colour, type, padding, border, radius, shadow or child-layout class on a design system component.
- A parent that restyles what it holds, such as `[&_svg]:text-muted-foreground` or `[&_li]:my-0`. A parent may still lay out its children (`*:min-w-0`, `[&>svg]:size-4`).
- `!` on any element, since it beats the component instead of asking it for another look.

The rule reads class strings in literals, `cn()` calls, ternaries, clsx objects and constants declared in the same file.

```tsx
// Before
<Txt className="truncate text-muted-foreground tabular-nums">{count}</Txt>
<MetricsCard className="min-h-0! min-w-0!">…</MetricsCard>

// After
<Txt tone="muted" truncate numeric>{count}</Txt>
<MetricsCard fill>…</MetricsCard>
```

**Lint rules in `recommended`**

`recommended` now includes `no-ds-class-override` and `spacing-scale`. Apps that spread it into their config will see these errors. Turn either rule off per glob in `overrides` while you move code over.

`spacing-scale` now also checks written-out lengths. It adds up `px`, `rem` and `--spacing()` steps inside `calc()`, so `p-[12px]` is reported as `p-3`. A length taken from a token, a device inset or a percentage is left alone.

**New props for text**

- `Txt`: `truncate`, `lines` (1 to 6), `numeric`, `align`, `wrap` (`pretty`, `balance`, `pre`, `anywhere`, `nowrap`), and `quiet` (`self` or `group`) for text that is muted at rest and full ink on hover.
- `Txt` `tone` now also takes `destructive`, `warning`, `success` and `info`.
- `TextAndIcon` takes `variant` and `tone`. `Metadata` takes `numeric`, `tone` and `align`. `Code` and `InlineCode` take `size` and `tone`. `MarkdownRenderer` takes `size` and `tone`.

**New props for icons and loaders**

- Icons take `tone`, `spin` and `filled`. The `button-loading` rule counts an icon with `spin` as a loader inside a button. `Icon` takes `tone` and a `fill` size.
- `Spinner` and `DisclosureChevron` take `tone`.
- `Skeleton` takes a `tone` and the `card` and `pill` shapes. `SkeletonText` `line` takes a text role, such as `title` or `caption`; a class string still works.
- `PendingIndicator` takes `delayed`.

**New props for controls**

- `Button`: `numeric` for a count in the label, `wrap` for a long label, `align`, and `grip` for a drag handle. A button whose label sits inside an element now keeps that label as its name, instead of its tooltip.
- `Badge`: `shape`, `dotColor`, `numeric`, `wrap` and `interactive`.
- `Input`: `textVariant`, `align`, `font`, and `variant="inline"` for a value edited where it is shown. `Textarea`: `autoGrow` and `align`.
- `DropdownMenu`: `multiline`, and the new `DropdownMenu.Search` and `DropdownMenu.Empty` parts for a filterable menu.
- `DateTimePicker`'s `DefaultTrigger` takes `preset`, `id` and the field's `aria-*` props, so a form field can use it as its trigger.
- `Checkbox`: `size`. `RadioGroup`: `orientation`. `Field`: `fill`, and `variant="option"` for one choice in a filter list.
- `Tooltip`: `term` and `focusable`. `Tabs`: `layout`. `TabList`: `instant` and `floating`.
- `ComposerToneLabel` now lines up a mode's icon and name by itself, so it needs no layout classes.

**New props for surfaces and lists**

- `Card`: `clip`, `fill`, `stretched`, `truncate`, `bleed` and `flush`.
- `MetricsCard`: `fill` drops its minimum size, so it fills a grid cell. `stale` dims it while it updates. `KpiCard` draws its value in the same style as `Stat`, with tabular digits.
- `Popover`: `padding`, `fill` and `animateSize`. `HoverCard`: `padding`. `ScrollArea`: `frame`, `fill` and `containOverscroll`.
- `Message`, `MessageScroller` and `CodeBlock`: `flush`. `MessageScroller` also takes `renderOffscreen`.
- `Collapsible`: `inset`, `gap`, `divided`, `nested` and `subgrid`. `Drawer`: `safeArea` and `divided`. `Dialog`: `align`.
- `Notice`: `floating`. `ActionRow`: `docked`, `floating` and `align`. `EmptyState`: `framed`. `Header`: `clip` and `layout`. `ChatShell`: `appear`, `headroom` and `composer`.
- `Code`: `overflow` and `inset`. `CodeDiff` list: `framed`. `Command` list: `inset`. `ChartTooltip`: `variant`.
- `DataList` cells: `align`, `tone`, `numeric` and `interactive`. Rows: `pending`, `highlighted` and `tracks`.
- `KeyValueList`: `columns`. `DataKeysAndValues` value: `align`.
- `DataPanel`: `flush` and `blocks` on its content, `divided` and `wrap` on its header, `flush` on its metadata, `tone` on a section heading.
- `Table` `Cell`: `wrap`. `ThreadList`: `multiline`. `Columns`: `count`. `Steps` step: `number`. `Sidebar` `NavLink`: `revealOnHover`.
- `Entity`: `surface` (`raised` or `nested`), `align`, `interactive` and `truncate`.
- `Tree`: `variant` on the root, `tone` on an icon, `font` on a label.
- `Activity`: `prominent`, `appear`, `clip` and `rows`; `ActivityTrailing` takes `gap` (`text` spaces a status and a duration 8px apart). `HypnogramLegendItem`: `tone`. `Plan`: `align`. `BillingIllustration`: `fade`.
