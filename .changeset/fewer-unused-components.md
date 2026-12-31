---
'@mastra/playground-ui': minor
---

Removed three components that no Mastra app uses anymore.

**Removed from `@mastra/playground-ui`**

- `CopyInput` and `CopyInputProps`. They were already deprecated names for `CopyField` and `CopyFieldProps`
- `Truncate` and `TruncateProps`. For a value people copy, like an ID or a key, use `CopyField`: it shortens the value to fit and keeps its end visible. For other text, use `Txt` with `lines={1}`
- `PrevNextNav` and `PrevNextNavProps`. Use two `Button`s

```tsx
// Before
<Truncate font="mono" charCount={18} copy>
  {apiKey}
</Truncate>

// After
<CopyField value={apiKey} label="API key" />
```
