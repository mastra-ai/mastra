import { Button } from '@mastra/playground-ui/components/Button';
import { Field, FieldError, FieldLabel } from '@mastra/playground-ui/components/Field';
import { Input } from '@mastra/playground-ui/components/Input';
import { Txt } from '@mastra/playground-ui/components/Txt';
import { IconPlusMedium } from '@mastra/playground-ui/icons/central/IconPlusMedium';
import { TrashIcon } from '@mastra/playground-ui/icons/TrashIcon';

export type HeaderListFormItem = {
  /** A stable key for the row; without it rows are keyed by position, so removing one shifts the inputs below it. */
  id?: number;
  name: string;
  value: string;
};

export interface HeaderListFormProps {
  headers: Array<HeaderListFormItem>;
  onAddHeader: (header: HeaderListFormItem) => void;
  onRemoveHeader: (index: number) => void;
}

export const HeaderListForm = ({ headers, onAddHeader, onRemoveHeader }: HeaderListFormProps) => {
  return (
    <div className="space-y-4">
      <Txt as="h2" variant="body" tone="ink">
        Headers
      </Txt>

      <div className="space-y-6">
        {headers.length > 0 && (
          <ul className="space-y-4">
            {headers.map((header, index) => (
              <li key={header.id ?? index}>
                <HeaderListFormItem index={index} header={header} onRemove={() => onRemoveHeader(index)} />
              </li>
            ))}
          </ul>
        )}

        <div className="flex items-center justify-between gap-2">
          {headers.length === 0 && <Txt tone="muted">No header yet</Txt>}
          <Button
            type="button"
            onClick={() => onAddHeader({ name: '', value: '' })}
            size={headers.length === 0 ? 'md' : 'sm'}
            icon={<IconPlusMedium />}
          >
            {headers.length === 0 ? 'Add header' : 'Add another header'}
          </Button>
        </div>
      </div>
    </div>
  );
};

interface HeaderListFormItemProps {
  header: HeaderListFormItem;
  index: number;
  onRemove: () => void;
}

const HeaderListFormItem = ({ index, header, onRemove }: HeaderListFormItemProps) => (
  // Each Field lends its label, input and error to this grid, so both columns share the rows and the remove button
  // lines up with the inputs.
  <div className="grid grid-cols-[1fr_1fr_auto] gap-x-4 gap-y-2">
    <Field className="contents">
      <FieldLabel required className="col-start-1 row-start-1">
        Name
      </FieldLabel>
      <Input
        name={`headers.${index}.name`}
        placeholder="e.g. Authorization"
        required
        defaultValue={header.name}
        className="col-start-1 row-start-2"
      />
      <FieldError className="col-start-1 row-start-3" />
    </Field>

    <Field className="contents">
      <FieldLabel required className="col-start-2 row-start-1">
        Value
      </FieldLabel>
      <Input
        name={`headers.${index}.value`}
        placeholder="e.g. Bearer <token>"
        required
        defaultValue={header.value}
        className="col-start-2 row-start-2"
      />
      <FieldError className="col-start-2 row-start-3" />
    </Field>

    <Button
      size="icon-md"
      type="button"
      onClick={onRemove}
      aria-label="Remove header"
      tooltip="Remove header"
      className="col-start-3 row-start-2"
    >
      <TrashIcon />
    </Button>
  </div>
);
