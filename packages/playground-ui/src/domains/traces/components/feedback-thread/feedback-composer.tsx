import { InputGroup, InputGroupAddon, InputGroupButton, InputGroupInput } from '@/ds/components/InputGroup';
import { IconArrowUp } from '@/ds/icons/central/IconArrowUp';

type FeedbackComposerProps = {
  value: string;
  onChange: (value: string) => void;
  sendBlocked: boolean;
  onSubmit: () => void;
  disabled?: boolean;
};

/** The "Leave feedback" field. Same size/variant as the timeline search field so switching tabs doesn't shift the layout. */
export function FeedbackComposer({ value, onChange, sendBlocked, onSubmit, disabled = false }: FeedbackComposerProps) {
  return (
    <form
      aria-label="Leave feedback"
      className="flex w-full items-center gap-2"
      onSubmit={event => {
        event.preventDefault();
        onSubmit();
      }}
    >
      <InputGroup size="sm">
        <InputGroupInput
          aria-label="Leave feedback"
          placeholder="Leave feedback"
          value={value}
          disabled={disabled}
          onChange={event => onChange(event.target.value)}
        />
        <InputGroupAddon align="inline-end">
          <InputGroupButton type="submit" aria-label="Send feedback" disabled={sendBlocked || disabled}>
            <IconArrowUp />
          </InputGroupButton>
        </InputGroupAddon>
      </InputGroup>
    </form>
  );
}
