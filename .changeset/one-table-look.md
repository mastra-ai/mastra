---
'@mastra/playground-ui': minor
---

`Table` now has one look: the raised surface it shares with `DataList`. The old look, with uppercase headers on a gray bar, is gone. Tables an agent builds in the chat were the last to use it, and their long text now wraps instead of running off the side.

**Removed from `@mastra/playground-ui`**

- `Table`: `variant` and `size`. Drop `variant="inset"`; `size` already had no effect with it
- `Table.Row`: `selected` and `isActive`
- `Thead`. Use `Table.Header` with a `Table.Row` inside
- `TxtCell`, `EntryCell` and `DateTimeCell`. Put the content straight in `Table.Cell`
- `useTableKeyboardNavigation`. Use `DataList` for rows people move through with the keyboard
- The `TableVariant` type

```tsx
// Before
<Table variant="inset" aria-label="Agents">
  <Thead>
    <Th>Name</Th>
  </Thead>
  <Tbody>
    <Row>
      <TxtCell>weather-agent</TxtCell>
    </Row>
  </Tbody>
</Table>

// After
<Table aria-label="Agents">
  <Table.Header>
    <Table.Row>
      <Table.Head>Name</Table.Head>
    </Table.Row>
  </Table.Header>
  <Table.Body>
    <Table.Row>
      <Table.Cell>weather-agent</Table.Cell>
    </Table.Row>
  </Table.Body>
</Table>
```
