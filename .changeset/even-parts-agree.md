---
'@mastra/playground-ui': minor
---

Made design system components look the same wherever they are placed, without per-call styling.

**Text size**

- Text placed straight in a `Card` or a table `Cell` now renders at 13px instead of the browser's 16px. This covers numbers, `DiffStat`, `TokenBudget`, and the label of a bare trigger.
- `KeyValueList` labels and values are now 13px, the same as `DataKeysAndValues`.
- A bare `CollapsibleTrigger` lays its label and chevron out on one line.
- A bare `HoverCardTrigger` now has a dotted underline and a help cursor, so it no longer needs styling at each call. A trigger passed through `render` keeps its own look.

**Layout**

- `GrainFill` now fills its nearest positioned parent, so `className="absolute inset-0"` is no longer needed.
- `Breadcrumb` has a new `flush` prop that lines the first crumb's label up with the content around it:

```tsx
<Breadcrumb label="Location" flush>
  <Crumb as="a" to="/acme">
    Acme
  </Crumb>
</Breadcrumb>
```

- `InputGroup`, `SearchInput` and `InputNumber` keep their 30px height when stacked in a column, matching `Input`. They used to shrink to 28px.
- `MetricsKpiCard` now uses the same 12px padding as other cards.
- `Dialog` header, body and footer now use 16px side padding, which lines the title up with the close button.
- The `ThinkingLevelPicker` trigger is a 28px square icon button instead of stretching to fill its container.
- `EmptyState` accepts a `Spinner` or loader in `statusSlot` without an invalid-HTML warning.

**Vertical rhythm**

- `KeyValueList`, `DataKeysAndValues` and `RadioGroup` rows are now all 28px apart, so lists in the same card line up. `KeyValueList` rows used to be 36px apart and `DataKeysAndValues` rows 30px. Link chips in a `KeyValueList` value are now 24px tall so they fit the row.
- `TabContent` now starts 12px below the tab list and adds no space after its content. It used to add 8px above and below, so call sites added their own top padding.
- `Steps` are tighter: 24px between steps instead of 32px, and 8px between a step's title and its content instead of 12px.
- A title now sits 4px above its description in every component: `CardHeader`, `EmptyState`, `Steps` and `PageHeader` used 6 to 8px, while `Field` already used 4px. A `MetricsKpiCard` label sits 4px above its value, like `Stat`.
- A `Steps` description now uses the same 12px caption as `CardDescription` and `FieldDescription`.
- `CardContent` now stacks its children 16px apart (8px with `density="compact"`), so cards no longer need a `flex flex-col gap-4` wrapper. Set `gap-*` on `CardContent` for a different spacing.

**New `Item` component**

`Item` shows one thing in a card or a list (a member, a run, a plan): a name over a one-line note, with media on the left and status or actions on the right. The name and note are 2px apart. `ItemIcon` is a 32px icon square, the same size as `Avatar size="md"`. `ItemGroup` stacks items 12px apart.

```tsx
<ItemGroup>
  <Item
    media={
      <ItemIcon>
        <IconRobot />
      </ItemIcon>
    }
    title="support-agent"
    description="Answered ticket #4821"
  >
    <Status presentation={done} />
  </Item>
</ItemGroup>
```

**New parts and props**

These replace patterns that call sites used to rebuild by hand with `className`:

- `CardAction` places a control or a reading at the end of the card title's line. `CardMedia` is a full-bleed band, such as an image or a `GrainFill`, that takes the card's corners. `CardHeader variant="bar"` is a one-row header closed by a hairline.
- The new `Stat` component (`Stat.Label`, `Stat.Value`, `Stat.Caption`) shows a reading. Its value uses the same size and tabular digits as `MetricsKpiCard.Value`. Put it in a `CardInset` to give it a tile.
- `Slider` takes a `label` and reads its current value out beside it, like `Meter`.
- `KeyValueList` items take `mono: true` for identifiers.
- `Skeleton` takes a `shape`: `line` (default), `box` or `circle`.
- `DialogSection` is a fixed row between a dialog's header, body or footer, such as a search field or a form error, on the dialog's inset.

```tsx
<Card>
  <CardHeader>
    <CardTitle>Recent runs</CardTitle>
    <CardAction>
      <Button variant="ghost" size="sm">
        View all
      </Button>
    </CardAction>
  </CardHeader>
  <CardContent>
    <CardInset>
      <Stat>
        <Stat.Label>Success rate</Stat.Label>
        <Stat.Value>98.2%</Stat.Value>
      </Stat>
    </CardInset>
  </CardContent>
</Card>
```

**Surfaces and code**

- `CodeBlock` and `CodeDiff` now use the same 10px corner as other boxes inside a card.
- `CodeDiff` now uses the same syntax colors as `CodeBlock` in both themes.
- In `Avatar.Group`, initials are centered in the visible part of each overlapped avatar instead of losing their first letter.
