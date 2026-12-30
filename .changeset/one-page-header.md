---
'@mastra/playground-ui': minor
---

Removed `MainHeader`. Only two dataset pages still used it. Use `PageHeader`, which does the same job on every other page.

**Removed from `@mastra/playground-ui`**

- `MainHeader` and its parts, with the `@mastra/playground-ui/components/MainHeader` entry point
- The `MainHeaderRootProps`, `MainHeaderColumnProps`, `MainHeaderTitleProps` and `MainHeaderDescriptionProps` types

**How to move to `PageHeader`**

- `MainHeader.Title` and `MainHeader.Description` become `PageHeader.Title` and `PageHeader.Description`
- `MainHeader.Column` goes away. Put the buttons of the second column in `PageHeader.Action`
- `PageHeader` has no outer margin. Add `className="mt-6 mb-4"` to keep the one `MainHeader` had

```tsx
// Before
<MainHeader>
  <MainHeader.Column>
    <MainHeader.Title>Compare versions</MainHeader.Title>
    <MainHeader.Description>Support tickets</MainHeader.Description>
  </MainHeader.Column>
  <MainHeader.Column>
    <Button>Back to dataset</Button>
  </MainHeader.Column>
</MainHeader>

// After
<PageHeader className="mt-6 mb-4">
  <PageHeader.Title>Compare versions</PageHeader.Title>
  <PageHeader.Description>Support tickets</PageHeader.Description>
  <PageHeader.Action>
    <Button>Back to dataset</Button>
  </PageHeader.Action>
</PageHeader>
```
