---
'@mastra/playground-ui': minor
---

The chat's "Save to dataset" and "Save full conversation to dataset" actions no longer fetch. `DatasetSaveProvider` takes what your app loads and does instead of `enabled`, `threadId` and `agentId`: render it only where saving is offered.

- `picker`: the dataset field, `SaveAsDatasetItemDialog.DatasetPicker` over the datasets you loaded, or `DatasetPickerSkeleton` / `DatasetPickerError` (with `onRetry`) meanwhile.
- `datasetId`: the picked dataset while your list still has it. Saving waits for one.
- `onSaveItem(datasetId, { input, groundTruth })`: adds the item. The dialog shows the progress, closes once it resolves and toasts a rejection.
- `onLoadConversation()`: returns the thread's messages for "Save full conversation to dataset". Leave it out to hide that button.

```tsx
const [pickedDatasetId, setPickedDatasetId] = useState('');
const datasets = useDatasets();
const picked = datasets.data?.datasets.find(dataset => dataset.id === pickedDatasetId);

<DatasetSaveProvider
  picker={
    datasets.data ? (
      <SaveAsDatasetItemDialog.DatasetPicker
        datasets={datasets.data.datasets}
        value={pickedDatasetId}
        onValueChange={setPickedDatasetId}
      />
    ) : (
      <SaveAsDatasetItemDialog.DatasetPickerSkeleton />
    )
  }
  datasetId={picked?.id}
  onSaveItem={async (datasetId, item) => {
    await addItem.mutateAsync({ datasetId, ...item, requestContext });
  }}
  onLoadConversation={async () => (await client.listThreadMessages(threadId, { agentId })).messages}
>
  <Thread />
</DatasetSaveProvider>;
```
