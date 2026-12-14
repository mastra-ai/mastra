---
'@mastra/playground-ui': major
---

Redesigned `ModelPicker`. It now lists one provider's models at a time, grouped by the lab that made them (Anthropic, OpenAI, Google, …), and opens on each lab's featured models: the newest version of its headline families. A last row, "Show all N models", lists the rest. The provider sits under the list, with a menu to switch it (Mastra Gateway first, then providers with a key) and, when its models can't run, a short status with the fix, e.g. "No API key · How to set it up?". Rows show the model's id on the right when the picker is wide enough, `~…-latest` aliases only while one is picked, and no checkmark: the trigger names the picked model.

**Breaking changes**

- Removed `openOnSelectedProvider`: the picker always opens on the picked model's provider.
- Removed `renderProviderIcon`: rows show the lab's logo, the footer the provider's.
- Removed `recommended` from `ModelPickerProvider`: Mastra Gateway (`mastra`) always leads the provider menu.
- A provider's `notice.message` is now a few words shown under the list. Use the new `ModelNoticeLink` for its action.

```tsx
// Before
<ModelPicker
  providers={providers}
  value={{ provider: 'mastra', model: 'openai/gpt-6.2-sol' }}
  onValueChange={setValue}
  renderProviderIcon={id => <ProviderLogo providerId={id} />}
  openOnSelectedProvider
/>

// After
<ModelPicker
  providers={providers}
  value={{ provider: 'mastra', model: 'openai/gpt-6.2-sol' }}
  onValueChange={setValue}
/>

const notice = {
  message: 'No API key',
  action: <ModelNoticeLink onClick={openGuide}>How to set it up?</ModelNoticeLink>,
};
```

Pass `featured` to replace the default featured families (`FEATURED_MODELS`):

```tsx
<ModelPicker featured={{ openai: [/^gpt-[\d-]+-sol$/] }} {...props} />
```
