---
'@mastra/playground-ui': minor
---

Copying now says so where it happens instead of in a toast. The copy icon turns into a checkmark, an open tooltip stays and says what was copied ("Copy session URL", then "Session URL copied"), a button with text reads "Prompt copied" (or "Copied" without a label) without changing width, and screen readers hear the same words. A copy the browser blocks shows in the same place.

**`useCopyToClipboard`** no longer shows toasts. It returns `status` (`idle`, `copied` or `failed`) next to `isCopied`, and `copyToClipboard` resolves to whether the value reached the clipboard. A `label` names what's copied for screen readers. `copyMessage` and `showToast` are deprecated and do nothing; show the status in the control that copied.

```tsx
// Before
const { handleCopy } = useCopyToClipboard({ text: id, copyMessage: 'ID copied' });
<button onClick={handleCopy}><IconSquareBehindSquare1 /></button>;

// After
const { status, handleCopy } = useCopyToClipboard({ text: id, label: 'run ID' });
<CopyTooltip status={status} label="run ID">
  <button onClick={handleCopy} aria-label="Copy run ID"><CopyIcon status={status} /></button>
</CopyTooltip>;
```

**`CopyButton`** takes a `label` naming what it copies; without one it reads "Copy" and "Copied". `tooltip` is deprecated in its favor. It also takes text as children, and an `icon`. An icon button keeps its accessible name after a copy (it used to become "Copied!"); a button with text takes its name from what it shows. `CopyIcon`, `CopyLabel`, `CopyTooltip` and `copyLabels` are exported for custom controls.

```tsx
// Before
<CopyButton content={runId} tooltip="Copy run ID" />

// After: "Copy run ID", then "Run ID copied"
<CopyButton content={runId} label="run ID" />
<CopyButton content={prompt}>Copy prompt</CopyButton>
```

`CopyField`, `CodeBlock` (`copyLabel`), `DataKeysAndValues.ValueWithCopyBtn` (`copyLabel`) and `DataPanel.CopyId` (`label`) say what they copied the same way. `copyTooltip` is deprecated.

**`DropdownMenu.CopyItem`** and **`ContextMenu.CopyItem`** copy from a menu: the item reads "Copy organization ID", then shows the checkmark and "Organization ID copied", then the menu closes.

```tsx
<DropdownMenu.CopyItem value={organizationId} label="organization ID" />
```

`AgentHeaderActions` takes `shareStatus` and `shareCopyLabel`; `isShareCopied`, `shareLabel` and `shareTooltip` are deprecated.
