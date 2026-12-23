import { DatasetItemFields } from '../dataset-item-fields-compound';

const TOOL_MOCKS_PLACEHOLDER = `[
  { "toolName": "getWeather", "args": { "city": "Paris" }, "output": { "temp": 18 } },
  { "toolName": "getForecast", "args": {}, "output": { "days": 5 }, "matchArgs": "ignore" }
]`;

/** The second step: fixed results served in place of running the tools. The step's header describes them. */
export function AddItemToolMocksStep({ value, onChange }: { value: string; onChange: (toolMocks: string) => void }) {
  return (
    <DatasetItemFields.ToolMocks
      value={value}
      onChange={onChange}
      label={null}
      editorLabel="Tool mocks JSON"
      placeholder={TOOL_MOCKS_PLACEHOLDER}
      className="h-80"
    />
  );
}
